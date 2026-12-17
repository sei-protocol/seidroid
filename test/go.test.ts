import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { goConfig, goEnv, parseGoMode, parseGoVersion } from "../src/go.ts";
import { readyShell } from "../src/job.ts";
import { modelEnv } from "../src/run.ts";
import { canSandbox } from "../src/sandbox.ts";

test("parseGoMode accepts auto, on, off and rejects unknown values", () => {
  assert.equal(parseGoMode(""), "auto");
  assert.equal(parseGoMode("auto"), "auto");
  assert.equal(parseGoMode("ON"), "on");
  assert.equal(parseGoMode("true"), "on");
  assert.equal(parseGoMode("off"), "off");
  assert.equal(parseGoMode("false"), "off");
  assert.throws(() => parseGoMode("maybe"), /invalid go-toolchain mode/);
});

test("parseGoVersion reads go.mod, prefers toolchain directive, and rejects symlinks or invalid versions", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "go-ver-"));
  assert.equal(parseGoVersion(dir), undefined);

  writeFileSync(path.join(dir, "go.mod"), "module example.com/a\n\n// go 1.99.0\ngo 1.27.5 // pinned\n");
  assert.equal(parseGoVersion(dir), "1.27.5");

  writeFileSync(path.join(dir, "go.mod"), "module example.com/a\n\ngo 1.26.0\ntoolchain go1.27.5\n");
  assert.equal(parseGoVersion(dir), "1.27.5");

  writeFileSync(path.join(dir, "go.mod"), "module example.com/a\n\ngo 1.26\ntoolchain default\n");
  assert.equal(parseGoVersion(dir), "1.26");

  writeFileSync(path.join(dir, "go.mod"), "module example.com/a\n\ngo 1.27.5; rm -rf /\n");
  assert.equal(parseGoVersion(dir), undefined);

  const symDir = mkdtempSync(path.join(tmpdir(), "go-sym-"));
  symlinkSync(path.join(dir, "go.mod"), path.join(symDir, "go.mod"));
  assert.equal(parseGoVersion(symDir), undefined);
});

test("goConfig respects auto/on/off, prepare, and derives module cache keys from go.mod and go.sum", () => {
  const root = mkdtempSync(path.join(tmpdir(), "go-cfg-"));
  const tree = path.join(root, "tree");
  const home = path.join(root, "go-home");
  mkdirSync(tree);
  mkdirSync(home);

  assert.equal(goConfig({ mode: "auto", prepare: "", tree, home, os: "Linux", arch: "X64" }).enabled, false);

  writeFileSync(path.join(tree, "go.mod"), "module example.com/a\n\ngo 1.27.5\n");
  const noSum = goConfig({ mode: "auto", prepare: "", tree, home, os: "Linux", arch: "X64" });
  assert.equal(noSum.enabled, true);
  assert.equal(noSum.version, "1.27.5");
  assert.equal(noSum.path, path.join(home, "mod"));
  assert.match(noSum.key, /^seidroid-go-mod-Linux-X64-1\.27\.5-[0-9a-f]{64}$/);
  assert.equal(noSum.restoreKeys, "seidroid-go-mod-Linux-X64-1.27.5-");

  writeFileSync(path.join(tree, "go.sum"), "example.com/dep v1.0.0 h1:abc=\n");
  const withSum = goConfig({ mode: "auto", prepare: "", tree, home, os: "Linux", arch: "X64" });
  assert.notEqual(withSum.key, noSum.key);

  assert.equal(goConfig({ mode: "auto", prepare: "go mod download", tree, home, os: "Linux", arch: "X64" }).enabled, false);
  assert.equal(goConfig({ mode: "auto", prepare: "", isPrivate: true, tree, home, os: "Linux", arch: "X64" }).enabled, false);
  assert.equal(goConfig({ mode: "on", prepare: "", isPrivate: true, tree, home, os: "Linux", arch: "X64" }).enabled, true);
  assert.equal(goConfig({ mode: "on", prepare: "echo hi", tree, home, os: "Linux", arch: "X64" }).enabled, true);
  assert.equal(goConfig({ mode: "off", prepare: "", tree, home, os: "Linux", arch: "X64" }).enabled, false);
});

test("goEnv isolates offline builds and sets writable download flags", () => {
  const off = goEnv("/tmp/home", "/tmp/go/mod", "offline");
  assert.deepEqual(off, {
    GOPATH: "/tmp/home/go",
    GOMODCACHE: "/tmp/go/mod",
    GOCACHE: "/tmp/home/.cache/go-build",
    GOTOOLCHAIN: "local",
    GOPROXY: "off",
    GOSUMDB: "off",
  });

  const dl = goEnv("/tmp/home", "/tmp/go/mod", "download");
  assert.deepEqual(dl, {
    GOPATH: "/tmp/home/go",
    GOMODCACHE: "/tmp/go/mod",
    GOCACHE: "/tmp/home/.cache/go-build",
    GOTOOLCHAIN: "local",
    GOFLAGS: "-modcacherw",
  });
  assert.equal("GOWORK" in dl, "GOWORK" in off);
});

