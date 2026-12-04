import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export interface CacheVars {
  os: string;
  arch: string;
  hash: string;
  head: string;
}

const lines = (raw: string): string[] =>
  raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");

function safeSegments(p: string, label: string): string[] {
  if (!p || p.includes("\0") || p.includes("\\") || p.startsWith("/")) throw new Error(`invalid ${label}: ${p}`);
  const parts = p.split("/").filter(Boolean);
  if (parts.length === 0 || parts.some((s) => s === "." || s === "..")) throw new Error(`invalid ${label}: ${p}`);
  return parts;
}

/**
 * resolveCachePaths translates newline-separated sandbox-relative cache paths into paths on the
 * runner: `~/<subpath>` under home, relative paths under tree, with optional leading `!` to
 * exclude. Bare `~`, absolute paths, `.git` and `..` traversal are rejected.
 */
export function resolveCachePaths(raw: string, tree: string, home: string): string[] {
  const out: string[] = [];
  for (const line of lines(raw)) {
    const neg = line.startsWith("!");
    const entry = neg ? line.slice(1).trim() : line;
    if (!entry) throw new Error(`invalid cache path: ${line}`);
    let resolved: string;
    if (entry.startsWith("~/")) {
      resolved = path.join(home, ...safeSegments(entry.slice(2), "cache path"));
    } else {
      if (entry.startsWith("~")) throw new Error(`invalid cache path: ${line}`);
      const parts = safeSegments(entry, "cache path");
      if (parts[0] === ".git") throw new Error(`invalid cache path: ${line}`);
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
 * hashCacheFiles hashes existing regular files named under tree using GitHub Actions' hashFiles
 * algorithm (SHA-256 of each file's raw SHA-256 digest, sorted by path), rejecting symlinks that
 * escape tree.
 */
export function hashCacheFiles(raw: string, tree: string): string {
  const root = realpathSync(tree);
  const found = new Set<string>();
  for (const entry of lines(raw)) {
    if (entry.startsWith("~")) throw new Error(`invalid cache hash file: ${entry}`);
    const full = path.join(root, ...safeSegments(entry, "cache hash file"));
    if (!existsSync(full)) continue;
    const real = realpathSync(full);
    if (!real.startsWith(root + path.sep)) throw new Error(`cache hash file escapes tree: ${entry}`);
    if (statSync(real).isFile()) found.add(full);
  }
  const sorted = [...found].sort();
  if (sorted.length === 0) return "";
  const out = createHash("sha256");
  for (const file of sorted) {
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
