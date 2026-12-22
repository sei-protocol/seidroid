import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { bedrockEnv, bedrockFederation, emptyStats, githubIdToken, identityTokens, retryAfterMs, modelEnv, openAIAccessToken, piArgs, run, sha256, tally, transcriber, transcriptLine, unavailable, vertexFederation, writeVertexCredentials } from "../src/run.ts";
import { scoutPrompt } from "../src/scout.ts";

test("tally sums usage over finished assistant messages", () => {
  const s = emptyStats();
  const usage = { input: 10, output: 2, cacheRead: 5, cacheWrite: 1, cost: { total: 0.5 } };
  tally(s, JSON.stringify({ type: "turn_start", turnIndex: 0 }), 1000);
  tally(s, JSON.stringify({ type: "message_start", message: { role: "assistant" } }), 1010);
  tally(s, JSON.stringify({ type: "message_update", message: { role: "assistant", usage } }), 1050);
  tally(s, JSON.stringify({ type: "message_end", message: { role: "user" } }), 1060);
  tally(s, JSON.stringify({ type: "message_end", message: { role: "assistant", usage, stopReason: "toolUse" } }), 1510);
  tally(s, JSON.stringify({ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "go test ./..." } }), 1520);
  tally(s, JSON.stringify({ type: "tool_execution_start", toolCallId: "b", toolName: "read", args: { path: "pr.diff" } }), 1525);
  tally(s, JSON.stringify({ type: "tool_execution_end", toolCallId: "b", toolName: "read", isError: false, durationMs: 5 }), 1530);
  tally(s, JSON.stringify({ type: "tool_execution_end", toolCallId: "a", toolName: "bash", isError: true, durationMs: 40 }), 1560);
  tally(s, JSON.stringify({ type: "turn_start", turnIndex: 1 }), 1600);
  tally(s, JSON.stringify({ type: "message_end", message: { role: "assistant", usage, stopReason: "error", errorMessage: "529" } }), 1800);
  tally(s, JSON.stringify({ type: "tool_execution_start", toolCallId: "d", toolName: "bash", args: {} }), 1810);
  tally(s, JSON.stringify({ type: "tool_execution_end", toolCallId: "d", toolName: "bash", isError: true }), 1815);
  tally(s, JSON.stringify({ type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: { command: "ls" } }), 1820);
  tally(s, "not json", 1830);
  assert.deepEqual(s, {
    turns: 2, input: 20, output: 4, cacheRead: 10, cacheWrite: 2, cost: 1, error: "529",
    modelMs: 710,
    toolMs: 45,
    commands: [{ id: "a", command: "go test ./...", failed: true, durationMs: 40 }, { id: "c", command: "ls" }],
    turnTimings: [
      { turn: 1, modelMs: 510, toolMs: 40, toolCalls: 2, tools: ["bash", "read"], input: 10, output: 2, cacheRead: 5, cacheWrite: 1 },
      { turn: 2, modelMs: 200, toolMs: 5, toolCalls: 2, tools: ["bash", "bash"], input: 10, output: 2, cacheRead: 5, cacheWrite: 1 },
    ],
  });
});

