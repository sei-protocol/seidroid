import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cacheConfig, cacheTar, expandCacheKey, extractBwrapArgs, hashCacheFiles, resolveCachePaths } from "../src/cache.ts";
import { canSandbox } from "../src/sandbox.ts";

const sha256Buf = (s: string) => createHash("sha256").update(s).digest();
const ghHashFiles = (...contents: string[]) => {
  const out = createHash("sha256");
  for (const c of contents) out.update(sha256Buf(c));
  return out.digest("hex");
};

test("resolveCachePaths maps tree-relative and ~/ paths", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cache-paths-"));
  const tree = path.join(root, "tree");
  const home = path.join(root, "home");
  mkdirSync(tree, { recursive: true });
  const got = resolveCachePaths("\n  target\r\n  ~/.cargo/registry/cache\n", tree, home);
  assert.deepEqual(got, [path.join(tree, "target"), path.join(home, ".cargo", "registry", "cache")]);
});

test("resolveCachePaths rejects invalid syntax, exclusions, and globs", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cache-bad-"));
  const tree = path.join(root, "tree");
  mkdirSync(tree, { recursive: true });
  for (const bad of ["~", "~/", "~runner/.cargo", "/etc/passwd", "../outside", "a/../b", "~/.cargo/..", ".git", ".git/config", "a\\b", "target/*", "target/[a]", "!target", "!"]) {
    assert.throws(() => resolveCachePaths(bad, tree, path.join(root, "home")), `expected ${bad} to throw`);
  }
});

test("resolveCachePaths rejects symlinked ancestors, roots, and entries", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cache-sym-"));
  const tree = path.join(root, "tree");
  const home = path.join(root, "home");
  const other = path.join(root, "other");
  mkdirSync(path.join(tree, "nested", "inner"), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(other, { recursive: true });

  symlinkSync(other, path.join(tree, "target"));
  symlinkSync(other, path.join(tree, "nested", "inner", "link"));
  symlinkSync(path.join(root, "missing"), path.join(tree, "dangling"));
  symlinkSync(other, path.join(home, ".cargo"));
  const linkTree = path.join(root, "link-tree");
  symlinkSync(tree, linkTree);

  assert.throws(() => resolveCachePaths("target", tree, home));
  assert.throws(() => resolveCachePaths("target/sub", tree, home));
  assert.throws(() => resolveCachePaths("nested", tree, home));
  assert.throws(() => resolveCachePaths("dangling", tree, home));
  assert.throws(() => resolveCachePaths("~/.cargo/registry/cache", tree, home));
  assert.throws(() => resolveCachePaths("clean", linkTree, home));
});

