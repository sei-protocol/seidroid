import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runCli } from "../src/cli.ts";
import { collectDiff, exitCodeFor, formatLocalResult, localReview, type LocalReviewResult } from "../src/local.ts";
import { modelEnv, unavailable } from "../src/run.ts";
import { DEEP_REVIEW, DEEP_SCOUTS, DEFAULT_REVIEW, DEFAULT_SCOUTS } from "../src/scout.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function makeRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "seidroid-local-repo-"));
  git(dir, "init", "-b", "main");
  writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n");
  writeFileSync(path.join(dir, "REVIEW.md"), "# Standards\n\n## Accepted\n\n- legacy foo timeout\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

function makeFakeCli(dir: string, submission: object, logFile: string, scoutFindings: object[] = []): string {
  const cli = path.join(dir, "fake-pi.mjs");
  writeFileSync(
    cli,
    `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
const out = process.env.SEIDROID_OUT;
const role = process.env.SEIDROID_SUBMIT;
const args = process.argv.slice(2);
const model = args[args.indexOf("--model") + 1];
const thinking = args[args.indexOf("--thinking") + 1];
const tools = args[args.indexOf("--tools") + 1];
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ role, model, thinking, tools, hasHome: Boolean(process.env.SEIDROID_HOME), hasGhToken: Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN) }) + "\\n");
if (role === "scout") {
  writeFileSync(out, JSON.stringify({ read: 3, findings: ${JSON.stringify(scoutFindings)} }));
} else {
  writeFileSync(out, JSON.stringify(${JSON.stringify(submission)}));
}
process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 100, output: 20, cost: { total: 0.0125 } } } }) + "\\n");
`,
  );
  chmodSync(cli, 0o755);
  return cli;
}

test("hard isolation: local review import graph never reaches GitHub, publish, service, sessions, compare, or metrics", () => {
  const forbidden = new Set([
    "src/github.ts",
    "src/publish.ts",
    "src/server.ts",
    "src/app.ts",
    "src/session.ts",
    "src/compare.ts",
    "src/metrics.ts",
    "src/oidc.ts",
    "src/job.ts",
  ]);
  const visited = new Set<string>();
  const queue = [path.join(REPO_ROOT, "bin/seidroid"), path.join(REPO_ROOT, "src/cli.ts"), path.join(REPO_ROOT, "src/local.ts")];
  const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/g;
  while (queue.length > 0) {
    const file = queue.pop()!;
    const rel = path.relative(REPO_ROOT, file).replaceAll(path.sep, "/");
    if (visited.has(rel)) continue;
    visited.add(rel);
    assert.ok(!forbidden.has(rel), `local review transitively imported forbidden module ${rel}`);
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(importRe)) {
      const target = path.resolve(path.dirname(file), m[1]!);
      if (existsSync(target)) queue.push(target);
    }
  }
  const localSrc = readFileSync(path.join(REPO_ROOT, "src/local.ts"), "utf8");
  for (const route of ["/allow", "/publish", "/reply", "/react", "/history", "/session"]) {
    assert.ok(!localSrc.includes(route), `src/local.ts must not reference service route ${route}`);
  }
});

