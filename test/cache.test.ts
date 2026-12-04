import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cacheConfig, expandCacheKey, hashCacheFiles, resolveCachePaths } from "../src/cache.ts";

const sha256Buf = (s: string) => createHash("sha256").update(s).digest();
const ghHashFiles = (...contents: string[]) => {
  const out = createHash("sha256");
  for (const c of contents) out.update(sha256Buf(c));
  return out.digest("hex");
};

test("resolveCachePaths maps tree-relative and ~/ paths with optional exclusions", () => {
  const got = resolveCachePaths(
    "\n  target\r\n  !target/debug/incremental\n  ~/.cargo/registry/cache\n  !~/.cargo/registry/src\n",
    "review/tree",
    "/tmp/seidroid-home",
  );
  assert.deepEqual(got, [
    "review/tree/target",
    "!review/tree/target/debug/incremental",
    "/tmp/seidroid-home/.cargo/registry/cache",
    "!/tmp/seidroid-home/.cargo/registry/src",
  ]);
});

test("resolveCachePaths refuses bare home, absolute paths, traversal, .git and exclusion-only lists", () => {
  for (const bad of ["~", "~/", "~runner/.cargo", "/etc/passwd", "../outside", "a/../b", "~/.cargo/..", ".git", ".git/config", "a\\b", "!target", "!"]) {
    assert.throws(() => resolveCachePaths(bad, "review/tree", "/tmp/home"), `expected ${bad} to throw`);
  }
});

test("hashCacheFiles matches GitHub Actions hashFiles and rejects escapes", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cache-hash-"));
  const tree = path.join(root, "tree");
  mkdirSync(path.join(tree, "sub"), { recursive: true });
  writeFileSync(path.join(tree, "Cargo.lock"), "lock-v1\n");
  writeFileSync(path.join(tree, "sub/a.toml"), "toolchain\n");
  writeFileSync(path.join(root, "secret"), "top-secret");
  symlinkSync(path.join(root, "secret"), path.join(tree, "escape"));

  assert.equal(hashCacheFiles("Cargo.lock", tree), ghHashFiles("lock-v1\n"));
  assert.equal(hashCacheFiles("sub/a.toml\nCargo.lock\nmissing.lock", tree), ghHashFiles("lock-v1\n", "toolchain\n"));
  assert.equal(hashCacheFiles("missing.lock", tree), "");
  for (const bad of ["escape", "../secret", "/etc/passwd", "~/.cargo"]) {
    assert.throws(() => hashCacheFiles(bad, tree), `expected ${bad} to throw`);
  }
});

test("expandCacheKey substitutes placeholders once", () => {
  const vars = { os: "Linux", arch: "X64", hash: "{head}", head: "abc123" };
  assert.equal(expandCacheKey("cargo-{os}-{arch}-{hash}-{head}", vars), "cargo-Linux-X64-{head}-abc123");
});

test("cacheConfig stays off when path or key is empty and expands full config otherwise", () => {
  const tree = mkdtempSync(path.join(tmpdir(), "cache-cfg-"));
  writeFileSync(path.join(tree, "Cargo.lock"), "v1");
  const base = { rawRestoreKeys: "p-{os}-", rawHashFiles: "Cargo.lock", tree, home: "/tmp/h", os: "Linux", arch: "X64", head: "deadbeef" };

  assert.deepEqual(cacheConfig({ ...base, rawPaths: "", rawKey: "p-{os}" }), { path: "", key: "", restoreKeys: "" });
  assert.deepEqual(cacheConfig({ ...base, rawPaths: "target", rawKey: "" }), { path: "", key: "", restoreKeys: "" });
  assert.throws(() => cacheConfig({ ...base, rawPaths: "target", rawKey: "a\nb" }));

  const got = cacheConfig({
    ...base,
    rawPaths: "target\n~/.cargo/registry/cache",
    rawKey: "p-{os}-{arch}-{hash}-{head}",
    rawRestoreKeys: "p-{os}-{arch}-{hash}-\np-{os}-{arch}-",
  });
  const h = ghHashFiles("v1");
  assert.equal(got.path, `${path.join(tree, "target")}\n/tmp/h/.cargo/registry/cache`);
  assert.equal(got.key, `p-Linux-X64-${h}-deadbeef`);
  assert.equal(got.restoreKeys, `p-Linux-X64-${h}-\np-Linux-X64-`);
});

test("job.ts cache writes resolved outputs to GITHUB_OUTPUT", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cache-cli-"));
  const work = path.join(root, "review");
  mkdirSync(path.join(work, "tree"), { recursive: true });
  writeFileSync(path.join(work, "tree/Cargo.lock"), "lock");
  const out = path.join(root, "output");
  writeFileSync(out, "");

  execFileSync(process.execPath, [path.resolve("src/job.ts"), "cache", "--work", work, "--home", path.join(root, "home")], {
    env: {
      ...process.env,
      GITHUB_OUTPUT: out,
      CACHE_PATH: "target\n~/.cargo/registry/cache",
      CACHE_KEY: "seth-{os}-{arch}-{hash}-{head}",
      CACHE_RESTORE_KEYS: "seth-{os}-{arch}-{hash}-\nseth-{os}-{arch}-",
      CACHE_HASH_FILES: "Cargo.lock",
      CACHE_OS: "Linux",
      CACHE_ARCH: "X64",
      CACHE_HEAD: "1234abcd",
    },
  });
  const text = readFileSync(out, "utf8");
  const h = ghHashFiles("lock");
  assert.match(text, new RegExp(`seth-Linux-X64-${h}-1234abcd`));
  assert.match(text, new RegExp(path.join(work, "tree", "target")));
  assert.match(text, new RegExp(path.join(root, "home", ".cargo", "registry", "cache")));
});