test("modelEnv strips ambient SEIDROID_GO_MODCACHE and sets it only when passed", () => {
  const prev = process.env.SEIDROID_GO_MODCACHE;
  process.env.SEIDROID_GO_MODCACHE = "/ambient";
  try {
    assert.equal(modelEnv({ role: "review", model: "anthropic/claude-opus-5-5", thinking: "high", submission: "/o" }).SEIDROID_GO_MODCACHE, undefined);
    assert.equal(modelEnv({ role: "review", model: "anthropic/claude-opus-5-5", thinking: "high", submission: "/o", goModCache: "/mod" }).SEIDROID_GO_MODCACHE, "/mod");
  } finally {
    if (prev === undefined) delete process.env.SEIDROID_GO_MODCACHE;
    else process.env.SEIDROID_GO_MODCACHE = prev;
  }
});

test("job.ts go-config emits GITHUB_OUTPUT and respects go-toolchain=off", () => {
  const root = mkdtempSync(path.join(tmpdir(), "go-cli-"));
  const work = path.join(root, "review");
  const tree = path.join(work, "tree");
  const home = path.join(root, "seidroid-go");
  const ghOut = path.join(root, "github_output");
  mkdirSync(tree, { recursive: true });
  writeFileSync(path.join(tree, "go.mod"), "module example.com/a\n\ngo 1.27.5\n");
  writeFileSync(ghOut, "");

  const off = spawnSync(process.execPath, [path.resolve("src/job.ts"), "go-config", "--work", work, "--home", home], {
    env: { ...process.env, GITHUB_OUTPUT: ghOut, GO_TOOLCHAIN: "off", CACHE_OS: "Linux", CACHE_ARCH: "X64" },
    encoding: "utf8",
  });
  assert.equal(off.status, 0, off.stderr);
  assert.match(readFileSync(ghOut, "utf8"), /enabled=false/);

  writeFileSync(ghOut, "");
  const priv = spawnSync(process.execPath, [path.resolve("src/job.ts"), "go-config", "--work", work, "--home", home], {
    env: { ...process.env, GITHUB_OUTPUT: ghOut, GO_TOOLCHAIN: "auto", PREPARE: "", PRIVATE: "true", CACHE_OS: "Linux", CACHE_ARCH: "X64" },
    encoding: "utf8",
  });
  assert.equal(priv.status, 0, priv.stderr);
  assert.match(readFileSync(ghOut, "utf8"), /enabled=false/);

  writeFileSync(ghOut, "");
  const auto = spawnSync(process.execPath, [path.resolve("src/job.ts"), "go-config", "--work", work, "--home", home], {
    env: { ...process.env, GITHUB_OUTPUT: ghOut, GO_TOOLCHAIN: "auto", PREPARE: "", PRIVATE: "false", CACHE_OS: "Linux", CACHE_ARCH: "X64" },
    encoding: "utf8",
  });
  assert.equal(auto.status, 0, auto.stderr);
  const out = readFileSync(ghOut, "utf8");
  if (canSandbox()) {
    assert.match(out, /enabled=true/);
    assert.match(out, /version=1\.27\.5/);
    assert.ok(existsSync(path.join(root, "seidroid-go-cache-bin", "tar")));
  } else {
    assert.match(out, /enabled=false/);
  }
});

test("readyShell keeps tree read-only during go mod download, keeps GOMODCACHE writable during prepare, and supports restore-only mode", { skip: !canSandbox() && "bubblewrap cannot sandbox here" }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), "go-shell-"));
  const work = path.join(root, "review");
  const tree = path.join(work, "tree");
  const home = path.join(root, "home");
  const modCache = path.join(root, "mod");
  const out = path.join(root, "out");
  mkdirSync(tree, { recursive: true });

  // Restore-only mode (used by replies on cache hit) skips download and marks goReady immediately.
  const restored = readyShell({ home, out, "go-modcache": modCache, "go-mod-download": "false" }, work);
  await restored.ready;
  assert.equal(restored.goReady, true);
  assert.equal(existsSync(path.join(out, "shell.json")), false);

  // Download with a broken go.mod fails without mutating tree and leaves goReady false; prepare can still write GOMODCACHE.
  writeFileSync(path.join(tree, "go.mod"), "not a valid go.mod\n");
  const s = readyShell(
    { home, out, "go-modcache": modCache, prepare: 'touch "$GOMODCACHE/prepare-ok"' },
    work,
    { prepare: 30_000, warm: 30_000 },
  );
  await s.ready;
  assert.equal(s.goReady, false);
  assert.equal(existsSync(path.join(tree, "go.sum")), false);
  assert.equal(existsSync(path.join(modCache, "prepare-ok")), true);
});