test("collectDiff handles dirty working tree + untracked, --staged, and clean branch vs merge-base", () => {
  const repo = makeRepo();
  try {
    // Clean on main -> empty branch diff against main
    const cleanMain = collectDiff(repo, { base: "main" });
    assert.equal(cleanMain.mode, "branch");
    assert.equal(cleanMain.diff, "");

    // Branch commit -> clean branch diff against main
    git(repo, "checkout", "-b", "feat");
    writeFileSync(path.join(repo, "app.ts"), "export const x = 2;\n");
    git(repo, "add", "app.ts");
    git(repo, "commit", "-m", "bump x to 2");
    const branch = collectDiff(repo, { base: "main" });
    assert.equal(branch.mode, "branch");
    assert.equal(branch.baseRef, "main");
    assert.match(branch.diff, /\+export const x = 2;/);
    assert.match(branch.intent, /bump x to 2/);

    // Dirty working tree: unstaged edit + untracked file
    writeFileSync(path.join(repo, "app.ts"), "export const x = 3;\n");
    writeFileSync(path.join(repo, "extra.ts"), "export const y = 42;\n");
    const dirty = collectDiff(repo);
    assert.equal(dirty.mode, "working-tree");
    assert.match(dirty.diff, /\+export const x = 3;/);
    assert.match(dirty.diff, /diff --git a\/extra\.ts b\/extra\.ts/);
    assert.match(dirty.diff, /\+export const y = 42;/);
    assert.deepEqual(dirty.untrackedFiles, ["extra.ts"]);

    // --staged: only staged changes
    writeFileSync(path.join(repo, "staged.ts"), "export const s = 1;\n");
    git(repo, "add", "staged.ts");
    const staged = collectDiff(repo, { staged: true });
    assert.equal(staged.mode, "staged");
    assert.match(staged.diff, /\+export const s = 1;/);
    assert.doesNotMatch(staged.diff, /export const x = 3/);
    assert.doesNotMatch(staged.diff, /export const y = 42/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("localReview runs end-to-end with zero network calls, applies REVIEW.md accepted conditions, and enforces read-only fallback", async () => {
  const repo = makeRepo();
  const scratch = mkdtempSync(path.join(tmpdir(), "seidroid-fake-"));
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("localReview must not make network calls");
  }) as typeof fetch;

  try {
    writeFileSync(path.join(repo, "app.ts"), "export const x = 99;\n");
    const stdLog = path.join(scratch, "std.jsonl");
    const cli = makeFakeCli(scratch, {
      read: 2,
      decision: "approve",
      summary: "Updates x to 99 with no blocking issues.",
      inline_comments: [{ path: "app.ts", line: 1, severity: "suggestion", body: "Consider naming this constant." }],
      pre_existing_issues: [{ severity: "blocker", body: "legacy foo timeout" }],
    }, stdLog);

    // Standard tier with only ANTHROPIC_API_KEY (scout skipped gracefully) and sandbox: false
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    delete process.env.OPENAI_API_KEY;
    process.env.GITHUB_TOKEN = "ghp_should_not_leak";

    const logs: string[] = [];
    const res = await localReview({
      cwd: repo,
      cli,
      sandbox: false,
      ask: "focus on constants",
      log: (line) => logs.push(line),
    });

    assert.equal(res.mode, "working-tree");
    assert.equal(res.tier, "standard");
    assert.equal(res.sandbox, "read-only");
    assert.equal(res.decision, "approve");
    assert.equal(res.conclusion, "success");
    assert.equal(exitCodeFor(res), 0);
    assert.equal(res.findings.length, 1);
    assert.equal(res.preExisting.length, 1);
    assert.equal(res.preExisting[0]!.accepted, "legacy foo timeout");
    assert.equal(res.cost, 0.0125);
    assert.ok(logs.some((l) => l.includes("read-only mode without shell")));
    assert.ok(logs.some((l) => l.includes(`skipping scout ${DEFAULT_SCOUTS[0]!.model}`)));

    const stdRuns = readFileSync(stdLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(stdRuns.length, 1);
    assert.equal(stdRuns[0].model, DEFAULT_REVIEW.model);
    assert.equal(stdRuns[0].thinking, DEFAULT_REVIEW.thinking);
    assert.equal(stdRuns[0].hasHome, false);
    assert.equal(stdRuns[0].hasGhToken, false);
    assert.ok(!stdRuns[0].tools.includes("bash"));

    // Deep tier with both keys set runs DEEP_SCOUTS + DEEP_REVIEW
    process.env.OPENAI_API_KEY = "sk-openai-test";
    const deepLog = path.join(scratch, "deep.jsonl");
    const blockerCli = makeFakeCli(scratch, {
      read: 2,
      decision: "request_changes",
      summary: "Found a blocker in app.ts.",
      inline_comments: [{ path: "app.ts", line: 1, severity: "blocker", body: "Magic number 99 breaks protocol." }],
    }, deepLog);
    const deepLogs: string[] = [];
    const deepRes = await localReview({
      cwd: repo,
      cli: blockerCli,
      deep: true,
      sandbox: true,
      log: (line) => deepLogs.push(line),
    });
    assert.equal(deepRes.tier, "deep");
    assert.equal(deepRes.sandbox, "bwrap");
    assert.equal(deepRes.decision, "request_changes");
    assert.equal(deepRes.conclusion, "failure");
    assert.equal(exitCodeFor(deepRes), 2);
    assert.equal(deepRes.cost, 0.025); // scout + review
    assert.ok(!deepLogs.some((l) => l.includes("skipping scout")));

    const deepRuns = readFileSync(deepLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(deepRuns.length, 2);
    const scoutRun = deepRuns.find((r) => r.role === "scout");
    const reviewRun = deepRuns.find((r) => r.role === "review");
    assert.equal(scoutRun.model, DEEP_SCOUTS[0]!.model);
    assert.equal(scoutRun.thinking, DEEP_SCOUTS[0]!.thinking);
    assert.equal(scoutRun.hasGhToken, false);
    assert.equal(reviewRun.model, DEEP_REVIEW.model);
    assert.equal(reviewRun.thinking, DEEP_REVIEW.thinking);
    assert.equal(reviewRun.hasHome, true);
    assert.equal(reviewRun.hasGhToken, false);
    assert.ok(reviewRun.tools.includes("bash"));

    // Missing review model credential fails fast
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_OAUTH_TOKEN;
    await assert.rejects(() => localReview({ cwd: repo, cli, sandbox: false, log: () => {} }), /ANTHROPIC_API_KEY is not set/);
  } finally {
    globalThis.fetch = savedFetch;
    process.env = savedEnv;
    rmSync(repo, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("run.ts local mode supports provider keys, ambient AWS Bedrock, and ambient GCP Vertex without Actions OIDC", () => {
  const home = mkdtempSync(path.join(tmpdir(), "seidroid-home-"));
  const savedEnv = { ...process.env };
  try {
    assert.match(unavailable(DEFAULT_REVIEW.model, true, {}, home) ?? "", /ANTHROPIC_API_KEY/);
    assert.equal(unavailable(DEFAULT_REVIEW.model, true, { ANTHROPIC_API_KEY: "k" }, home), undefined);
    assert.match(unavailable(DEEP_SCOUTS[0]!.model, true, {}, home) ?? "", /OPENAI_API_KEY/);
    assert.equal(unavailable(DEEP_SCOUTS[0]!.model, true, { OPENAI_API_KEY: "k" }, home), undefined);
    assert.equal(DEEP_REVIEW.model, DEFAULT_REVIEW.model);

    // Vertex ADC
    assert.match(unavailable("google-vertex/gemini-4-neon", true, {}, home) ?? "", /GCP Vertex/);
    const adcDir = path.join(home, ".config", "gcloud");
    mkdirSync(adcDir, { recursive: true });
    writeFileSync(path.join(adcDir, "application_default_credentials.json"), "{}");
    assert.equal(unavailable("google-vertex/gemini-4-neon", true, { GOOGLE_CLOUD_PROJECT: "p", GOOGLE_CLOUD_LOCATION: "us-central1" }, home), undefined);

    // Bedrock ambient SSO / profile
    assert.match(unavailable("amazon-bedrock/amazon.ergo-1.0", true, {}, home) ?? "", /AWS credentials/);
    assert.equal(unavailable("amazon-bedrock/amazon.ergo-1.0", true, { AWS_PROFILE: "dev" }, home), undefined);

    process.env.AWS_PROFILE = "dev-sso";
    process.env.GITHUB_TOKEN = "ghp_secret";
    process.env.GH_TOKEN = "gho_secret";
    delete process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const env = modelEnv({ role: "scout", model: "amazon-bedrock/amazon.ergo-1.0", thinking: "high", submission: "/tmp/out", local: true });
    assert.equal(env.AWS_PROFILE, "dev-sso");
    assert.equal(env.AWS_REGION, "us-east-1");
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.GH_TOKEN, undefined);
  } finally {
    process.env = savedEnv;
    rmSync(home, { recursive: true, force: true });
  }
});

test("CLI formats human and --json output and returns exit codes 0, 2, and 1", async () => {
  const sample = (overrides: Partial<LocalReviewResult> = {}): LocalReviewResult => ({
    mode: "working-tree",
    base: "HEAD",
    tier: "standard",
    sandbox: "read-only",
    empty: false,
    decision: "approve",
    conclusion: "success",
    summary: "Looks good.",
    findings: [{ file: "src/a.ts", line: 12, side: "RIGHT", severity: "suggestion", detail: "Simplify loop.", supersedes: [] }],
    blockers: [],
    nonBlockers: [],
    preExisting: [],
    durationMs: 1250,
    cost: 0.045,
    ...overrides,
  });

  // Clean human output -> exit 0
  let out = "";
  let err = "";
  const code0 = await runCli(
    ["review", "--local"],
    { stdout: (t) => (out += t), stderr: (t) => (err += t) },
    { localReview: async () => sample() },
  );
  assert.equal(code0, 0);
  assert.match(out, /Verdict: APPROVE/);
  assert.match(out, /src\/a\.ts:12 — Simplify loop\./);
  assert.match(out, /Time: 1\.3s \| Cost: \$0\.0450/);

  // Blockers with --json -> exit 2, valid JSON on stdout, progress on stderr
  out = "";
  err = "";
  const code2 = await runCli(
    ["review", "--local", "--json", "--deep", "--ask", "check auth"],
    { stdout: (t) => (out += t), stderr: (t) => (err += t) },
    {
      localReview: async (opts) => {
        assert.equal(opts.deep, true);
        assert.equal(opts.ask, "check auth");
        opts.log?.("progress line");
        return sample({
          tier: "deep",
          decision: "request_changes",
          conclusion: "failure",
          findings: [{ file: "src/auth.ts", line: 4, side: "RIGHT", severity: "blocker", detail: "Missing check.", supersedes: [] }],
        });
      },
    },
  );
  assert.equal(code2, 2);
  assert.equal(err, "progress line\n");
  const parsed = JSON.parse(out) as LocalReviewResult;
  assert.equal(parsed.decision, "request_changes");
  assert.equal(parsed.findings[0]!.file, "src/auth.ts");

  // Error -> exit 1
  out = "";
  err = "";
  assert.equal(await runCli(["review"], { stdout: (t) => (out += t), stderr: (t) => (err += t) }), 1);
  assert.match(err, /--local/);

  out = "";
  err = "";
  assert.equal(await runCli(["review", "--local", "--staged", "--base", "main"], { stdout: (t) => (out += t), stderr: (t) => (err += t) }), 1);
  assert.match(err, /cannot be combined/);

  // formatLocalResult renders blockers and pre-existing cleanly
  const text = formatLocalResult(
    sample({
      decision: "request_changes",
      conclusion: "failure",
      blockers: ["Top-level blocker"],
      preExisting: [{ severity: "blocker", body: "Old bug", accepted: "" }],
    }),
  );
  assert.match(text, /Blockers:\n  - Top-level blocker/);
  assert.match(text, /Pre-existing:\n  - \[blocker\] Old bug/);
});
