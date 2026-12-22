import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { goEnv } from "./go.ts";
import { bwrapArgs, type Jail } from "./sandbox.ts";

const MAX_PACKAGES = 25;
const MAX_OUTPUT_CHARS = 8_000;

export interface GoModuleTargets {
  /** modDir is the directory containing go.mod, relative to tree ("." for root). */
  modDir: string;
  /** packages are `./...`-style package paths relative to modDir (e.g. "." or "./x/evm"). */
  packages: string[];
}

export interface GoCheckResult {
  outcome: "skipped" | "ok" | "failed" | "timed out" | "stopped";
  durationMs: number;
  message: string;
}

function hasGoFiles(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).some((d) => d.isFile() && d.name.endsWith(".go"));
  } catch {
    return false;
  }
}

function findModDir(tree: string, relDir: string): string | undefined {
  let cur = relDir;
  while (true) {
    if (existsSync(path.join(tree, cur, "go.mod"))) return cur;
    if (cur === "." || cur === "") return undefined;
    const parent = path.dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

/**
 * touchedGoModules maps changed file paths in tree to the Go packages whose directories still
 * contain `.go` files, grouped by their nearest ancestor `go.mod` directory inside tree.
 */
export function touchedGoModules(tree: string, changedPaths: readonly string[], maxPackages = MAX_PACKAGES): GoModuleTargets[] {
  const byMod = new Map<string, Set<string>>();
  let count = 0;
  for (const raw of changedPaths) {
    if (count >= maxPackages) break;
    const norm = path.posix.normalize(raw.replaceAll("\\", "/"));
    if (norm.startsWith("..") || path.posix.isAbsolute(norm)) continue;
    const relDir = path.posix.dirname(norm);
    const absDir = path.join(tree, relDir);
    if (!hasGoFiles(absDir)) continue;
    const modDir = findModDir(tree, relDir);
    if (modDir === undefined) continue;
    const relPkg = modDir === "." ? relDir : path.posix.relative(modDir, relDir) || ".";
    const spec = relPkg === "." ? "." : `./${relPkg}`;
    let set = byMod.get(modDir);
    if (!set) {
      set = new Set();
      byMod.set(modDir, set);
    }
    if (!set.has(spec)) {
      set.add(spec);
      count++;
    }
  }
  return [...byMod.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([modDir, pkgs]) => ({ modDir, packages: [...pkgs].sort() }));
}

function runSandboxedGo(
  jail: Jail,
  cwd: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number | null; output: string; timedOut: boolean; stopped: boolean }> {
  return new Promise((resolve) => {
    const child = spawn("bwrap", [...bwrapArgs(jail, cwd), "go", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: jail.path },
    });
    let output = "";
    const append = (chunk: Buffer) => {
      if (output.length >= MAX_OUTPUT_CHARS * 2) return;
      output += chunk.toString("utf8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);

    let timedOut = false;
    let stopped = false;
    let done = false;
    const kill = (why: "timeout" | "stop") => {
      if (done) return;
      if (why === "timeout") timedOut = true;
      else stopped = true;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => kill("timeout"), Math.max(1, timeoutMs));
    const onAbort = () => kill("stop");
    if (signal?.aborted) kill("stop");
    else signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (status: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ status, output: output.trim(), timedOut, stopped });
    };
    child.on("error", (e) => {
      output += `\n${e.message}`;
      finish(1);
    });
    child.on("close", (code) => finish(code));
  });
}

function formatFailure(cmd: string, modDir: string, exitCode: number | null, rawOutput: string): string {
  const truncated =
    rawOutput.length > MAX_OUTPUT_CHARS
      ? `${rawOutput.slice(0, MAX_OUTPUT_CHARS)}\n... (output truncated)`
      : rawOutput;
  const where = modDir === "." ? "" : ` (in ${modDir})`;
  return [
    `Background \`${cmd}\`${where} on packages touched by the diff failed (exit ${exitCode ?? "unknown"}):`,
    "",
    "```",
    truncated || "(no output)",
    "```",
    "",
    "Verify whether these are real compile or vet errors introduced by this PR (including base-branch signature skew against the merge tree) and include confirmed blockers in your review.",
  ].join("\n");
}

/**
 * runGoCheck runs offline sandboxed `go build` and `go vet` on the packages touched by the diff.
 * It returns an empty message when skipped, clean, timed out, or stopped, and a formatted report
 * only when `go build` or `go vet` exits non-zero.
 */
export async function runGoCheck(o: {
  tree: string;
  home: string;
  goModCache: string;
  changedPaths: readonly string[];
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<GoCheckResult> {
  const started = Date.now();
  const targets = touchedGoModules(o.tree, o.changedPaths);
  if (targets.length === 0) return { outcome: "skipped", durationMs: 0, message: "" };

  const jail: Jail = {
    work: o.tree,
    readOnlyWork: true,
    home: o.home,
    path: process.env.PATH ?? "/usr/bin:/bin",
    roBinds: [o.goModCache],
    env: goEnv(o.home, o.goModCache, "offline"),
  };

  const failures: string[] = [];
  for (const target of targets) {
    const cwd = target.modDir === "." ? o.tree : path.join(o.tree, target.modDir);
    for (const subcmd of ["build", "vet"] as const) {
      const remaining = o.timeoutMs - (Date.now() - started);
      if (remaining <= 0) {
        return { outcome: "timed out", durationMs: Date.now() - started, message: failures.join("\n\n") };
      }
      if (o.signal?.aborted) {
        return { outcome: "stopped", durationMs: Date.now() - started, message: "" };
      }
      const res = await runSandboxedGo(jail, cwd, [subcmd, ...target.packages], remaining, o.signal);
      if (res.stopped) return { outcome: "stopped", durationMs: Date.now() - started, message: "" };
      if (res.timedOut) return { outcome: "timed out", durationMs: Date.now() - started, message: failures.join("\n\n") };
      if (res.status !== 0) {
        failures.push(formatFailure(`go ${subcmd} ${target.packages.join(" ")}`, target.modDir, res.status, res.output));
        if (subcmd === "build") break;
      }
    }
  }

  return {
    outcome: failures.length > 0 ? "failed" : "ok",
    durationMs: Date.now() - started,
    message: failures.join("\n\n"),
  };
}
