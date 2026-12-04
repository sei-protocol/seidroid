import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

export interface CacheVars {
  os: string;
  arch: string;
  hash: string;
  head: string;
}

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
 * runner: `~/<subpath>` under home, relative paths under tree, with optional leading `!` to
 * exclude. Bare `~`, absolute paths, `.git`, `..`, globs on included paths, and symlinks are
 * rejected.
 */
export function resolveCachePaths(raw: string, tree: string, home: string): string[] {
  const out: string[] = [];
  for (const line of lines(raw)) {
    const neg = line.startsWith("!");
    const entry = neg ? line.slice(1).trim() : line;
    if (!entry) throw new Error(`invalid cache path: ${line}`);
    if (!neg && hasGlob(entry)) throw new Error(`invalid cache path: ${line}`);
    let resolved: string;
    if (entry.startsWith("~/")) {
      const parts = safeSegments(entry.slice(2), "cache path");
      assertWithin(home, parts, "cache path", !neg);
      resolved = path.join(home, ...parts);
    } else {
      if (entry.startsWith("~")) throw new Error(`invalid cache path: ${line}`);
      const parts = safeSegments(entry, "cache path");
      if (parts[0] === ".git") throw new Error(`invalid cache path: ${line}`);
      assertWithin(tree, parts, "cache path", !neg);
      resolved = path.join(tree, ...parts);
    }
    out.push(neg ? `!${resolved}` : resolved);
  }
  if (out.length > 0 && !out.some((p) => !p.startsWith("!"))) {
    throw new Error("cache-path must include at least one non-excluded path");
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
  const vars: CacheVars = { os: o.os, arch: o.arch, hash, head: o.head };
  const key = expandCacheKey(rawKey, vars);
  if (/[\r\n]/.test(key)) throw new Error("cache-key must be a single line");
  const restoreKeys = lines(o.rawRestoreKeys).map((k) => expandCacheKey(k, vars)).join("\n");
  return { path: paths.join("\n"), key, restoreKeys };
}
