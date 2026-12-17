import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { cacheConfig } from "./cache.ts";

const MAX_GO_MOD_BYTES = 1024 * 1024;
const GO_LINE = /^\s*go\s+(\d+\.\d+(?:\.\d+)?)\s*(?:\/\/.*)?$/;
const TOOLCHAIN_LINE = /^\s*toolchain\s+go(\d+\.\d+(?:\.\d+)?)\s*(?:\/\/.*)?$/;

export type GoToolchainMode = "auto" | "on" | "off";

/** parseGoMode normalizes the workflow's go-toolchain input to auto, on, or off. */
export function parseGoMode(raw: string): GoToolchainMode {
  const v = raw.trim().toLowerCase();
  if (v === "" || v === "auto") return "auto";
  if (v === "on" || v === "true") return "on";
  if (v === "off" || v === "false") return "off";
  throw new Error(`invalid go-toolchain mode: ${raw} (expected auto, on, or off)`);
}

/**
 * parseGoVersion reads the Go version pinned by a repository's root go.mod,
 * preferring an explicit `toolchain goX.Y[.Z]` directive over `go X.Y[.Z]`.
 * Returns undefined when go.mod is absent, is a symlink, exceeds 1 MiB, or names no version.
 */
export function parseGoVersion(tree: string): string | undefined {
  const file = path.join(tree, "go.mod");
  let st;
  try {
    st = lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_GO_MOD_BYTES) return undefined;
  let goVer: string | undefined;
  let toolchainVer: string | undefined;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const tc = TOOLCHAIN_LINE.exec(line);
    if (tc) {
      toolchainVer = tc[1];
      continue;
    }
    const g = GO_LINE.exec(line);
    if (g && !goVer) goVer = g[1];
  }
  return toolchainVer ?? goVer;
}

export interface GoConfig {
  enabled: boolean;
  version: string;
  path: string;
  key: string;
  restoreKeys: string;
}

/**
 * goConfig decides whether to provision Go and a cached module store for tree,
 * deriving the actions/cache path and keys from go.mod and go.sum.
 */
export function goConfig(o: {
  mode: string;
  prepare: string;
  isPrivate?: boolean;
  tree: string;
  home: string;
  os: string;
  arch: string;
}): GoConfig {
  const disabled: GoConfig = { enabled: false, version: "", path: "", key: "", restoreKeys: "" };
  const mode = parseGoMode(o.mode);
  if (mode === "off") return disabled;
  if (mode === "auto" && (o.isPrivate || o.prepare.trim() !== "")) return disabled;
  const version = parseGoVersion(o.tree);
  if (!version) return disabled;
  const resolved = cacheConfig({
    rawPaths: "~/mod",
    rawKey: `seidroid-go-mod-{os}-{arch}-${version}-{hash}`,
    rawRestoreKeys: `seidroid-go-mod-{os}-{arch}-${version}-`,
    rawHashFiles: "go.mod\ngo.sum",
    tree: o.tree,
    home: o.home,
    os: o.os,
    arch: o.arch,
    head: "",
  });
  return { enabled: true, version, ...resolved };
}

/** goEnv builds the Go environment variables for the sandboxed shell (offline) or module download (online). */
export function goEnv(home: string, modCache: string, mode: "offline" | "download"): Record<string, string> {
  const base: Record<string, string> = {
    GOPATH: path.join(home, "go"),
    GOMODCACHE: modCache,
    GOCACHE: path.join(home, ".cache", "go-build"),
    GOTOOLCHAIN: "local",
  };
  if (mode === "download") {
    return { ...base, GOFLAGS: "-modcacherw" };
  }
  return { ...base, GOPROXY: "off", GOSUMDB: "off" };
}
