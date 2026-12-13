import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseAccepted } from "./accepted.ts";
import { DIFF, INTENT, STANDARDS, TREE, type Request, type ScoutReading } from "./prompt.ts";
import { run, unavailable } from "./run.ts";
import { canSandbox } from "./sandbox.ts";
import { crossCheck, DEEP_REVIEW, DEEP_SCOUTS, DEFAULT_REVIEW, DEFAULT_SCOUTS, readingOf, type ScoutModel, type ScoutSubmission, type Tier } from "./scout.ts";
import { changedLines, clip, guidelinesPath, lineCount } from "./text.ts";
import { blockers, nonBlockers, parseSubmission, preExisting, reportedFindings, standing, verdictOf, type Conclusion, type Decision, type Finding, type PreExisting } from "./verdict.ts";

const MAX_ASK = 4000;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_SCOUT_TIMEOUT_MS = 10 * 60_000;

export type DiffMode = "staged" | "working-tree" | "branch";

export interface LocalTarget {
  mode: DiffMode;
  baseRef: string;
  baseSha: string;
  diff: string;
  intent: string;
  untrackedFiles: string[];
}

export interface LocalReviewOptions {
  cwd?: string;
  base?: string;
  staged?: boolean;
  deep?: boolean;
  ask?: string;
  guidelines?: string;
  includeNits?: boolean;
  timeoutMs?: number;
  scoutTimeoutMs?: number;
  /** cli replaces pi for testing. */
  cli?: string;
  /** sandbox overrides canSandbox() for testing. */
  sandbox?: boolean;
  /** log receives progress and notices (defaults to stderr). */
  log?: (line: string) => void;
}

export interface LocalReviewResult {
  mode: DiffMode;
  base: string;
  tier: Tier;
  sandbox: "bwrap" | "read-only";
  empty: boolean;
  decision: Decision;
  conclusion: Conclusion;
  summary: string;
  findings: Finding[];
  blockers: string[];
  nonBlockers: string[];
  preExisting: PreExisting[];
  durationMs: number;
  cost: number;
}

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 1 << 30 });

const gitOk = (dir: string, ...args: string[]): string | undefined => {
  const res = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 1 << 30 });
  return res.status === 0 ? res.stdout.trim() : undefined;
};

/** repoRoot returns the top-level directory of the git repository containing cwd. */
export function repoRoot(cwd: string): string {
  const root = gitOk(cwd, "rev-parse", "--show-toplevel");
  if (!root) throw new Error(`${cwd} is not inside a git repository`);
  return root;
}

/** repoName extracts owner/repo from the local origin URL if present, otherwise the directory name. */
export function repoName(repo: string): string {
  const url = gitOk(repo, "remote", "get-url", "origin") ?? "";
  const m = /[:/]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(url);
  return m ? m[1]! : path.basename(repo);
}

/** defaultBase resolves origin's default branch, falling back to common main/master refs. */
export function defaultBase(repo: string): string {
  const sym = gitOk(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD");
  if (sym) return sym;
  for (const candidate of ["origin/main", "origin/master", "main", "master"]) {
    if (gitOk(repo, "rev-parse", "--verify", "--quiet", candidate)) return candidate;
  }
  throw new Error("could not determine default base branch; pass --base <ref>");
}

/** untrackedDiff builds a unified diff against /dev/null for one untracked file relative to repo. */
export function untrackedDiff(repo: string, relPath: string): string {
  const res = spawnSync("git", ["diff", "--no-index", "--no-ext-diff", "--", "/dev/null", relPath], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 1 << 30,
  });
  // git diff --no-index exits 1 when there are differences, 0 when empty, >1 on error.
  if (res.status !== 0 && res.status !== 1) return "";
  if (!res.stdout) return "";
  const norm = relPath.replaceAll(path.sep, "/");
  return res.stdout.replace(/^diff --git a\/dev\/null b\/.+$/m, `diff --git a/${norm} b/${norm}`);
}

