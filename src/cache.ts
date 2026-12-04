import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canSandbox } from "./sandbox.ts";

export interface CacheVars {
  os: string;
  arch: string;
  hash: string;
  head: string;
}

const HIDDEN = ["/tmp", "/home", "/root", "/run", "/mnt"];
const SANDBOX_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

const lines = (raw: string): string[] =>
  raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");

const hasGlob = (p: string): boolean => /[*?[\]{}]/.test(p);

function safeSegments(p: string, label: string): string[] {
  if (!p || p.includes("\0") || p.includes("\\") || p.startsWith("/")) throw new Error(`invalid ${label}: ${p}`);
  const parts = p.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((s) => s === "." || s === "..")) throw new Error(`invalid ${label}: ${p}`);
  return parts;
}

function lstatOrNull(p: string) {
  try {
    return lstatSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function assertWithin(root: string, parts: string[], label: string, walkChildren: boolean): void {
  const rootStat = lstatOrNull(root);
  if (!rootStat) return;
  if (rootStat.isSymbolicLink()) throw new Error(`invalid ${label}: ${parts.join("/")}`);
  const rootReal = realpathSync(root);
  let cur = root;
  let lastStat = rootStat;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    const st = lstatOrNull(cur);
    if (!st) return;
    if (st.isSymbolicLink()) throw new Error(`invalid ${label}: ${parts.join("/")}`);
    const real = realpathSync(cur);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      throw new Error(`invalid ${label}: ${parts.join("/")}`);
    }
    lastStat = st;
  }
  if (!walkChildren || !lastStat.isDirectory()) return;
  const stack = [cur];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, d.name);
      if (d.isSymbolicLink()) throw new Error(`invalid ${label}: ${parts.join("/")}`);
      if (d.isDirectory()) {
        stack.push(child);
      } else if (!d.isFile()) {
        const st = lstatSync(child);
        if (st.isSymbolicLink()) throw new Error(`invalid ${label}: ${parts.join("/")}`);
        if (st.isDirectory()) stack.push(child);
      }
    }
  }
}

/**
 * resolveCachePaths translates newline-separated sandbox-relative cache paths into paths on the
 * runner: `~/<subpath>` under home and relative paths under tree. Bare `~`, absolute paths,
 * `.git`, `..`, `!` exclusions, globs, and symlinks are rejected.
 */
export function resolveCachePaths(raw: string, tree: string, home: string): string[] {
  const out: string[] = [];
  for (const entry of lines(raw)) {
    if (entry.startsWith("!") || hasGlob(entry)) throw new Error(`invalid cache path: ${entry}`);
    if (entry.startsWith("~/")) {
      const parts = safeSegments(entry.slice(2), "cache path");
      assertWithin(home, parts, "cache path", true);
      out.push(path.join(home, ...parts));
    } else {
      if (entry.startsWith("~")) throw new Error(`invalid cache path: ${entry}`);
      const parts = safeSegments(entry, "cache path");
      if (parts[0] === ".git") throw new Error(`invalid cache path: ${entry}`);
      assertWithin(tree, parts, "cache path", true);
      out.push(path.join(tree, ...parts));
    }
  }
  return out;
}

/**
 * hashCacheFiles hashes existing plain regular files named under tree in listed order using
 * GitHub Actions' hashFiles algorithm (SHA-256 of each file's raw SHA-256 digest), rejecting
 * globs and symlinks.
 */
export function hashCacheFiles(raw: string, tree: string): string {
  const rootStat = lstatOrNull(tree);
  if (!rootStat || rootStat.isSymbolicLink()) throw new Error(`invalid cache hash root: ${tree}`);
  const root = realpathSync(tree);
  const found = new Set<string>();
  for (const entry of lines(raw)) {
    if (entry.startsWith("~") || hasGlob(entry)) throw new Error(`invalid cache hash file: ${entry}`);
    const parts = safeSegments(entry, "cache hash file");
    assertWithin(root, parts, "cache hash file", false);
    const full = path.join(root, ...parts);
    const st = lstatOrNull(full);
    if (st && st.isFile()) found.add(full);
  }
  if (found.size === 0) return "";
  const out = createHash("sha256");
  for (const file of found) {
    out.update(createHash("sha256").update(readFileSync(file)).digest());
  }
  return out.digest("hex");
}

/** expandCacheKey substitutes `{os}`, `{arch}`, `{hash}` and `{head}` in a single pass. */
export const expandCacheKey = (template: string, vars: CacheVars): string =>
  template.replace(/\{(os|arch|hash|head)\}/g, (_, k: keyof CacheVars) => vars[k]);

/** cacheConfig resolves workflow cache inputs into the paths, key and restore-keys for actions/cache. */
export function cacheConfig(o: {
  rawPaths: string;
  rawKey: string;
  rawRestoreKeys: string;
  rawHashFiles: string;
  tree: string;
  home: string;
  os: string;
  arch: string;
  head: string;
}): { path: string; key: string; restoreKeys: string } {
  const rawKey = o.rawKey.trim();
  if (!o.rawPaths.trim() || !rawKey) return { path: "", key: "", restoreKeys: "" };
  if (/[\r\n]/.test(rawKey)) throw new Error("cache-key must be a single line");
  const paths = resolveCachePaths(o.rawPaths, o.tree, o.home);
  const hash = o.rawHashFiles.trim() ? hashCacheFiles(o.rawHashFiles, o.tree) : "";
  if (rawKey.includes("{hash}") && !hash) throw new Error("cache-key uses {hash} but no cache-hash-files matched");
  const vars: CacheVars = { os: o.os, arch: o.arch, hash, head: o.head };
  const key = expandCacheKey(rawKey, vars);
  if (!key.trim()) throw new Error("expanded cache-key must not be empty");
  if (/[\r\n]/.test(key)) throw new Error("cache-key must be a single line");
  const restoreKeys = lines(o.rawRestoreKeys).map((k) => expandCacheKey(k, vars)).join("\n");
  return { path: paths.join("\n"), key, restoreKeys };
}