test("tally keeps no error for a request pi retried, only for one it gave up on or cancelled", () => {
  const s = emptyStats();
  const failed = (errorMessage: string) => JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage } });
  tally(s, failed("429 RESOURCE_EXHAUSTED"));
  tally(s, JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "429 RESOURCE_EXHAUSTED" }));
  assert.equal(s.error, "");
  tally(s, JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "toolUse" } }));
  tally(s, JSON.stringify({ type: "auto_retry_end", success: true, attempt: 1 }));
  assert.equal(s.error, "");
  tally(s, failed("503"));
  tally(s, JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs: 2000, errorMessage: "503" }));
  tally(s, failed("503 again"));
  tally(s, JSON.stringify({ type: "auto_retry_end", success: false, attempt: 1, finalError: "503 again" }));
  assert.equal(s.error, "503 again");
  s.error = "timed out after 60s";
  tally(s, JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "503" }));
  assert.equal(s.error, "timed out after 60s");
  s.error = "";
  tally(s, failed(""));
  tally(s, JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "Unknown error" }));
  assert.equal(s.error, "");
  tally(s, failed("429"));
  tally(s, JSON.stringify({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "429" }));
  tally(s, JSON.stringify({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" }));
  assert.equal(s.error, "Retry cancelled");
});

test("piArgs loads nothing from the checkout and offers only read tools", () => {
  const a = piArgs("review", "anthropic/claude-opus", "high", "/s");
  for (const flag of ["--no-context-files", "--no-approve", "--no-extensions", "--no-skills", "--no-mcp"]) assert.ok(a.includes(flag), flag);
  assert.deepEqual(a.flatMap((f, i) => (a[i - 1] === "--extension" ? [path.relative(path.join(import.meta.dirname, ".."), f)] : [])), [path.join("src", "extension.ts"), "plugin"]);
  assert.equal(a[a.indexOf("--tools") + 1], "read,grep,find,ls,submit_review");
  assert.deepEqual(a.slice(-4), ["--session-dir", "/s", "--session-id", "seidroid"]);
  assert.equal(piArgs("scout", "openai/gpt", "high").at(-1), "--no-session");
  const r = piArgs("reply", "anthropic/claude-opus", "high");
  assert.equal(r[r.indexOf("--tools") + 1], "read,grep,find,ls,submit_reply");
  const shell = piArgs("review", "anthropic/claude-opus", "high", undefined, true);
  assert.equal(shell[shell.indexOf("--tools") + 1], "read,grep,find,ls,bash,submit_review");
});

test("run records a failed credential request in run.json without starting pi", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "run-"));
  const saved = { ...process.env };
  Object.assign(process.env, {
    ANTHROPIC_FEDERATION_RULE_ID: "rule",
    ANTHROPIC_IDENTITY_TOKEN_FILE: path.join(dir, "token"),
    ACTIONS_ID_TOKEN_REQUEST_URL: "http://127.0.0.1:1/token?x=1",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "bearer-held-by-the-runner",
  });
  const request = { repo: "o/r", pr: 1, diffLines: 1, fileLines: 4 };
  const second = path.join(dir, "second");
  try {
    await run({ role: "scout", request, outDir: dir, model: "m", thinking: "high", timeoutMs: 1000 });
    await run({ role: "scout", request: { ...request, repo: "bearer-held-by-the-runner" }, outDir: second, model: "m", thinking: "high", timeoutMs: 1000 });
  } finally {
    process.env = saved;
  }
  const got = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"));
  assert.equal(got.submitted, false);
  assert.equal(got.exitCode, null);
  assert.match(got.error, /^no model credential/);
  assert.equal(got.promptSha256, sha256(scoutPrompt(request)));
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "record", "request.json"), "utf8")), request);
  assert.deepEqual(JSON.parse(readFileSync(path.join(second, "record", "request.json"), "utf8")), { withheld: "a credential this process holds" });
});

test("transcriptLine keeps whole records, drops repeats and withholds credentials", () => {
  const end = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
  assert.equal(transcriptLine(end, []), end);
  assert.equal(transcriptLine("not json", []), "not json");
  for (const type of ["message_start", "message_update", "tool_execution_update", "turn_end", "agent_end"]) assert.equal(transcriptLine(JSON.stringify({ type }), []), undefined, type);
  assert.equal(transcriptLine("", []), undefined);
  const leak = JSON.stringify({ type: "tool_execution_end", result: { content: [{ type: "text", text: "token-held-here" }] } });
  assert.equal(transcriptLine(leak, ["token-held-here"]), JSON.stringify({ type: "tool_execution_end", withheld: "a credential this process holds" }));
  assert.equal(transcriptLine("ghp_abcdefghijklmnopqrstuvwxyz0123", []), JSON.stringify({ withheld: "github token" }));
});