/** collectDiff gathers the diff to review: --staged, dirty working tree + untracked, or clean branch vs merge-base. */
export function collectDiff(repo: string, opts: { base?: string; staged?: boolean } = {}): LocalTarget {
  const headSha = gitOk(repo, "rev-parse", "--verify", "--quiet", "HEAD") ?? "";
  const branch = gitOk(repo, "rev-parse", "--abbrev-ref", "HEAD") ?? "HEAD";
  if (opts.staged) {
    const diff = git(repo, "diff", "--cached", "--no-ext-diff");
    const subject = headSha ? (gitOk(repo, "log", "-1", "--format=%s", "HEAD") ?? "") : "";
    return {
      mode: "staged",
      baseRef: "HEAD",
      baseSha: headSha,
      diff,
      intent: `# Staged changes on ${branch}\n\n${subject}\n`,
      untrackedFiles: [],
    };
  }

  const trackedDiff = headSha ? git(repo, "diff", "--no-ext-diff", "HEAD") : git(repo, "diff", "--cached", "--no-ext-diff");
  const rawUntracked = git(repo, "ls-files", "--others", "--exclude-standard", "-z");
  const untrackedFiles = rawUntracked.split("\0").filter((f) => f !== "").sort();
  if (trackedDiff !== "" || untrackedFiles.length > 0) {
    const parts = [trackedDiff, ...untrackedFiles.map((f) => untrackedDiff(repo, f))].filter((p) => p !== "");
    const subject = headSha ? (gitOk(repo, "log", "-1", "--format=%s", "HEAD") ?? "") : "";
    return {
      mode: "working-tree",
      baseRef: "HEAD",
      baseSha: headSha,
      diff: parts.join(""),
      intent: `# Local working tree changes on ${branch}\n\n${subject}\n`,
      untrackedFiles,
    };
  }

  if (!headSha) {
    return { mode: "branch", baseRef: opts.base ?? "HEAD", baseSha: "", diff: "", intent: `# ${branch}\n`, untrackedFiles: [] };
  }
  const baseRef = opts.base || defaultBase(repo);
  const mergeBase = gitOk(repo, "merge-base", baseRef, "HEAD");
  if (!mergeBase) throw new Error(`could not find merge-base between ${baseRef} and HEAD`);
  const diff = git(repo, "diff", "--no-ext-diff", `${mergeBase}..HEAD`);
  const commits = gitOk(repo, "log", "--format=%s%n%n%b", `${mergeBase}..HEAD`) ?? "";
  return {
    mode: "branch",
    baseRef,
    baseSha: mergeBase,
    diff,
    intent: `# Branch ${branch} against ${baseRef}\n\n${commits}\n`,
    untrackedFiles: [],
  };
}

function copyEntry(src: string, dst: string): void {
  const st = lstatSync(src);
  mkdirSync(path.dirname(dst), { recursive: true });
  if (st.isSymbolicLink()) {
    symlinkSync(readlinkSync(src), dst);
  } else if (st.isFile()) {
    copyFileSync(src, dst);
  }
}

/** materializeTree copies the reviewed snapshot into treeDir without mutating the developer's repository. */
export function materializeTree(repo: string, treeDir: string, target: Pick<LocalTarget, "mode" | "untrackedFiles">): void {
  mkdirSync(treeDir, { recursive: true });
  if (target.mode === "staged" || target.mode === "branch") {
    const prefix = treeDir.endsWith(path.sep) ? treeDir : `${treeDir}${path.sep}`;
    execFileSync("git", ["-C", repo, "checkout-index", "--all", "--force", `--prefix=${prefix}`], { stdio: "pipe" });
    return;
  }
  const tracked = git(repo, "ls-files", "-z").split("\0").filter((f) => f !== "");
  const files = [...new Set([...tracked, ...target.untrackedFiles])];
  for (const rel of files) {
    if (rel.startsWith("/") || rel.split("/").includes("..")) continue;
    const src = path.join(repo, rel);
    if (!existsSync(src)) continue;
    copyEntry(src, path.join(treeDir, rel));
  }
}

/** readStandards reads the guidelines file from baseSha (matching CI), falling back to the local working tree. */
export function readStandards(repo: string, baseSha: string, guidelines: string): { standards: string; acceptedFrom: string } {
  if (baseSha) {
    const atBase = gitOk(repo, "show", `${baseSha}:${guidelines}`);
    if (atBase !== undefined) return { standards: atBase, acceptedFrom: `${guidelines}@${baseSha.slice(0, 12)}` };
  }
  const onDisk = path.join(repo, guidelines);
  if (existsSync(onDisk)) {
    return { standards: readFileSync(onDisk, "utf8"), acceptedFrom: guidelines };
  }
  return { standards: "", acceptedFrom: "" };
}

