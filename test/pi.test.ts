import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { ergoPayload, MAX_OUTPUT } from "../plugin/extensions/ergo.ts";
import { piArgs, run } from "../src/run.ts";

const PI = path.join(import.meta.dirname, "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");

/** serve answers each request with reply, given the parsed body and its 0-based index, and keeps every body. */
async function serve(reply: (body: Record<string, unknown>, n: number, res: ServerResponse) => void): Promise<{ base: string; bodies: Record<string, unknown>[]; close(): void }> {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c)).on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      reply(body, bodies.length - 1, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, bodies, close: () => server.close() };
}

test("ergoPayload caps Ergo's output and sends its effort as reasoning_config, without the sampling fields Ergo rejects", () => {
  const built = {
    modelId: "global.amazon.ergo-1.0",
    messages: [{ role: "user", content: [{ text: "hi" }] }],
    inferenceConfig: { maxTokens: 131072, temperature: 0.2, topP: 0.9, stopSequences: ["x"] },
    additionalModelRequestFields: { reasoning_effort: "high", other: 1 },
  };
  assert.deepEqual(ergoPayload(built, "high"), {
    modelId: "global.amazon.ergo-1.0",
    messages: built.messages,
    inferenceConfig: { maxTokens: MAX_OUTPUT },
    additionalModelRequestFields: { other: 1, reasoning_config: "high" },
  });
  const effort = (level: string, modelId = "us.amazon.ergo-1.0") => (ergoPayload({ modelId }, level)?.additionalModelRequestFields as { reasoning_config: string }).reasoning_config;
  for (const [level, want] of [["off", "low"], ["minimal", "low"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"], ["max", "max"], ["", "medium"], ["constructor", "medium"]]) {
    assert.equal(effort(level), want, level);
  }
  assert.deepEqual(ergoPayload({ modelId: "us.amazon.ergo-1.0", inferenceConfig: { maxTokens: 8192 } }, "low")?.inferenceConfig, { maxTokens: 8192 });
  assert.deepEqual(ergoPayload({ modelId: "us.amazon.ergo-1.0" }, "low")?.inferenceConfig, { maxTokens: MAX_OUTPUT });
  for (const other of [{ modelId: "global.anthropic.claude-opus-4-8" }, { model: "global.amazon.ergo-1.0" }, undefined, "text"]) assert.equal(ergoPayload(other, "high"), undefined);
});

test("pi sends Ergo the request ergoPayload builds, through seidroid's arguments", async () => {
  const bedrock = await serve((_, __, res) => res.writeHead(400, { "content-type": "application/json", "x-amzn-errortype": "ValidationException" }).end('{"message":"captured"}'));
  const home = mkdtempSync(path.join(tmpdir(), "ergo-"));
  try {
    for (const [model, thinking, effort] of [["global.amazon.ergo-1.0", "xhigh", "xhigh"], ["us.amazon.ergo-1.0", "off", "low"]]) {
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        PI_CODING_AGENT_DIR: path.join(home, "agent"),
        SEIDROID_OUT: path.join(home, "submission.json"),
        SEIDROID_SUBMIT: "scout",
        SEIDROID_THINKING: thinking,
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: "AKIATEST",
        AWS_SECRET_ACCESS_KEY: "test",
        AWS_ENDPOINT_URL_BEDROCK_RUNTIME: bedrock.base,
        AWS_BEDROCK_FORCE_HTTP1: "1",
      };
      const child = spawn(process.execPath, [PI, ...piArgs("scout", `amazon-bedrock/${model}`, thinking), "-p", "Read the diff."], { env, stdio: "ignore" });
      await new Promise((r) => child.on("close", r));
      const { messages, system, toolConfig, ...rest } = bedrock.bodies.pop()!;
      assert.ok(messages && system && toolConfig, model);
      assert.deepEqual(rest, { inferenceConfig: { maxTokens: MAX_OUTPUT }, additionalModelRequestFields: { reasoning_config: effort } }, model);
    }
  } finally {
    bedrock.close();
  }
});

const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const sse = (res: ServerResponse, ...chunks: string[]) => res.writeHead(200, { "content-type": "text/event-stream" }).end(`${chunks.join("")}data: [DONE]\n\n`);
const cutOff = (res: ServerResponse) => sse(res, chunk({ content: "Still reading" }, null), chunk({}, "length"));
const submits = (res: ServerResponse) =>
  sse(res, chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "submit_findings", arguments: JSON.stringify({ inert: false, findings: [] }) } }] }, null), chunk({}, "tool_calls"));