test("openAIAccessToken exchanges the job's OIDC token for an OpenAI access token", async () => {
  const seen: { url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      seen.push({ url: req.url!, body });
      if (req.url!.startsWith("/oidc")) return res.end(JSON.stringify({ value: `jwt-for-${new URL(req.url!, "http://x").searchParams.get("audience")}` }));
      const ok = JSON.parse(body).service_account_id === "svc";
      res.writeHead(ok ? 200 : 401).end(ok ? JSON.stringify({ access_token: "short-lived" }) : '{"error":"invalid_grant"}');
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const saved = { ...process.env };
  try {
    assert.equal(await openAIAccessToken(`${base}/token`), undefined);
    Object.assign(process.env, { ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/oidc?x=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "bearer", OPENAI_IDENTITY_PROVIDER_ID: "idp", OPENAI_SERVICE_ACCOUNT_ID: "svc" });
    assert.equal(await openAIAccessToken(`${base}/token`), "short-lived");
    assert.deepEqual(JSON.parse(seen.at(-1)!.body), {
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      subject_token: "jwt-for-https://api.openai.com/v1",
      identity_provider_id: "idp",
      service_account_id: "svc",
    });
    process.env.OPENAI_SERVICE_ACCOUNT_ID = "other";
    await assert.rejects(openAIAccessToken(`${base}/token`), /OpenAI token exchange failed with 401: \{"error":"invalid_grant"\}/);
  } finally {
    process.env = saved;
    server.close();
  }
});

test("transcriber writes kept records to its file, and nothing without one", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "transcript-"));
  const file = path.join(dir, "transcript.jsonl");
  const kept = transcriber(file, []);
  for (const r of ['{"type":"message_end"}', '{"type":"message_update"}', "", '{"type":"tool_execution_end"}']) kept.write(r);
  kept.close();
  assert.equal(readFileSync(file, "utf8"), '{"type":"message_end"}\n{"type":"tool_execution_end"}\n');

  const none = transcriber(undefined, []);
  none.write('{"type":"message_end"}');
  none.close();
  assert.deepEqual(readdirSync(dir), ["transcript.jsonl"]);
});

const VERTEX_ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "http://127.0.0.1:1/token?x=1",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "bearer",
  GCP_WORKLOAD_IDENTITY_PROVIDER: "projects/123/locations/global/workloadIdentityPools/github/providers/seidroid",
  GCP_SERVICE_ACCOUNT: "seidroid-scout@sei-ai.iam.gserviceaccount.com",
  GCP_IDENTITY_TOKEN_FILE: "/t/gcp-identity-token",
  GOOGLE_APPLICATION_CREDENTIALS: "/t/gcp-credentials.json",
  GOOGLE_CLOUD_PROJECT: "sei-ai",
  GOOGLE_CLOUD_LOCATION: "global",
};

const BEDROCK_ENV = {
  ACTIONS_ID_TOKEN_REQUEST_URL: VERTEX_ENV.ACTIONS_ID_TOKEN_REQUEST_URL,
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: VERTEX_ENV.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
  AWS_BEDROCK_ROLE_ARN: "arn:aws:iam::123456789012:role/seidroid-bedrock",
  AWS_IDENTITY_TOKEN_FILE: "/t/aws-identity-token",
};

const withEnv = async <T>(env: Record<string, string>, f: () => T | Promise<T>): Promise<T> => {
  const saved = { ...process.env };
  const aws = Object.keys(process.env).filter((k) => k.startsWith("AWS_"));
  for (const k of [...Object.keys(VERTEX_ENV), ...aws, "ANTHROPIC_FEDERATION_RULE_ID", "ANTHROPIC_IDENTITY_TOKEN_FILE", "GITHUB_RUN_ID"]) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return await f();
  } finally {
    process.env = saved;
  }
};

test("a google-vertex model is available only with every part of the GCP federation", async () => {
  await withEnv(VERTEX_ENV, () => {
    assert.equal(unavailable("google-vertex/gemini-4-neon"), undefined);
    assert.equal(vertexFederation()?.provider, VERTEX_ENV.GCP_WORKLOAD_IDENTITY_PROVIDER);
  });
  for (const k of Object.keys(VERTEX_ENV)) {
    await withEnv({ ...VERTEX_ENV, [k]: "" }, () => {
      assert.match(unavailable("google-vertex/gemini-4-neon") ?? "", /GCP workload identity federation .* not configured/, k);
      assert.equal(unavailable("openai/gpt-6.1-sol"), undefined, k);
    });
  }
});

