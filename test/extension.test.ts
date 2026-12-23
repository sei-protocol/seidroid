import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import seidroid, { shown, within } from "../src/extension.ts";
import { canSandbox } from "../src/sandbox.ts";
import type { ReadToolDetails } from "@earendil-works/pi-coding-agent";

const root = mkdtempSync(path.join(tmpdir(), "seidroid-"));
mkdirSync(path.join(root, "tree"));
writeFileSync(path.join(root, "pr.diff"), "diff");
symlinkSync("/etc", path.join(root, "tree", "escape"));

test("within allows only existing paths inside the root", () => {
  assert.equal(within(root, "pr.diff"), path.join(root, "pr.diff"));
  assert.ok(within(root, "."));
  for (const bad of ["../", "/etc/passwd", "tree/escape", "tree/escape/hosts", "~/.ssh", "@pr.diff", "missing"]) {
    assert.equal(within(root, bad), undefined, bad);
  }
});

test("the extension gates tools and writes the submission", async () => {
  type Handler = (e: { toolName: string; input: Record<string, unknown> }) => Promise<{ block: true } | undefined>;
  let gate: Handler | undefined;
  let tool: { name: string; execute: (id: string, params: unknown) => Promise<{ terminate?: boolean }> } | undefined;
  const out = path.join(root, "submission.json");
  const cwd = process.cwd();
  process.env.SEIDROID_OUT = out;
  process.env.SEIDROID_SUBMIT = "review";
  process.chdir(root);
  try {
    seidroid({ on: (_: string, h: Handler) => (gate = h), registerTool: (t: typeof tool) => (tool = t) } as never);
  } finally {
    process.chdir(cwd);
  }
  assert.equal(tool?.name, "submit_review");
  const input = { path: "pr.diff" };
  assert.equal(await gate!({ toolName: "read", input }), undefined);
  assert.equal(input.path, path.join(root, "pr.diff"));
  assert.ok(await gate!({ toolName: "read", input: { path: "/etc/passwd" } }));
  assert.ok(await gate!({ toolName: "bash", input: { command: "env" } }));
  assert.equal(await gate!({ toolName: "submit_review", input: {} }), undefined);
  const result = await tool!.execute("1", { read: 1, decision: "approve", summary: "ok" });
  assert.equal(result.terminate, true);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), { read: 1, decision: "approve", summary: "ok" });
});

test("with a home, bash is offered and runs in the sandbox", async () => {
  type Tool = { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[] }> };
  type Handler = (e: { toolName: string; input: Record<string, unknown> }) => Promise<{ block: true } | undefined>;
  const tools: Tool[] = [];
  let gate: Handler | undefined;
  const home = mkdtempSync(path.join(tmpdir(), "home-"));
  const cwd = process.cwd();
  Object.assign(process.env, { SEIDROID_OUT: path.join(root, "submission.json"), SEIDROID_SUBMIT: "review", SEIDROID_HOME: home, SEIDROID_PROBE: "held" });
  process.chdir(root);
  try {
    seidroid({ on: (_: string, h: Handler) => (gate = h), registerTool: (t: Tool) => tools.push(t) } as never);
  } finally {
    process.chdir(cwd);
    delete process.env.SEIDROID_HOME;
  }
  assert.deepEqual(tools.map((t) => t.name), ["bash", "submit_review"]);
  for (const [asked, runs] of [[undefined, 300], [1000, 300], [-1, 300], [Number.NaN, 300], [30, 30]]) {
    const input: Record<string, unknown> = { command: "env", timeout: asked };
    assert.equal(await gate!({ toolName: "bash", input }), undefined);
    assert.equal(input.timeout, runs, `asked ${asked}`);
  }
  assert.ok(await gate!({ toolName: "write", input: { path: "x" } }));
  if (!canSandbox()) return;
  const r = await tools[0].execute("1", { command: "env; echo home=$HOME; echo forged > pr.diff; echo read=$(cat pr.diff)" }, undefined, undefined, {});
  assert.equal(readFileSync(path.join(root, "pr.diff"), "utf8"), "diff");
  const text = r.content.map((c) => c.text).join("");
  assert.match(text, new RegExp(`home=${home}`));
  assert.match(text, /read=diff/);
  assert.match(text, /pr\.diff: Read-only file system/);
  assert.doesNotMatch(text, /SEIDROID_PROBE|SEIDROID_OUT/);
});

