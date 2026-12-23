import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ergoPayload, MAX_OUTPUT } from "../plugin/extensions/ergo.ts";
import { scout } from "../src/job.ts";
import { piArgs, run } from "../src/run.ts";
import { DEEP_REVIEW } from "../src/scout.ts";

const PI = path.join(import.meta.dirname, "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");

/** serve answers each request with reply, given the parsed body and its 0-based index, and keeps every body and its headers. */
async function serve(reply: (body: Record<string, unknown>, n: number, res: ServerResponse) => void): Promise<{ base: string; bodies: Record<string, unknown>[]; headers: IncomingMessage["headers"][]; close(): void }> {
  const bodies: Record<string, unknown>[] = [];
  const headers: IncomingMessage["headers"][] = [];
  const server = createServer((req: IncomingMessage, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c)).on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      headers.push(req.headers);
      reply(body, bodies.length - 1, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, bodies, headers, close: () => server.close() };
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
  sse(res, chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "submit_findings", arguments: JSON.stringify({ findings: [] }) } }] }, null), chunk({}, "tool_calls"));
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

const expired = (res: ServerResponse) =>
  res.writeHead(401, { "content-type": "application/json" }).end('{"error":{"message":"Your authentication token has expired.","type":"invalid_request_error","code":"token_expired"}}');

/** runOpenAI runs a federated openai/m scout against a fake OpenAI API and a fake OIDC/token-exchange server that mints sequential tokens. */
async function runOpenAI(
  replies: ((res: ServerResponse, tokens: string[]) => void)[],
  refreshMs = 60_000,
): Promise<{ got: Record<string, unknown>; auths: (string | undefined)[]; tokens: string[]; transcript: string }> {
  const tokens: string[] = [];
  const authServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url?.startsWith("/oidc")) return res.writeHead(200, { "content-type": "application/json" }).end('{"value":"gh-oidc-jwt"}');
      const next = `openai-ephemeral-token-${tokens.length + 1}`;
      tokens.push(next);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: next }));
    });
  });
  await new Promise<void>((r) => authServer.listen(0, "127.0.0.1", r));
  const authBase = `http://127.0.0.1:${(authServer.address() as { port: number }).port}`;
  const model = await serve((_, n, res) => replies[Math.min(n, replies.length - 1)](res, tokens));
  const dir = mkdtempSync(path.join(tmpdir(), "openai-refresh-"));
  const agent = path.join(dir, "agent");
  mkdirSync(agent);
  writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { openai: { baseUrl: model.base, api: "openai-completions", apiKey: "OPENAI_API_KEY", models: [{ id: "m" }] } } }));
  writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ retry: { baseDelayMs: 10 } }));
  writeFileSync(path.join(dir, "pr.diff"), "@@ -1 +1,2 @@\n-a\n+b\n+c\n");
  const saved = { ...process.env };
  const cwd = process.cwd();
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = `${authBase}/oidc`;
  process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "gh-bearer-token";
  process.env.OPENAI_IDENTITY_PROVIDER_ID = "idp_test";
  process.env.OPENAI_SERVICE_ACCOUNT_ID = "sa_test";
  process.chdir(dir);
  try {
    await run({
      role: "scout",
      request: { repo: "o/r", pr: 1, diffLines: 1, fileLines: 4 },
      outDir: path.join(dir, "out"),
      model: "openai/m",
      thinking: "high",
      timeoutMs: 60_000,
      transcript: true,
      openAITokenUrl: `${authBase}/token`,
      refreshMs,
    });
  } finally {
    process.env = saved;
    process.chdir(cwd);
    model.close();
    authServer.close();
  }
  return {
    got: JSON.parse(readFileSync(path.join(dir, "out", "run.json"), "utf8")),
    auths: model.headers.map((h) => h.authorization),
    tokens,
    transcript: readFileSync(path.join(dir, "out", "record", "transcript.jsonl"), "utf8"),
  };
}

test("a scout's submission carries the changed lines pi's read tool showed it", async () => {
  const { submission } = await runAgainst("scout", [reads(1, 2), reads(4, 9), submits]);
  assert.deepEqual(submission, { findings: [], read: 2 });
  assert.equal((await runAgainst("scout", [submits])).submission?.read, 0);
});