test("writeVertexCredentials points Google's token exchange at the kept identity token", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gcp-"));
  const f = { ...(await withEnv(VERTEX_ENV, vertexFederation))!, credentials: path.join(dir, "gcp-credentials.json") };
  writeVertexCredentials(f);
  assert.deepEqual(JSON.parse(readFileSync(f.credentials, "utf8")), {
    type: "external_account",
    audience: "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/github/providers/seidroid",
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    service_account_impersonation_url: "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/seidroid-scout@sei-ai.iam.gserviceaccount.com:generateAccessToken",
    credential_source: { file: "/t/gcp-identity-token", format: { type: "text" } },
  });
  assert.equal(statSync(f.credentials).mode & 0o777, 0o600);
  assert.throws(() => writeVertexCredentials({ ...f, provider: "projects/123/../x" }), /GCP_WORKLOAD_IDENTITY_PROVIDER/);
  assert.throws(() => writeVertexCredentials({ ...f, serviceAccount: "a@b.com/x" }), /GCP_SERVICE_ACCOUNT/);
});

test("identityTokens keeps the GCP token fresh only for a google-vertex model, addressed to its provider", async () => {
  const env = { ...VERTEX_ENV, ANTHROPIC_FEDERATION_RULE_ID: "rule", ANTHROPIC_IDENTITY_TOKEN_FILE: "/t/anthropic" };
  await withEnv(env, () => {
    assert.deepEqual(identityTokens("openai/gpt-6.1-sol"), [{ file: "/t/anthropic", audience: "https://api.anthropic.com" }]);
    assert.deepEqual(identityTokens("google-vertex/gemini-4-neon"), [
      { file: "/t/anthropic", audience: "https://api.anthropic.com" },
      { file: "/t/gcp-identity-token", audience: "https://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/github/providers/seidroid" },
    ]);
  });
});

test("run records a google-vertex model without its GCP federation as a credential failure", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "run-"));
  await withEnv({}, () => run({ role: "scout", request: { repo: "o/r", pr: 1, diffLines: 1, fileLines: 4 }, outDir: dir, model: "google-vertex/gemini-4-neon", thinking: "high", timeoutMs: 1000 }));
  const got = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"));
  assert.equal(got.model, "google-vertex/gemini-4-neon");
  assert.equal(got.exitCode, null);
  assert.equal(got.error, "no model credential: GCP workload identity federation for Vertex AI is not configured");
});

test("an amazon-bedrock model is available only with the role, its token file and an OIDC token to put there", async () => {
  await withEnv(BEDROCK_ENV, () => assert.equal(unavailable("amazon-bedrock/global.amazon.ergo-1.0"), undefined));
  for (const k of Object.keys(BEDROCK_ENV)) {
    await withEnv({ ...BEDROCK_ENV, [k]: "" }, () => {
      assert.match(unavailable("amazon-bedrock/global.amazon.ergo-1.0") ?? "", /AWS web identity federation .* not configured/, k);
      assert.equal(unavailable("openai/gpt-6.1-sol"), undefined, k);
    });
  }
});

const BEDROCK_RUN_ENV = {
  AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/seidroid-bedrock",
  AWS_WEB_IDENTITY_TOKEN_FILE: "/t/aws-identity-token",
  AWS_ROLE_SESSION_NAME: "seidroid-42",
  AWS_REGION: "us-east-1",
  AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
  AWS_CONFIG_FILE: "/dev/null",
  AWS_EC2_METADATA_DISABLED: "true",
};

test("bedrockEnv points the AWS SDK at the role and the kept identity token in us-east-1, past any profile or instance role", async () => {
  const f = (await withEnv(BEDROCK_ENV, bedrockFederation))!;
  assert.deepEqual(await withEnv({ GITHUB_RUN_ID: "42" }, () => bedrockEnv(f)), BEDROCK_RUN_ENV);
  assert.equal((await withEnv({}, () => bedrockEnv(f))).AWS_ROLE_SESSION_NAME, "seidroid");
  for (const role of ["arn:aws:iam::123:role/x", "arn:aws:iam::123456789012:user/x", "arn:aws:iam::123456789012:role/x y"]) {
    assert.throws(() => bedrockEnv({ ...f, role }), /AWS_BEDROCK_ROLE_ARN/, role);
  }
});