test("hashCacheFiles preserves listed order and rejects globs and symlinks", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cache-hash-"));
  const tree = path.join(root, "tree");
  const other = path.join(root, "other");
  mkdirSync(path.join(tree, "sub"), { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(path.join(tree, "Cargo.lock"), "lock-v1\n");
  writeFileSync(path.join(tree, "sub/a.toml"), "toolchain\n");
  writeFileSync(path.join(other, "file"), "other-file");
  symlinkSync(path.join(other, "file"), path.join(tree, "linked"));
  symlinkSync(other, path.join(tree, "linked-dir"));

  assert.equal(hashCacheFiles("Cargo.lock", tree), ghHashFiles("lock-v1\n"));
  assert.equal(hashCacheFiles("sub/a.toml\nCargo.lock\nmissing.lock", tree), ghHashFiles("toolchain\n", "lock-v1\n"));
  assert.equal(hashCacheFiles("Cargo.lock\nsub/a.toml", tree), ghHashFiles("lock-v1\n", "toolchain\n"));
  assert.equal(hashCacheFiles("Cargo.lock\nCargo.lock", tree), ghHashFiles("lock-v1\n"));
  assert.equal(hashCacheFiles("missing.lock", tree), "");
  for (const bad of ["linked", "linked-dir/file", "**/Cargo.lock", "*.lock", "../other/file", "/etc/passwd", "~/.cargo"]) {
    assert.throws(() => hashCacheFiles(bad, tree), `expected ${bad} to throw`);
  }
});

test("expandCacheKey substitutes placeholders once", () => {
  const vars = { os: "Linux", arch: "X64", hash: "{head}", head: "abc123" };
  assert.equal(expandCacheKey("cargo-{os}-{arch}-{hash}-{head}", vars), "cargo-Linux-X64-{head}-abc123");
});

test("cacheConfig stays off when path or key is empty, rejects missing hash files and empty keys", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cache-cfg-"));
  const tree = path.join(root, "tree");
  const home = path.join(root, "home");
  mkdirSync(tree, { recursive: true });
  writeFileSync(path.join(tree, "Cargo.lock"), "v1");
  const base = { rawRestoreKeys: "p-{os}-", rawHashFiles: "Cargo.lock", tree, home, os: "Linux", arch: "X64", head: "deadbeef" };

  assert.deepEqual(cacheConfig({ ...base, rawPaths: "", rawKey: "p-{os}" }), { path: "", key: "", restoreKeys: "" });
  assert.deepEqual(cacheConfig({ ...base, rawPaths: "target", rawKey: "" }), { path: "", key: "", restoreKeys: "" });
  assert.throws(() => cacheConfig({ ...base, rawPaths: "target", rawKey: "a\nb" }));
  assert.throws(() => cacheConfig({ ...base, rawPaths: "target", rawKey: "{hash}", rawHashFiles: "missing.lock" }));
  assert.throws(() => cacheConfig({ ...base, rawPaths: "target", rawKey: "{os}", os: "" }));

  const got = cacheConfig({
    ...base,
    rawPaths: "target\n~/.cargo/registry/cache",
    rawKey: "p-{os}-{arch}-{hash}-{head}",
    rawRestoreKeys: "p-{os}-{arch}-{hash}-\np-{os}-{arch}-",
  });
  const h = ghHashFiles("v1");
  assert.equal(got.path, `${path.join(tree, "target")}\n${path.join(home, ".cargo", "registry", "cache")}`);
  assert.equal(got.key, `p-Linux-X64-${h}-deadbeef`);
  assert.equal(got.restoreKeys, `p-Linux-X64-${h}-\np-Linux-X64-`);
});

test("extractBwrapArgs mounts only archive read-only and declared paths writable", () => {
  const args = extractBwrapArgs({
    archive: "/tmp/cache.tzst",
    cwd: "/work",
    writablePaths: ["/work/review/tree/target"],
    tarArgs: ["-xf", "/tmp/cache.tzst", "-P", "-C", "/work"],
  });
  assert.ok(args.includes("--ro-bind"));
  const roIdx = args.indexOf("/tmp/cache.tzst");
  assert.equal(args[roIdx - 1], "--ro-bind");
  const rwIdx = args.indexOf("/work/review/tree/target");
  assert.equal(args[rwIdx - 1], "--bind");
  assert.equal(cacheTar(["--version"]), 0);
  assert.equal(cacheTar(["-cf", "/tmp/out.tar", "x"]), 1);
});

test("cacheTar confines extraction to declared cache paths", { skip: !canSandbox() && "bwrap unavailable" }, () => {
  const root = mkdtempSync(path.join(tmpdir(), "cache-bwrap-"));
  const work = path.join(root, "work");
  const tree = path.join(work, "review", "tree");
  const home = path.join(root, "home");
  mkdirSync(path.join(work, "outside"), { recursive: true });
  mkdirSync(tree, { recursive: true });
  writeFileSync(path.join(work, "outside", "keep.txt"), "original");

  const src = path.join(root, "src");
  mkdirSync(path.join(src, "review", "tree", "target"), { recursive: true });
  mkdirSync(path.join(src, "outside"), { recursive: true });
  writeFileSync(path.join(src, "review", "tree", "target", "dep.o"), "cached");
  writeFileSync(path.join(src, "outside", "keep.txt"), "changed");
  const archive = path.join(root, "cache.tar");
  execFileSync("tar", ["-cf", archive, "-P", "-C", src, "review/tree/target/dep.o", "outside/keep.txt"]);

  const code = cacheTar(["-xf", archive, "-P", "-C", work], {
    SEIDROID_CACHE_RAW_PATHS: "target",
    SEIDROID_CACHE_TREE: "review/tree",
    SEIDROID_CACHE_HOME: home,
  });
  assert.equal(code, 0);
  assert.equal(readFileSync(path.join(tree, "target", "dep.o"), "utf8"), "cached");
  assert.equal(readFileSync(path.join(work, "outside", "keep.txt"), "utf8"), "original");
});