test("federated OpenAI runs send refreshed tokens on later requests and scrub them from the transcript", async () => {
  const { got, auths, tokens, transcript } = await runOpenAI(
    [
      (res, minted) => {
        const before = minted.length;
        const poll = setInterval(() => {
          if (minted.length <= before) return;
          clearInterval(poll);
          reads(1, 2)(res);
        }, 10);
        poll.unref();
      },
      (res, minted) => {
        const latest = minted.at(-1)!;
        sse(res, chunk({ content: `leaked ${latest}`, tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "submit_findings", arguments: JSON.stringify({ findings: [] }) } }] }, null), chunk({}, "tool_calls"));
      },
    ],
    100,
  );
  assert.equal(got.submitted, true);
  assert.equal(got.error, "");
  assert.equal(auths.length, 2);
  const first = auths[0]!.replace(/^Bearer /, "");
  const second = auths[1]!.replace(/^Bearer /, "");
  assert.ok(tokens.includes(first));
  assert.ok(tokens.includes(second));
  assert.ok(tokens.indexOf(second) > tokens.indexOf(first));
  for (const t of tokens) assert.doesNotMatch(transcript, new RegExp(t));
  assert.match(transcript, /"withheld":"a credential this process holds"/);
});

test("federated OpenAI runs refresh once and retry after a 401 token_expired", async () => {
  const { got, auths, tokens } = await runOpenAI([expired, submits]);
  assert.equal(got.submitted, true);
  assert.equal(got.error, "");
  assert.deepEqual(auths, [`Bearer ${tokens[0]}`, `Bearer ${tokens[1]}`]);
  assert.equal(tokens.length, 2);

  const stuck = await runOpenAI([expired]);
  assert.equal(stuck.got.submitted, false);
  assert.match(String(stuck.got.error), /401.*token_expired/);
  assert.deepEqual(stuck.auths, [`Bearer ${stuck.tokens[0]}`, `Bearer ${stuck.tokens[1]}`]);
  assert.equal(stuck.tokens.length, 2);
});

const submitReview = (summary: string) => (res: ServerResponse) =>
  sse(
    res,
    chunk(
      {
        tool_calls: [
          {
            index: 0,
            id: `sub_${summary}`,
            type: "function",
            function: { name: "submit_review", arguments: JSON.stringify({ read: true, decision: "approve", summary, inline_comments: [] }) },
          },
        ],
      },
      null,
    ),
    chunk({}, "tool_calls"),
  );

test("concurrent scout readings gate submit_review when scout finishes late", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "scout-gate-"));
  const scoutFile = path.join(dir, "scouts-ready.json");
  const model = await serve((_, n, res) => {
    if (n === 0) {
      setTimeout(() => writeFileSync(scoutFile, JSON.stringify({ text: "SCOUT_LATE_FINDING: check line 42" })), 250);
      submitReview("early")(res);
    } else {
      submitReview("reconciled")(res);
    }
  });
  const agent = path.join(dir, "agent");
  mkdirSync(agent);
  writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: model.base, api: "openai-completions", apiKey: "fake", models: [{ id: "m" }] } } }));
  writeFileSync(path.join(dir, "pr.diff"), "@@ -1 +1,2 @@\n-a\n+b\n+c\n");
  const saved = { ...process.env };
  const cwd = process.cwd();
  process.env.PI_CODING_AGENT_DIR = agent;
  process.chdir(dir);
  try {
    await run({
      role: "review",
      request: { repo: "o/r", pr: 1, diffLines: 1, hasTree: false, hasStandards: false, includeNits: false, scouts: [], threads: [] },
      outDir: path.join(dir, "out"),
      model: "fake/m",
      thinking: "high",
      timeoutMs: 60_000,
      scoutFile,
    });
  } finally {
    process.env = saved;
    process.chdir(cwd);
    model.close();
  }
  const got = JSON.parse(readFileSync(path.join(dir, "out", "run.json"), "utf8"));
  const sub = JSON.parse(readFileSync(path.join(dir, "out", "submission.json"), "utf8"));
  assert.equal(got.submitted, true);
  assert.equal(model.bodies.length, 2);
  assert.match(JSON.stringify(model.bodies[1]!.messages), /SCOUT_LATE_FINDING: check line 42/);
  assert.equal(sub.summary, "reconciled");
});

