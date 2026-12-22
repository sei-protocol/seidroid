import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { touchedGoModules } from "../src/gocheck.ts";
import { modelEnv } from "../src/run.ts";

test("touchedGoModules groups touched Go packages by nearest go.mod and skips non-Go or missing dirs", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gocheck-"));
  try {
    writeFileSync(path.join(dir, "go.mod"), "module example.com/root\n\ngo 1.24\n");
    writeFileSync(path.join(dir, "main.go"), "package main\n");
    mkdirSync(path.join(dir, "pkg", "a"), { recursive: true });
    writeFileSync(path.join(dir, "pkg", "a", "a.go"), "package a\n");
    mkdirSync(path.join(dir, "docs"), { recursive: true });
    writeFileSync(path.join(dir, "docs", "readme.md"), "# hi\n");
    mkdirSync(path.join(dir, "sub", "inner"), { recursive: true });
    writeFileSync(path.join(dir, "sub", "go.mod"), "module example.com/sub\n\ngo 1.24\n");
    writeFileSync(path.join(dir, "sub", "inner", "x.go"), "package inner\n");

    const mods = touchedGoModules(dir, [
      "main.go",
      "pkg/a/a.go",
      "pkg/a/a_test.go",
      "docs/readme.md",
      "deleted/gone.go",
      "../escape.go",
      "sub/inner/x.go",
    ]);
    assert.deepEqual(mods, [
      { modDir: ".", packages: [".", "./pkg/a"] },
      { modDir: "sub", packages: ["./inner"] },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("modelEnv strips ambient SEIDROID_CHECK_FILE and SEIDROID_CHECK_DEADLINE_MS", () => {
  const prevFile = process.env.SEIDROID_CHECK_FILE;
  const prevDeadline = process.env.SEIDROID_CHECK_DEADLINE_MS;
  process.env.SEIDROID_CHECK_FILE = "/tmp/leaked";
  process.env.SEIDROID_CHECK_DEADLINE_MS = "123";
  try {
    const clean = modelEnv({ role: "review", model: "anthropic/m", thinking: "high", submission: "/tmp/sub.json" });
    assert.equal(clean.SEIDROID_CHECK_FILE, undefined);
    assert.equal(clean.SEIDROID_CHECK_DEADLINE_MS, undefined);
    const passed = modelEnv({ role: "review", model: "anthropic/m", thinking: "high", submission: "/tmp/sub.json", checkFile: "/tmp/c.json", checkDeadlineMs: 999 });
    assert.equal(passed.SEIDROID_CHECK_FILE, "/tmp/c.json");
    assert.equal(passed.SEIDROID_CHECK_DEADLINE_MS, "999");
  } finally {
    if (prevFile === undefined) delete process.env.SEIDROID_CHECK_FILE;
    else process.env.SEIDROID_CHECK_FILE = prevFile;
    if (prevDeadline === undefined) delete process.env.SEIDROID_CHECK_DEADLINE_MS;
    else process.env.SEIDROID_CHECK_DEADLINE_MS = prevDeadline;
  }
});