test("cacheTar cleans up declared paths on extraction failure or symlink and writes marker on success", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cache-fail-"));
  const work = path.join(root, "work");
  const tree = path.join(work, "review", "tree");
  const home = path.join(root, "home");
  const archive = path.join(root, "cache.tar");
  const marker = path.join(root, "cache-ok");
  mkdirSync(tree, { recursive: true });
  writeFileSync(archive, "stub");
  const env = {
    SEIDROID_CACHE_RAW_PATHS: "target",
    SEIDROID_CACHE_TREE: "review/tree",
    SEIDROID_CACHE_HOME: home,
    SEIDROID_CACHE_MARKER: marker,
  };
  // Non-zero exit after partial write + symlink cleans up target and skips marker.
  const target = path.join(tree, "target");
  const failCode = cacheTar(["-xf", archive, "-P", "-C", work], env, {
    canSandbox: () => true,
    spawn: () => {
      writeFileSync(path.join(target, "partial.o"), "x");
      symlinkSync(root, path.join(target, "link"));
      return { status: 2 };
    },
  });
  assert.equal(failCode, 2);
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(marker), false);

  // Zero exit with a symlink inside target fails validation, cleans up target, and skips marker.
  const symCode = cacheTar(["-xf", archive, "-P", "-C", work], env, {
    canSandbox: () => true,
    spawn: () => {
      symlinkSync(root, path.join(target, "link"));
      return { status: 0 };
    },
  });
  assert.equal(symCode, 1);
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(marker), false);

  // Clean extraction returns 0 and writes the marker.
  const okCode = cacheTar(["-xf", archive, "-P", "-C", work], env, {
    canSandbox: () => true,
    spawn: () => {
      writeFileSync(path.join(target, "dep.o"), "ok");
      return { status: 0 };
    },
  });
  assert.equal(okCode, 0);
  assert.equal(existsSync(path.join(target, "dep.o")), true);
  assert.equal(existsSync(marker), true);
});