test("concurrent scout readings steer an in-flight review before submit_review", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "scout-steer-"));
  const scoutFile = path.join(dir, "scouts-ready.json");
  const model = await serve((_, n, res) => {
    if (n === 0) {
      writeFileSync(scoutFile, JSON.stringify({ text: "SCOUT_STEER_FINDING: check line 99" }));
      setTimeout(() => reads(1, 2)(res), 500);
    } else {
      submitReview("steered")(res);
    }
  });
  const agent = path.join(dir, "agent");
  mkdirSync(agent);
  writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: model.base, api: "openai-completions", apiKey: "fake", models: [{ id: "m" }] } } }));
  writeFileSync(path.join(dir, "pr.diff"), "@@ -1 +1,2 @@\n-a\n+b\n+c\n");
  const saved = { ...process.env };
  const cwd = process.cwd();
  process.env.PI_CODING_AGENT_DIR = agent;
  process.chdir(dir);
  try {
    await run({
      role: "review",
      request: { repo: "o/r", pr: 1, diffLines: 1, hasTree: false, hasStandards: false, includeNits: false, scouts: [], threads: [] },
      outDir: path.join(dir, "out"),
      model: "fake/m",
      thinking: "high",
      timeoutMs: 60_000,
      scoutFile,
    });
  } finally {
    process.env = saved;
    process.chdir(cwd);
    model.close();
  }
  const got = JSON.parse(readFileSync(path.join(dir, "out", "run.json"), "utf8"));
  const sub = JSON.parse(readFileSync(path.join(dir, "out", "submission.json"), "utf8"));
  assert.equal(got.submitted, true);
  assert.equal(model.bodies.length, 2);
  assert.match(JSON.stringify(model.bodies[1]!.messages), /SCOUT_STEER_FINDING: check line 99/);
  assert.equal(sub.summary, "steered");
});

test("submit_review stops waiting and submits once scoutDeadlineMs elapses without scouts arriving", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "scout-deadline-"));
  const scoutFile = path.join(dir, "scouts-ready.json");
  const model = await serve((_, __, res) => submitReview("submitted after scout deadline")(res));
  const agent = path.join(dir, "agent");
  mkdirSync(agent);
  writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: model.base, api: "openai-completions", apiKey: "fake", models: [{ id: "m" }] } } }));
  writeFileSync(path.join(dir, "pr.diff"), "@@ -1 +1,2 @@\n-a\n+b\n+c\n");
  const saved = { ...process.env };
  const cwd = process.cwd();
  process.env.PI_CODING_AGENT_DIR = agent;
  process.chdir(dir);
  try {
    await run({
      role: "review",
      request: { repo: "o/r", pr: 1, diffLines: 1, hasTree: false, hasStandards: false, includeNits: false, scouts: [], threads: [] },
      outDir: path.join(dir, "out"),
      model: "fake/m",
      thinking: "high",
      timeoutMs: 60_000,
      scoutFile,
      scoutDeadlineMs: Date.now() + 250,
    });
  } finally {
    process.env = saved;
    process.chdir(cwd);
    model.close();
  }
  const got = JSON.parse(readFileSync(path.join(dir, "out", "run.json"), "utf8"));
  const sub = JSON.parse(readFileSync(path.join(dir, "out", "submission.json"), "utf8"));
  assert.equal(got.submitted, true);
  assert.equal(model.bodies.length, 1);
  assert.equal(sub.summary, "submitted after scout deadline");
});

test("review model anthropic/claude-opus-5-5 and DEEP_REVIEW.model have >= 1M contextWindow", async () => {
  const runtime = await ModelRuntime.create();
  const registry = new ModelRegistry(runtime);
  for (const spec of new Set(["anthropic/claude-opus-5-5", DEEP_REVIEW.model])) {
    const [provider, id] = spec.split("/", 2);
    const model = registry.find(provider!, id!);
    assert.ok(model, `expected ${spec} in pi model registry`);
    assert.ok(model.contextWindow >= 1_000_000, `expected ${spec} contextWindow >= 1_000_000, got ${model.contextWindow}`);
  }
});