test("only an amazon-bedrock model's process sees AWS federation, and no ambient AWS credential, whichever role runs it", async () => {
  const ambient = {
    AWS_ACCESS_KEY_ID: "AKIAAMBIENT",
    AWS_SECRET_ACCESS_KEY: "ambient",
    AWS_SESSION_TOKEN: "ambient",
    AWS_PROFILE: "ambient",
    AWS_BEARER_TOKEN_BEDROCK: "ambient",
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/ambient",
    AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://ambient",
    AWS_SHARED_CREDENTIALS_FILE: "/ambient/credentials",
    AWS_CONFIG_FILE: "/ambient/config",
  };
  const aws = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith("AWS_")));
  await withEnv({ ...BEDROCK_ENV, ...ambient, GITHUB_RUN_ID: "42" }, () => {
    for (const role of ["scout", "review", "reply"] as const) {
      assert.deepEqual(aws(modelEnv({ role, model: "amazon-bedrock/global.amazon.ergo-1.0", thinking: "high", submission: "/o" })), BEDROCK_RUN_ENV, role);
      for (const model of ["openai/gpt-6.2-sol", "google-vertex/gemini-4-neon", "anthropic/claude-opus"]) {
        assert.deepEqual(aws(modelEnv({ role, model, thinking: "high", submission: "/o" })), ambient, `${role} ${model}`);
      }
    }
  });
});

test("identityTokens keeps the AWS token fresh only for an amazon-bedrock model, addressed to STS", async () => {
  await withEnv({ ...VERTEX_ENV, ...BEDROCK_ENV }, () => {
    assert.deepEqual(identityTokens("amazon-bedrock/global.amazon.ergo-1.0"), [{ file: "/t/aws-identity-token", audience: "sts.amazonaws.com" }]);
    assert.deepEqual(identityTokens("openai/gpt-6.1-sol"), []);
    assert.equal(identityTokens("google-vertex/gemini-4-neon").length, 1);
  });
});

test("run records an amazon-bedrock model without its AWS federation as a credential failure", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "run-"));
  await withEnv({}, () => run({ role: "scout", request: { repo: "o/r", pr: 1, diffLines: 1, fileLines: 4 }, outDir: dir, model: "amazon-bedrock/global.amazon.ergo-1.0", thinking: "high", timeoutMs: 1000 }));
  assert.equal(JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8")).error, "no model credential: AWS web identity federation for Bedrock is not configured");
});

test("githubIdToken retries transient 5xx, 429, and connection errors, but never 4xx", async () => {
  let mode: "recover" | "drop" | "forbidden" | "down" = "recover";
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    if (mode === "recover") {
      if (hits === 1) return res.writeHead(503).end("unavailable");
      if (hits === 2) return res.writeHead(429).end("rate limited");
      return res.writeHead(200).end(JSON.stringify({ value: "oidc-ok" }));
    }
    if (mode === "drop") {
      if (hits === 1) return req.socket.destroy();
      return res.writeHead(200).end(JSON.stringify({ value: "oidc-after-drop" }));
    }
    if (mode === "forbidden") return res.writeHead(403).end("forbidden");
    return res.writeHead(503).end("still down");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await withEnv({ ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/oidc?x=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "bearer" }, async () => {
      hits = 0;
      mode = "recover";
      assert.equal(await githubIdToken("aud", { attempts: 4, baseDelayMs: 5 }), "oidc-ok");
      assert.equal(hits, 3);

      hits = 0;
      mode = "drop";
      assert.equal(await githubIdToken("aud", { attempts: 3, baseDelayMs: 5 }), "oidc-after-drop");
      assert.equal(hits, 2);

      hits = 0;
      mode = "forbidden";
      await assert.rejects(githubIdToken("aud", { attempts: 4, baseDelayMs: 5 }), /failed with 403/);
      assert.equal(hits, 1);

      hits = 0;
      mode = "down";
      await assert.rejects(githubIdToken("aud", { attempts: 3, baseDelayMs: 5 }), /failed with 503/);
      assert.equal(hits, 3);
    });
  } finally {
    server.close();
  }
});