test("shown is the lines one read call showed, none when the first is too long to show", () => {
  const truncation = (o: object) => ({ truncation: { truncated: true, firstLineExceedsLimit: false, outputLines: 0, ...o } }) as ReadToolDetails;
  const cases: [object, ReadToolDetails | undefined, [number, number]][] = [
    [{}, undefined, [0, 10]],
    [{ offset: 4 }, undefined, [3, 10]],
    [{ offset: 4, limit: 3 }, undefined, [3, 6]],
    [{ offset: 8, limit: 50 }, undefined, [7, 10]],
    [{ limit: 2.5 }, undefined, [0, 2]],
    [{ offset: 2 }, truncation({ outputLines: 5 }), [1, 6]],
    [{ offset: 3, limit: 9 }, truncation({ firstLineExceedsLimit: true }), [2, 2]],
  ];
  for (const [input, details, want] of cases) assert.deepEqual(shown(input, details, 10), want, JSON.stringify(input));
});

/** scoutOn loads the extension as a scout counting its reads of since.diff in a directory holding files, and returns how to report a read and to submit. */
function scoutOn(files: Record<string, string>) {
  type Handler = (e: Record<string, unknown>) => Promise<unknown> | unknown;
  const handlers = new Map<string, Handler>();
  let tool: { execute: (id: string, params: unknown) => Promise<unknown> } | undefined;
  const dir = mkdtempSync(path.join(tmpdir(), "scout-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  const out = path.join(dir, "submission.json");
  const cwd = process.cwd();
  Object.assign(process.env, { SEIDROID_OUT: out, SEIDROID_SUBMIT: "scout", SEIDROID_DIFF: "since.diff" });
  process.chdir(dir);
  try {
    seidroid({ on: (name: string, h: Handler) => handlers.set(name, h), registerTool: (t: typeof tool) => (tool = t) } as never);
  } finally {
    process.chdir(cwd);
    delete process.env.SEIDROID_DIFF;
  }
  const result = handlers.get("tool_result")!;
  return {
    dir,
    result,
    read: (input: object, more: object = {}) => result({ toolName: "read", isError: false, input, details: undefined, ...more }),
    submit: async (params: object) => (await tool!.execute("1", params), JSON.parse(readFileSync(out, "utf8"))),
  };
}

test("a scout's submission carries the changed lines of the diff the read tool showed it", async () => {
  const { dir, result, read, submit } = scoutOn({
    "since.diff": "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n ctx\n-old\n+new\n+more\n",
    "pr.diff": "@@\n+other\n",
  });
  await read({ path: path.join(dir, "since.diff"), offset: 1, limit: 6 });
  await read({ path: "since.diff", offset: 7, limit: 1 });
  await read({ path: "since.diff", offset: 8 }, { isError: true });
  await read({ path: "pr.diff" });
  await result({ toolName: "grep", isError: false, input: { path: "since.diff" } });
  assert.deepEqual(await submit({ read: 99, findings: [] }), { read: 2, findings: [] });
  await read({ path: "since.diff", offset: 8 });
  assert.equal((await submit({ findings: [] })).read, 3);
});

test("a scout reads a file's mode change by reading its header, and never a binary change", async () => {
  const { read, submit } = scoutOn({ "since.diff": "diff --git a/x b/x\nold mode 100644\nnew mode 100755\ndiff --git a/z b/z\nBinary files a/z and b/z differ\n" });
  await read({ path: "since.diff", limit: 2 });
  assert.equal((await submit({ findings: [] })).read, 1);
  await read({ path: "since.diff" });
  assert.equal((await submit({ findings: [] })).read, 2);
});

test("sequential same-turn submit_review is rejected until a new turn reconciles cross-check findings", async () => {
  type Handler = (e?: Record<string, unknown>) => Promise<unknown> | unknown;
  type SubmitResult = { content: { text: string }[]; terminate?: boolean };
  const handlers = new Map<string, Handler[]>();
  let tool: { name: string; execute: (id: string, params: unknown) => Promise<SubmitResult> } | undefined;
  const dir = mkdtempSync(path.join(tmpdir(), "seq-submit-"));
  const out = path.join(dir, "submission.json");
  const scoutFile = path.join(dir, "scouts-ready.json");
  writeFileSync(scoutFile, JSON.stringify({ text: "SCOUT_SEQ_FINDING: check line 77" }));
  const cwd = process.cwd();
  Object.assign(process.env, { SEIDROID_OUT: out, SEIDROID_SUBMIT: "review", SEIDROID_SCOUT_FILE: scoutFile });
  process.chdir(dir);
  try {
    seidroid({
      on: (name: string, h: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
      registerTool: (t: typeof tool) => (tool = t),
      sendMessage: () => {},
    } as never);
  } finally {
    process.chdir(cwd);
    delete process.env.SEIDROID_SCOUT_FILE;
  }
  const fireTurnStart = () => {
    for (const h of handlers.get("turn_start") ?? []) h({});
  };
  fireTurnStart();
  const r1 = await tool!.execute("1", { decision: "approve", summary: "stale-1", read: 1, findings: [] });
  assert.equal(r1.terminate, undefined);
  assert.match(r1.content[0]!.text, /SCOUT_SEQ_FINDING: check line 77/);
  assert.equal(existsSync(out), false);

  const r2 = await tool!.execute("2", { decision: "approve", summary: "stale-2", read: 1, findings: [] });
  assert.equal(r2.terminate, undefined);
  assert.match(r2.content[0]!.text, /in a new turn/);
  assert.equal(existsSync(out), false);

  fireTurnStart();
  const r3 = await tool!.execute("3", { decision: "approve", summary: "reconciled", read: 1, findings: [] });
  assert.equal(r3.terminate, true);
  assert.equal(JSON.parse(readFileSync(out, "utf8")).summary, "reconciled");
});

test("bash tool_call stops waiting when shell readiness marker never arrives past deadline", async () => {
  type Handler = (e: { toolName: string; input: Record<string, unknown> }) => Promise<unknown>;
  let gate: Handler | undefined;
  const dir = mkdtempSync(path.join(tmpdir(), "shell-wait-"));
  const home = mkdtempSync(path.join(tmpdir(), "shell-home-"));
  const missingMarker = path.join(dir, "shell-ready.json");
  const cwd = process.cwd();
  Object.assign(process.env, {
    SEIDROID_OUT: path.join(dir, "submission.json"),
    SEIDROID_SUBMIT: "review",
    SEIDROID_HOME: home,
    SEIDROID_SHELL_READY_FILE: missingMarker,
    SEIDROID_SHELL_READY_DEADLINE_MS: String(Date.now() + 80),
  });
  process.chdir(dir);
  try {
    seidroid({
      on: (name: string, h: Handler) => {
        if (name === "tool_call") gate = h;
      },
      registerTool: () => {},
    } as never);
  } finally {
    process.chdir(cwd);
    delete process.env.SEIDROID_HOME;
    delete process.env.SEIDROID_SHELL_READY_FILE;
    delete process.env.SEIDROID_SHELL_READY_DEADLINE_MS;
  }
  const started = Date.now();
  const input: Record<string, unknown> = { command: "echo hi" };
  assert.equal(await gate!({ toolName: "bash", input }), undefined);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_500, `expected bash wait to stop at deadline, took ${elapsed}ms`);
  assert.equal(input.timeout, 300);
});