test("two submit_review calls in one turn are both blocked until a new turn reconciles cross-check findings", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "double-submit-"));
  const scoutFile = path.join(dir, "scouts-ready.json");
  const replies = [
    (res: ServerResponse) => {
      writeFileSync(scoutFile, JSON.stringify({ text: "SCOUT_DOUBLE_FINDING: check line 77" }));
      sse(
        res,
        chunk(
          {
            tool_calls: [
              { index: 0, id: "call_sub_1", type: "function", function: { name: "submit_review", arguments: JSON.stringify({ decision: "approve", summary: "stale-1", read: 1, findings: [] }) } },
              { index: 1, id: "call_sub_2", type: "function", function: { name: "submit_review", arguments: JSON.stringify({ decision: "approve", summary: "stale-2", read: 1, findings: [] }) } },
            ],
          },
          null,
        ),
        chunk({}, "tool_calls"),
      );
    },
    submitReview("reconciled-turn-2"),
  ];
  const model = await serve((_, n, res) => (replies[n] ?? replies.at(-1)!)(res));
  const agent = path.join(dir, "agent");
  mkdirSync(agent);
  writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: model.base, api: "openai-completions", apiKey: "fake", models: [{ id: "m" }] } } }));
  writeFileSync(path.join(dir, "pr.diff"), "@@ -1 +1,2 @@\n-a\n+b\n+c\n");
  const saved = { ...process.env };
  const cwd = process.cwd();
  process.env.PI_CODING_AGENT_DIR = agent;
  process.chdir(dir);
  try {
    await run({
      role: "review",
      request: { repo: "o/r", pr: 1, diffLines: 1, fileLines: 4, hasTree: false, hasStandards: false, includeNits: false, scouts: [], threads: [] },
      outDir: path.join(dir, "out"),
      model: "fake/m",
      thinking: "high",
      timeoutMs: 60_000,
      scoutFile,
    });
  } finally {
    process.env = saved;
    process.chdir(cwd);
    model.close();
  }
  const got = JSON.parse(readFileSync(path.join(dir, "out", "run.json"), "utf8"));
  const sub = JSON.parse(readFileSync(path.join(dir, "out", "submission.json"), "utf8"));
  assert.equal(got.submitted, true);
  assert.equal(model.bodies.length, 2);
  assert.match(JSON.stringify(model.bodies[1]!.messages), /SCOUT_DOUBLE_FINDING: check line 77/);
  assert.equal(sub.summary, "reconciled-turn-2");
});

test("scout publishes fast scout reading plus cut-off note at deadline before a lingering scout exits", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "scout-cutoff-"));
  const out = path.join(dir, "out");
  mkdirSync(out);
  const cli = path.join(dir, "fake-scout.mjs");
  writeFileSync(
    cli,
    `import { writeFileSync } from "node:fs";
const modelIdx = process.argv.indexOf("--model");
const model = modelIdx >= 0 ? process.argv[modelIdx + 1] : "";
if (model.includes("fast")) {
  writeFileSync(process.env.SEIDROID_OUT, JSON.stringify({ read: 1, findings: [{ file: "a.go", line: 10, severity: "high", detail: "fast bug" }] }));
  process.exit(0);
}
process.on("SIGTERM", () => {});
setTimeout(() => process.exit(0), 700);
`,
  );
  let readyReadings: Awaited<ReturnType<typeof scout>> | undefined;
  let readyAt = 0;
  const started = Date.now();
  const timeoutMs = 250;
  const finalReadings = await scout({
    models: [
      { model: "fake/fast", thinking: "high" },
      { model: "fake/slow", thinking: "high" },
    ],
    request: { repo: "o/r", pr: 1, diffLines: 1, fileLines: 4 },
    work: dir,
    out,
    base: "a".repeat(40),
    head: "b".repeat(40),
    timeoutMs,
    deadlineMs: started + timeoutMs,
    onReady: (r) => {
      readyAt = Date.now();
      readyReadings = r;
    },
    transcript: false,
    cli,
  });
  const settledAt = Date.now();
  assert.ok(readyReadings, "expected onReady to publish at cutoff");
  assert.ok(readyAt < settledAt - 150, `expected onReady (${readyAt - started}ms) well before scout() settled (${settledAt - started}ms)`);
  assert.equal(readyReadings.length, 2);
  assert.equal(readyReadings[0]!.note, "");
  assert.equal(readyReadings[0]!.findings[0]!.detail, "fast bug");
  assert.match(readyReadings[1]!.note, /cut off for time/);
  assert.equal(finalReadings[0]!.findings[0]!.detail, "fast bug");
  assert.match(finalReadings[1]!.note, /cut off for time/);
});

