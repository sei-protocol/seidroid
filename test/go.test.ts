import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { goConfig, goEnv, hasCachedModules, parseGoMode, parseGoVersion } from "../src/go.ts";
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

  // go.work takes precedence when its version is higher than go.mod (numeric comparison).
  const workDir = mkdtempSync(path.join(tmpdir(), "go-work-"));
  writeFileSync(path.join(workDir, "go.work"), "go 1.27.5\n");
  assert.equal(parseGoVersion(workDir), undefined);
  writeFileSync(path.join(workDir, "go.mod"), "module example.com/a\n\ngo 1.9.9\n");
  assert.equal(parseGoVersion(workDir), "1.27.5");
  writeFileSync(path.join(workDir, "go.work"), "go 1.26.0\ntoolchain go1.28.1\n");
  assert.equal(parseGoVersion(workDir), "1.28.1");
  writeFileSync(path.join(workDir, "go.mod"), "module example.com/a\n\ngo 1.29.0\n");
  assert.equal(parseGoVersion(workDir), "1.29.0");
  writeFileSync(path.join(workDir, "go.mod"), "module example.com/a\n\ngo 1.27\n");
  writeFileSync(path.join(workDir, "go.work"), "go 1.27.0\n");
  assert.equal(parseGoVersion(workDir), "1.27.0");

  // Symlinked go.work is ignored and falls back to go.mod.
  const workSymDir = mkdtempSync(path.join(tmpdir(), "go-work-sym-"));
  writeFileSync(path.join(workSymDir, "go.mod"), "module example.com/a\n\ngo 1.26.0\n");
  symlinkSync(path.join(workDir, "go.work"), path.join(workSymDir, "go.work"));
  assert.equal(parseGoVersion(workSymDir), "1.26.0");
});

test("hasCachedModules distinguishes populated module caches from empty metadata", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "go-modcache-"));
  assert.equal(hasCachedModules(path.join(dir, "missing")), false);
  assert.equal(hasCachedModules(dir), false);

  mkdirSync(path.join(dir, "cache", "download", "sumdb", "sum.golang.org"), { recursive: true });
  writeFileSync(path.join(dir, "cache", "lock"), "");
  writeFileSync(path.join(dir, "cache", "download", "sumdb", "sum.golang.org", "latest"), "ok");
  assert.equal(hasCachedModules(dir), false);

  mkdirSync(path.join(dir, "cache", "download", "example.com", "mod", "@v"), { recursive: true });
  writeFileSync(path.join(dir, "cache", "download", "example.com", "mod", "@v", "v1.0.0.zip"), "zip");
  assert.equal(hasCachedModules(dir), true);

  const unpacked = mkdtempSync(path.join(tmpdir(), "go-modcache-unpacked-"));
  mkdirSync(path.join(unpacked, "example.com", "mod@v1.0.0"), { recursive: true });
  assert.equal(hasCachedModules(unpacked), true);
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