const submitted = (dir: string): unknown =>
  existsSync(path.join(dir, "submission.json")) ? JSON.parse(readFileSync(path.join(dir, "submission.json"), "utf8")) : undefined;

const failed = (dir: string): string =>
  existsSync(path.join(dir, "run.json")) ? (JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8")).error || "it did not submit") : "it did not run";

function totalCost(outDir: string): number {
  let sum = 0;
  for (const d of readdirSync(outDir, { withFileTypes: true })) {
    const file = path.join(outDir, d.name, "run.json");
    if (!d.isDirectory() || !existsSync(file)) continue;
    const r = JSON.parse(readFileSync(file, "utf8")) as { cost?: number };
    if (typeof r.cost === "number" && Number.isFinite(r.cost)) sum += r.cost;
  }
  return sum;
}

/** exitCodeFor returns 0 when clean, 2 when blockers exist. */
export function exitCodeFor(result: Pick<LocalReviewResult, "decision" | "conclusion">): number {
  return result.conclusion === "failure" || result.decision === "request_changes" ? 2 : 0;
}

/** localReview runs the seidroid scouts and review model locally against the working tree or branch with zero GitHub or service calls. */
export async function localReview(opts: LocalReviewOptions = {}): Promise<LocalReviewResult> {
  const started = Date.now();
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const repo = repoRoot(cwd);
  const name = repoName(repo);
  const tier: Tier = opts.deep ? "deep" : "standard";
  const target = collectDiff(repo, { base: opts.base, staged: opts.staged });

  const hasBwrap = opts.sandbox ?? canSandbox();
  const sandbox: "bwrap" | "read-only" = hasBwrap ? "bwrap" : "read-only";

  if (target.diff.trim() === "") {
    return {
      mode: target.mode,
      base: target.baseRef,
      tier,
      sandbox,
      empty: true,
      decision: "approve",
      conclusion: "success",
      summary: "No changes to review.",
      findings: [],
      blockers: [],
      nonBlockers: [],
      preExisting: [],
      durationMs: Date.now() - started,
      cost: 0,
    };
  }

  const reviewSpec = tier === "deep" ? DEEP_REVIEW : DEFAULT_REVIEW;
  const scoutSpecs: readonly ScoutModel[] = tier === "deep" ? DEEP_SCOUTS : DEFAULT_SCOUTS;
  const reviewMissing = unavailable(reviewSpec.model, true);
  if (reviewMissing) throw new Error(`cannot run review model ${reviewSpec.model}: ${reviewMissing}`);

  if (!hasBwrap) {
    log("seidroid: bwrap is unavailable; running in read-only mode without shell");
  }

  const guidelines = guidelinesPath(opts.guidelines);
  const { standards, acceptedFrom } = readStandards(repo, target.baseSha, guidelines);
  const diffLines = changedLines(target.diff);
  const fileLines = lineCount(target.diff);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const scoutTimeoutMs = Math.min(opts.scoutTimeoutMs ?? DEFAULT_SCOUT_TIMEOUT_MS, timeoutMs);

  const root = mkdtempSync(path.join(tmpdir(), "seidroid-local-"));
  const work = path.join(root, "work");
  const out = path.join(root, "out");
  const home = hasBwrap ? path.join(root, "home") : undefined;
  const prevCwd = process.cwd();
  try {
    mkdirSync(work, { recursive: true });
    mkdirSync(out, { recursive: true });
    if (home) mkdirSync(home, { recursive: true });
    materializeTree(repo, path.join(work, TREE), target);
    writeFileSync(path.join(work, DIFF), target.diff);
    if (standards) writeFileSync(path.join(work, STANDARDS), standards);
    writeFileSync(path.join(work, INTENT), target.intent);

    process.chdir(work);

    const availableScouts = scoutSpecs.filter(({ model }) => {
      const missing = unavailable(model, true);
      if (missing) log(`seidroid: skipping scout ${model}: ${missing}`);
      return !missing;
    });

    const cli = opts.cli ?? (process.env.SEIDROID_LOCAL_CLI || undefined);
    log(`seidroid: reviewing ${target.mode} (${diffLines} changed lines, ${tier} tier, ${sandbox})...`);
    const scoutReadings: ScoutReading[] = await Promise.all(
      availableScouts.map(async ({ model, thinking }, i) => {
        const dir = path.join(out, `scout-${i}`);
        await run({
          role: "scout",
          request: { repo: name, pr: 0, diffLines, fileLines },
          outDir: dir,
          model,
          thinking,
          timeoutMs: scoutTimeoutMs,
          cli,
          local: true,
        });
        const got = (submitted(dir) as ScoutSubmission | undefined) ?? failed(dir);
        return readingOf(crossCheck(i, availableScouts.length), got);
      }),
    );

    const ask = opts.ask ? clip(opts.ask.trim(), MAX_ASK) : undefined;
    const includeNits = opts.includeNits === true;
    const request: Request = {
      repo: name,
      pr: 0,
      diffLines,
      hasTree: true,
      hasStandards: standards !== "",
      hasShell: home !== undefined,
      includeNits,
      ask: ask || undefined,
      scouts: scoutReadings,
      threads: [],
    };
    const reviewDir = path.join(out, "review");
    await run({
      role: "review",
      request,
      outDir: reviewDir,
      model: reviewSpec.model,
      thinking: reviewSpec.thinking,
      timeoutMs,
      home,
      cli,
      local: true,
    });

    const raw = submitted(reviewDir);
    if (!raw) throw new Error(`the review did not finish: ${failed(reviewDir)}`);
    const parsed = parseSubmission(raw);
    if (!parsed.ok) throw new Error(`the review's submission broke the contract: ${parsed.reason}`);

    const accepted = standards ? parseAccepted(standards) : [];
    const v = verdictOf(parsed.submission, accepted, accepted.length ? acceptedFrom : "");
    const st = standing(v);
    const findings = reportedFindings(v).filter((f) => f.severity !== "nit" || includeNits);

    return {
      mode: target.mode,
      base: target.baseRef,
      tier,
      sandbox,
      empty: false,
      decision: st.decision,
      conclusion: st.conclusion,
      summary: parsed.submission.summary.trim(),
      findings,
      blockers: blockers(v),
      nonBlockers: nonBlockers(v),
      preExisting: preExisting(v),
      durationMs: Date.now() - started,
      cost: totalCost(out),
    };
  } finally {
    process.chdir(prevCwd);
    rmSync(root, { recursive: true, force: true });
  }
}

/** formatLocalResult renders a LocalReviewResult for human terminal output. */
export function formatLocalResult(r: LocalReviewResult): string {
  const lines: string[] = [];
  const label = r.empty ? "CLEAN (no changes)" : r.decision.toUpperCase();
  lines.push(`Verdict: ${label} (${r.tier}, ${r.mode} vs ${r.base}, ${r.sandbox})`);
  lines.push(r.summary);

  const grouped = (sev: Finding["severity"]) => r.findings.filter((f) => f.severity === sev);
  const blockerInline = grouped("blocker");
  const suggestions = grouped("suggestion");
  const nits = grouped("nit");

  if (blockerInline.length > 0 || r.blockers.length > 0) {
    lines.push("", "Blockers:");
    for (const f of blockerInline) lines.push(`  - ${f.file}:${f.line} — ${f.detail}`);
    for (const b of r.blockers) lines.push(`  - ${b}`);
  }
  if (suggestions.length > 0 || r.nonBlockers.length > 0) {
    lines.push("", "Suggestions:");
    for (const f of suggestions) lines.push(`  - ${f.file}:${f.line} — ${f.detail}`);
    for (const s of r.nonBlockers) lines.push(`  - ${s}`);
  }
  if (nits.length > 0) {
    lines.push("", "Nits:");
    for (const f of nits) lines.push(`  - ${f.file}:${f.line} — ${f.detail}`);
  }
  if (r.preExisting.length > 0) {
    lines.push("", "Pre-existing:");
    for (const p of r.preExisting) {
      const note = p.accepted ? ` [accepted: ${p.accepted}]` : "";
      lines.push(`  - [${p.severity}] ${p.body}${note}`);
    }
  }

  const secs = (r.durationMs / 1000).toFixed(1);
  const cost = r.cost.toFixed(4);
  lines.push("", `Time: ${secs}s | Cost: $${cost}`);
  return `${lines.join("\n")}\n`;
}