test("scout cutoff timer catches a throwing onReady callback without crashing", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "scout-cutoff-throw-"));
  const out = path.join(dir, "out");
  mkdirSync(out);
  const cli = path.join(dir, "fake-scout.mjs");
  writeFileSync(
    cli,
    `process.on("SIGTERM", () => {});
setTimeout(() => process.exit(0), 400);
`,
  );
  let called = 0;
  const started = Date.now();
  const readings = await scout({
    models: [{ model: "fake/slow", thinking: "high" }],
    request: { repo: "o/r", pr: 1, diffLines: 1, fileLines: 4 },
    work: dir,
    out,
    base: "a".repeat(40),
    head: "b".repeat(40),
    timeoutMs: 120,
    deadlineMs: started + 120,
    onReady: () => {
      called++;
      throw new Error("simulated publish failure");
    },
    transcript: false,
    cli,
  });
  assert.equal(called, 1);
  assert.equal(readings.length, 1);
  assert.match(readings[0]!.note, /cut off for time/);
});

test("run extends deadline when readyBudget settles so shell setup does not eat review timeoutMs", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ready-budget-"));
  const outDir = path.join(dir, "out");
  const cli = path.join(dir, "fake-review.mjs");
  writeFileSync(
    cli,
    `import { writeFileSync } from "node:fs";
setTimeout(() => {
  writeFileSync(process.env.SEIDROID_OUT, JSON.stringify({ decision: "approve", summary: "after shell ready", read: 1, findings: [] }));
  process.exit(0);
}, 320);
`,
  );
  let releaseReady!: () => void;
  const ready = new Promise<void>((r) => {
    releaseReady = r;
  });
  setTimeout(releaseReady, 180);
  await run({
    role: "review",
    request: { repo: "o/r", pr: 1, diffLines: 1, fileLines: 4, hasTree: false, hasStandards: false, includeNits: false, scouts: [], threads: [] },
    outDir,
    model: "fake/m",
    thinking: "high",
    timeoutMs: 220,
    readyBudget: { ready, timeoutMs: 250 },
    cli,
  });
  const got = JSON.parse(readFileSync(path.join(outDir, "run.json"), "utf8"));
  const sub = JSON.parse(readFileSync(path.join(outDir, "submission.json"), "utf8"));
  assert.equal(got.submitted, true);
  assert.equal(got.error, "");
  assert.equal(sub.summary, "after shell ready");
});

test("run sends SIGKILL after grace when a timed-out child ignores SIGTERM", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sigkill-grace-"));
  const outDir = path.join(dir, "out");
  const sigtermFile = path.join(dir, "got-sigterm");
  const cli = path.join(dir, "stubborn.mjs");
  writeFileSync(
    cli,
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(sigtermFile)}, "ignored"); });
setTimeout(() => {}, 60_000);
`,
  );
  const started = Date.now();
  await run({
    role: "scout",
    request: { repo: "o/r", pr: 1, diffLines: 1, fileLines: 4 },
    outDir,
    model: "fake/m",
    thinking: "high",
    timeoutMs: 500,
    killGraceMs: 150,
    cli,
  });
  const elapsed = Date.now() - started;
  const got = JSON.parse(readFileSync(path.join(outDir, "run.json"), "utf8"));
  assert.equal(existsSync(sigtermFile), true, "expected child to have installed and received SIGTERM before SIGKILL");
  assert.equal(got.submitted, false);
  assert.match(got.error, /timed out/);
  assert.ok(elapsed < 2_500, `expected SIGKILL to end process promptly, took ${elapsed}ms`);
});