test("readyShell orders prepare before download, handles failed/successful prepare and warm unblocking, and supports restore-only mode", { skip: !canSandbox() && "bubblewrap cannot sandbox here" }, async () => {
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

  // When prepare fails, go mod download and warm are both skipped (preventing private-module leaks).
  writeFileSync(path.join(tree, "go.mod"), "not a valid go.mod\n");
  const outFail = path.join(root, "out-fail");
  const failedPrep = readyShell(
    { home, out: outFail, "go-modcache": modCache, prepare: "exit 1", warm: "echo warm" },
    work,
    { prepare: 30_000, warm: 30_000 },
  );
  await failedPrep.ready;
  assert.equal(failedPrep.goReady, false);
  const failJson = JSON.parse(readFileSync(path.join(outFail, "shell.json"), "utf8"));
  assert.equal(failJson.prepare.outcome, "failed");
  assert.equal(failJson.goModDownload.outcome, "skipped");
  assert.equal(failJson.warm.outcome, "skipped");

  // When prepare succeeds and populates GOMODCACHE, a failing download does not block warm and goReady is true;
  // when prepare succeeds without populating GOMODCACHE, warm still runs but goReady stays false.
  const modEmpty = path.join(root, "mod-empty");
  const outEmpty = path.join(root, "out-empty");
  const prepEmpty = readyShell(
    { home, out: outEmpty, "go-modcache": modEmpty, prepare: "true", warm: "true" },
    work,
    { prepare: 30_000, warm: 30_000 },
  );
  await prepEmpty.ready;
  assert.equal(prepEmpty.goReady, false);
  const emptyJson = JSON.parse(readFileSync(path.join(outEmpty, "shell.json"), "utf8"));
  assert.equal(emptyJson.prepare.outcome, "ok");
  assert.equal(emptyJson.warm.outcome, "ok");

  const modPop = path.join(root, "mod-pop");
  const outPop = path.join(root, "out-pop");
  const prepPop = readyShell(
    { home, out: outPop, "go-modcache": modPop, prepare: 'mkdir -p "$GOMODCACHE/example.com/dep@v1.0.0"', warm: "true" },
    work,
    { prepare: 30_000, warm: 30_000 },
  );
  await prepPop.ready;
  assert.equal(prepPop.goReady, true);
  assert.equal(existsSync(path.join(tree, "go.sum")), false);
  const popJson = JSON.parse(readFileSync(path.join(outPop, "shell.json"), "utf8"));
  assert.equal(popJson.prepare.outcome, "ok");
  assert.equal(popJson.warm.outcome, "ok");

  // Deterministic fake `go` binary placed inside each test's bound HOME verifies:
  // (1) prepare runs before `go mod download` in the same HOME,
  // (2) tree is read-only during `go mod download`, and
  // (3) a read-only go.sum error is non-fatal when GOMODCACHE has modules and fatal when empty.
  const writeFakeGo = (h: string, requirePrep: boolean): string => {
    const bin = path.join(h, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      path.join(bin, "go"),
      `#!/bin/sh
${requirePrep ? 'if [ ! -f "$HOME/prep-ran" ]; then echo "prepare did not run first" >&2; exit 2; fi' : ""}
if touch go.sum 2>/dev/null; then
  echo "tree was writable during go mod download" >&2
  exit 3
fi
echo "go: updating go.sum: open $PWD/go.sum: read-only file system" >&2
exit 1
`,
      { mode: 0o755 },
    );
    return bin;
  };
  const prevPath = process.env.PATH;
  try {
    const homeRoEmpty = path.join(root, "home-ro-empty");
    const modRoEmpty = path.join(root, "mod-ro-empty");
    const outRoEmpty = path.join(root, "out-ro-empty");
    process.env.PATH = `${writeFakeGo(homeRoEmpty, false)}:${prevPath ?? "/usr/bin:/bin"}`;
    const roEmpty = readyShell(
      { home: homeRoEmpty, out: outRoEmpty, "go-modcache": modRoEmpty, warm: "true" },
      work,
      { prepare: 30_000, warm: 30_000 },
    );
    await roEmpty.ready;
    assert.equal(roEmpty.goReady, false);
    assert.equal(JSON.parse(readFileSync(path.join(outRoEmpty, "shell.json"), "utf8")).warm.outcome, "skipped");

    const homeRoWarm = path.join(root, "home-ro-warm");
    const modRoWarm = path.join(root, "mod-ro-warm");
    mkdirSync(path.join(modRoWarm, "example.com", "dep@v1.0.0"), { recursive: true });
    const outRoWarm = path.join(root, "out-ro-warm");
    process.env.PATH = `${writeFakeGo(homeRoWarm, false)}:${prevPath ?? "/usr/bin:/bin"}`;
    const roWarm = readyShell(
      { home: homeRoWarm, out: outRoWarm, "go-modcache": modRoWarm, warm: "true" },
      work,
      { prepare: 30_000, warm: 30_000 },
    );
    await roWarm.ready;
    assert.equal(roWarm.goReady, true);
    assert.equal(JSON.parse(readFileSync(path.join(outRoWarm, "shell.json"), "utf8")).warm.outcome, "ok");

    const homeOrder = path.join(root, "home-order");
    const modOrder = path.join(root, "mod-order");
    const outOrder = path.join(root, "out-order");
    process.env.PATH = `${writeFakeGo(homeOrder, true)}:${prevPath ?? "/usr/bin:/bin"}`;
    const ordered = readyShell(
      { home: homeOrder, out: outOrder, "go-modcache": modOrder, prepare: 'touch "$HOME/prep-ran" && mkdir -p "$GOMODCACHE/example.com/a@v1.0.0"' },
      work,
      { prepare: 30_000, warm: 30_000 },
    );
    await ordered.ready;
    assert.equal(ordered.goReady, true);
    const orderLog = readFileSync(path.join(outOrder, "shell.log"), "utf8");
    assert.doesNotMatch(orderLog, /prepare did not run first|tree was writable/);
    assert.match(orderLog, /updating go\.sum/);
  } finally {
    process.env.PATH = prevPath;
  }
});