test("run redacts credentials from run.json just like the other run records", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "run-redact-"));
  const fakeCli = path.join(dir, "fake-pi.mjs");
  writeFileSync(
    fakeCli,
    `const lines = JSON.parse(process.env.FAKE_EVENTS);
for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
`,
  );
  const request = { repo: "o/r", pr: 1, diffLines: 1, fileLines: 4 };
  const token = "ghp_abcdefghijklmnopqrstuvwxyz0123";
  const outCmd = path.join(dir, "out-cmd");
  await withEnv({ FAKE_EVENTS: JSON.stringify([
    { type: "tool_execution_start", toolCallId: "1", toolName: "bash", args: { command: `echo ${token}` } },
    { type: "tool_execution_end", toolCallId: "1", toolName: "bash", isError: false, durationMs: 5 },
    { type: "message_end", message: { role: "assistant", usage: { input: 5, output: 2 }, stopReason: "endTurn" } },
  ]) }, () => run({ role: "scout", request, outDir: outCmd, model: "m", thinking: "high", timeoutMs: 5000, cli: fakeCli }));
  const cmdRaw = readFileSync(path.join(outCmd, "run.json"), "utf8");
  assert.ok(!cmdRaw.includes(token));
  const cmdJson = JSON.parse(cmdRaw);
  assert.equal(cmdJson.withheld, "github token");
  assert.equal(cmdJson.turns, 1);
  assert.deepEqual(cmdJson.commands, [{ durationMs: 5 }]);

  const outBoth = path.join(dir, "out-both");
  await withEnv({ FAKE_EVENTS: JSON.stringify([
    { type: "tool_execution_start", toolCallId: "1", toolName: "bash", args: { command: `echo ${token}` } },
    { type: "tool_execution_end", toolCallId: "1", toolName: "bash", isError: true, durationMs: 5 },
    { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "model overloaded" } },
  ]) }, () => run({ role: "scout", request, outDir: outBoth, model: "m", thinking: "high", timeoutMs: 5000, cli: fakeCli }));
  const bothJson = JSON.parse(readFileSync(path.join(outBoth, "run.json"), "utf8"));
  assert.equal(bothJson.withheld, "github token");
  assert.equal(bothJson.error, "model overloaded");
  assert.deepEqual(bothJson.commands, [{ failed: true, durationMs: 5 }]);

  const outErr = path.join(dir, "out-err");
  await withEnv({
    OPENAI_API_KEY: "held-openai-key-value",
    FAKE_EVENTS: JSON.stringify([
      { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "bad key held-openai-key-value" } },
    ]),
  }, () => run({ role: "scout", request, outDir: outErr, model: "m", thinking: "high", timeoutMs: 5000, cli: fakeCli }));
  const errRaw = readFileSync(path.join(outErr, "run.json"), "utf8");
  assert.ok(!errRaw.includes("held-openai-key-value"));
  const errJson = JSON.parse(errRaw);
  assert.equal(errJson.withheld, "a credential this process holds");
  assert.equal(errJson.error, "its error carried a credential, so it was withheld");
});

test("retryAfterMs honours a 429's Retry-After in seconds or as a date, up to a cap", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  const r = (status: number, after?: string) => new Response(null, { status, headers: after ? { "retry-after": after } : {} });
  assert.equal(retryAfterMs(r(429, "3"), now), 3000);
  assert.equal(retryAfterMs(r(429, "Thu, 01 Jan 2026 00:00:05 GMT"), now), 5000);
  assert.equal(retryAfterMs(r(429, "3600"), now), 30_000);
  assert.equal(retryAfterMs(r(429, "Wed, 31 Dec 2025 23:59:00 GMT"), now), 0);
  assert.equal(retryAfterMs(r(429, "soon"), now), 0);
  assert.equal(retryAfterMs(r(429), now), 0);
  assert.equal(retryAfterMs(r(503, "3"), now), 0);
  assert.equal(retryAfterMs(undefined, now), 0);
});