test("job.ts cache writes resolved outputs, shim, and validates paths with --check", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cache-cli-"));
  const work = path.join(root, "review");
  const home = path.join(root, "home");
  const marker = path.join(root, "cache-ok");
  mkdirSync(path.join(work, "tree"), { recursive: true });
  writeFileSync(path.join(work, "tree/Cargo.lock"), "lock");

  // Without bwrap on PATH, cache outputs stay empty and --check skips ok=true.
  const noBwrapBin = path.join(root, "no-bwrap");
  mkdirSync(noBwrapBin, { recursive: true });
  const emptyOut = path.join(root, "empty-output");
  writeFileSync(emptyOut, "");
  execFileSync(process.execPath, [path.resolve("src/job.ts"), "cache", "--work", work, "--home", home], {
    env: {
      ...process.env,
      PATH: noBwrapBin,
      GITHUB_OUTPUT: emptyOut,
      CACHE_PATH: "target",
      CACHE_KEY: "seth-{os}",
      CACHE_OS: "Linux",
    },
  });
  const emptyText = readFileSync(emptyOut, "utf8");
  assert.match(emptyText, /path<<.*\n\n/);
  assert.match(emptyText, /bin-dir=\n/);

  const emptyCheck = path.join(root, "empty-check");
  writeFileSync(emptyCheck, "");
  execFileSync(process.execPath, [path.resolve("src/job.ts"), "cache", "--check", "true", "--work", work, "--home", home], {
    env: { ...process.env, PATH: noBwrapBin, GITHUB_OUTPUT: emptyCheck, CACHE_PATH: "target" },
  });
  assert.equal(readFileSync(emptyCheck, "utf8"), "");

  // With bwrap available, outputs, shim, marker reset, and --check work.
  const fakeBin = path.join(root, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(path.join(fakeBin, "bwrap"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const fakePath = `${fakeBin}:${process.env.PATH ?? ""}`;
  writeFileSync(marker, "stale");
  const out = path.join(root, "output");
  writeFileSync(out, "");

  execFileSync(process.execPath, [path.resolve("src/job.ts"), "cache", "--work", work, "--home", home], {
    env: {
      ...process.env,
      PATH: fakePath,
      GITHUB_OUTPUT: out,
      SEIDROID_CACHE_MARKER: marker,
      CACHE_PATH: "target\n~/.cargo/registry/cache",
      CACHE_KEY: "seth-{os}-{arch}-{hash}-{head}",
      CACHE_RESTORE_KEYS: "seth-{os}-{arch}-{hash}-\nseth-{os}-{arch}-",
      CACHE_HASH_FILES: "Cargo.lock",
      CACHE_OS: "Linux",
      CACHE_ARCH: "X64",
      CACHE_HEAD: "1234abcd",
    },
  });
  assert.equal(existsSync(marker), false);
  const text = readFileSync(out, "utf8");
  const h = ghHashFiles("lock");
  assert.match(text, new RegExp(`seth-Linux-X64-${h}-1234abcd`));
  assert.match(text, new RegExp(path.join(work, "tree", "target")));
  assert.match(text, new RegExp(path.join(home, ".cargo", "registry", "cache")));
  assert.match(text, /bin-dir=.*seidroid-cache-bin/);

  const checkOut = path.join(root, "check-output");
  writeFileSync(checkOut, "");
  execFileSync(process.execPath, [path.resolve("src/job.ts"), "cache", "--check", "true", "--work", work, "--home", home], {
    env: { ...process.env, PATH: fakePath, GITHUB_OUTPUT: checkOut, CACHE_PATH: "target\n~/.cargo/registry/cache" },
  });
  assert.equal(readFileSync(checkOut, "utf8"), "ok=true\n");

  const other = path.join(root, "other");
  mkdirSync(other, { recursive: true });
  symlinkSync(other, path.join(work, "tree", "target"));
  const badOut = path.join(root, "bad-output");
  writeFileSync(badOut, "");
  assert.throws(() =>
    execFileSync(process.execPath, [path.resolve("src/job.ts"), "cache", "--check", "true", "--work", work, "--home", home], {
      env: { ...process.env, PATH: fakePath, GITHUB_OUTPUT: badOut, CACHE_PATH: "target\n~/.cargo/registry/cache" },
      stdio: "pipe",
    }),
  );
  assert.equal(readFileSync(badOut, "utf8"), "");
});

test("review.yml gates Free disk space on opt-in free-disk-space input", () => {
  const workflow = readFileSync(new URL("../.github/workflows/review.yml", import.meta.url), "utf8");
  const inputMatch = /      free-disk-space:\n(?:        .*\n)+?        type: boolean\n        default: false\n/.exec(workflow);
  assert.ok(inputMatch, "review.yml must declare boolean input free-disk-space defaulting to false");

  const steps = [...workflow.matchAll(/      - name: Free disk space\n        if: (.+)\n/g)];
  assert.equal(steps.length, 2, "expected Free disk space step in both review and reply jobs");
  for (const match of steps) {
    assert.equal(
      match[1],
      "inputs.free-disk-space == true && runner.environment == 'github-hosted' && runner.os == 'Linux'",
    );
  }
});