const reads = (offset: number, limit: number) => (res: ServerResponse) =>
  sse(res, chunk({ tool_calls: [{ index: 0, id: `read_${offset}`, type: "function", function: { name: "read", arguments: JSON.stringify({ path: "pr.diff", offset, limit }) } }] }, null), chunk({}, "tool_calls"));
const throttled = (res: ServerResponse) => res.writeHead(429, { "content-type": "application/json" }).end('{"error":{"message":"Resource exhausted","code":429}}');

/** runAgainst runs role through run(), in a directory holding a pr.diff of three changed lines, against a fake OpenAI-compatible model answering with replies in turn, and returns its run.json, its submission and the requests the model saw. */
async function runAgainst(role: "scout" | "review", replies: ((res: ServerResponse) => void)[]): Promise<{ got: Record<string, unknown>; submission?: Record<string, unknown>; bodies: Record<string, unknown>[] }> {
  const model = await serve((_, n, res) => replies[Math.min(n, replies.length - 1)](res));
  const dir = mkdtempSync(path.join(tmpdir(), "settle-"));
  const agent = path.join(dir, "agent");
  mkdirSync(agent);
  writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: model.base, api: "openai-completions", apiKey: "fake", models: [{ id: "m" }] } } }));
  writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ retry: { baseDelayMs: 10 } }));
  writeFileSync(path.join(dir, "pr.diff"), "@@ -1 +1,2 @@\n-a\n+b\n+c\n");
  const saved = { ...process.env };
  const cwd = process.cwd();
  process.env.PI_CODING_AGENT_DIR = agent;
  process.chdir(dir);
  try {
    await run({ role, request: { repo: "o/r", pr: 1, diffLines: 1, fileLines: 4, ...(role === "review" ? { hasTree: false, hasStandards: false, includeNits: false, scouts: [], threads: [] } : {}) }, outDir: path.join(dir, "out"), model: "fake/m", thinking: "high", timeoutMs: 60_000 });
  } finally {
    process.env = saved;
    process.chdir(cwd);
    model.close();
  }
  const submission = path.join(dir, "out", "submission.json");
  return { got: JSON.parse(readFileSync(path.join(dir, "out", "run.json"), "utf8")), submission: existsSync(submission) ? JSON.parse(readFileSync(submission, "utf8")) : undefined, bodies: model.bodies };
}

test("a scout that stops without submitting is asked once to submit, and a scout that submitted is not", async () => {
  const recovered = await runAgainst("scout", [cutOff, submits]);
  assert.equal(recovered.bodies.length, 2);
  assert.match(JSON.stringify(recovered.bodies[1].messages), /Call submit_findings now with the findings you are confident of/);
  assert.equal(recovered.got.submitted, true);
  assert.equal(recovered.got.error, "");

  const stubborn = await runAgainst("scout", [cutOff]);
  assert.equal(stubborn.bodies.length, 2);
  assert.equal(stubborn.got.error, "the model ended without calling submit_findings");

  const submitted = await runAgainst("scout", [submits]);
  assert.equal(submitted.bodies.length, 1);
  assert.equal(submitted.got.submitted, true);
});

test("only a scout is asked to submit", async () => {
  const review = await runAgainst("review", [cutOff]);
  assert.equal(review.bodies.length, 1);
  assert.equal(review.got.error, "the model ended without calling submit_review");
});

test("run.json carries no error for a request pi retried before the scout submitted", async () => {
  const { got, bodies } = await runAgainst("scout", [throttled, submits]);
  assert.equal(bodies.length, 2);
  assert.equal(got.submitted, true);
  assert.equal(got.error, "");
});

test("a scout's submission carries the changed lines pi's read tool showed it", async () => {
  const { submission } = await runAgainst("scout", [reads(1, 2), reads(4, 9), submits]);
  assert.deepEqual(submission, { inert: false, findings: [], read: 2 });
  assert.equal((await runAgainst("scout", [submits])).submission?.read, 0);
});