/** extractBwrapArgs builds bwrap arguments that confine tar extraction to the given writable paths. */
export function extractBwrapArgs(o: {
  archive: string;
  cwd: string;
  writablePaths: string[];
  tarArgs: string[];
  tarBin?: string;
}): string[] {
  const tarBin = o.tarBin ?? "/usr/bin/tar";
  return [
    "--unshare-all", "--die-with-parent", "--new-session",
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
    ...HIDDEN.filter((d) => existsSync(d)).flatMap((d) => ["--tmpfs", d]),
    "--ro-bind", o.archive, o.archive,
    ...o.writablePaths.flatMap((p) => ["--bind", p, p]),
    "--dir", o.cwd, "--chdir", o.cwd,
    "--clearenv", "--setenv", "PATH", SANDBOX_PATH, "--setenv", "TMPDIR", "/tmp", "--setenv", "LANG", "C.UTF-8",
    tarBin, ...o.tarArgs,
  ];
}

function parseTarCall(args: string[]): { mode: "version" | "extract" | "list" | "other"; archive: string; cwd: string } {
  if (args.length === 1 && args[0] === "--version") return { mode: "version", archive: "", cwd: process.cwd() };
  let mode: "extract" | "list" | "other" = "other";
  let archive = "";
  let cwd = process.cwd();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-C" || a === "--directory") {
      cwd = args[++i] ?? cwd;
    } else if (a.startsWith("--directory=")) {
      cwd = a.slice("--directory=".length);
    } else if (a === "--file" || a === "-f") {
      archive = args[++i] ?? "";
    } else if (a.startsWith("--file=")) {
      archive = a.slice("--file=".length);
    } else if (a === "--extract") {
      mode = "extract";
    } else if (a === "--list") {
      mode = "list";
    } else if (a.startsWith("-") && !a.startsWith("--")) {
      if (a.includes("x")) mode = "extract";
      if (a.includes("t")) mode = "list";
      if (a.includes("f")) archive = args[++i] ?? "";
    }
  }
  return { mode, archive, cwd };
}

function systemTar(): string {
  for (const p of ["/usr/bin/tar", "/bin/tar"]) {
    if (existsSync(p)) return p;
  }
  throw new Error("system tar not found");
}

/**
 * cacheTar wraps tar for actions/cache restore so archive extraction runs inside bubblewrap with
 * only the validated cache paths mounted writable, verifies extracted paths contain no symlinks,
 * and cleans up on failure.
 */
export function cacheTar(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  deps: { spawn?: (cmd: string, args: readonly string[], opts?: SpawnSyncOptions) => { status: number | null }; canSandbox?: () => boolean } = {},
): number {
  const spawn = deps.spawn ?? spawnSync;
  const sandboxable = deps.canSandbox ?? canSandbox;
  const tarBin = systemTar();
  const parsed = parseTarCall(args);
  if (parsed.mode === "version") {
    return spawn(tarBin, args, { stdio: "inherit" }).status ?? 1;
  }
  if ((parsed.mode !== "extract" && parsed.mode !== "list") || !parsed.archive || !sandboxable()) return 1;
  const archiveReal = realpathSync(parsed.archive);
  const cwdReal = realpathSync(parsed.cwd);
  if (parsed.mode === "list") {
    const bargs = extractBwrapArgs({ archive: archiveReal, cwd: cwdReal, writablePaths: [], tarArgs: args, tarBin });
    return spawn("bwrap", bargs, { stdio: "inherit", env: { PATH: SANDBOX_PATH } }).status ?? 1;
  }
  const rawPaths = env.SEIDROID_CACHE_RAW_PATHS ?? "";
  const tree = env.SEIDROID_CACHE_TREE ?? "";
  const home = env.SEIDROID_CACHE_HOME ?? "";
  if (!rawPaths.trim() || !tree || !home) return 1;
  const treeAbs = path.resolve(cwdReal, tree);
  const homeAbs = path.resolve(cwdReal, home);
  const resolved = resolveCachePaths(rawPaths, treeAbs, homeAbs);
  const cleanup = () => {
    for (const p of resolved) rmSync(p, { recursive: true, force: true });
  };
  for (const p of resolved) mkdirSync(p, { recursive: true });
  const bargs = extractBwrapArgs({ archive: archiveReal, cwd: cwdReal, writablePaths: resolved, tarArgs: args, tarBin });
  const r = spawn("bwrap", bargs, { stdio: "inherit", env: { PATH: SANDBOX_PATH } });
  if (r.status !== 0) {
    cleanup();
    return r.status ?? 1;
  }
  try {
    resolveCachePaths(rawPaths, treeAbs, homeAbs);
  } catch {
    cleanup();
    return 1;
  }
  if (env.SEIDROID_CACHE_MARKER) writeFileSync(env.SEIDROID_CACHE_MARKER, "ok\n");
  return 0;
}
