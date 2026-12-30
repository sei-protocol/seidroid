import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GitHub, Response } from "../src/github.ts";
import type { Claims } from "../src/oidc.ts";
import type { Outcome, Target } from "../src/publish.ts";
import { GetObjectCommand, ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { handler, parseDeepDailyCap, s3Sessions, sessionStore, type Config, type Sessions } from "../src/server.ts";
import { MAX_SESSION, pack } from "../src/session.ts";

const cfg: Config = { owners: ["sei-protocol"], workflow: "sei-protocol/seidroid/.github/workflows/review.yml", trunk: "main", team: "sei-protocol/eng", bots: ["dependabot[bot]"], checkName: "Seidroid Review" };
const HEAD = "b".repeat(40);
const MERGE = "f".repeat(40);
const claims = (over: Partial<Claims> = {}): Claims => ({
  repository: "sei-protocol/sei-chain", repository_owner: "sei-protocol", job_workflow_ref: `${cfg.workflow}@${"a".repeat(40)}`, job_workflow_sha: "a".repeat(40),
  workflow_ref: "sei-protocol/sei-chain/.github/workflows/seidroid.yml@refs/pull/7/merge", sha: MERGE,
  actor: "alice", event_name: "pull_request", ref: "refs/pull/7/merge", run_id: "9", run_attempt: "2", jti: Math.random().toString(), exp: Date.now() / 1000 + 300, ...over,
});

async function serve(routes: Record<string, (body?: any) => Response>, config: Config = cfg, sessions?: Sessions, now?: () => number) {
  const published: { target: Target; outcome: Outcome }[] = [];
  const tokens = new Map<string, Claims>();
  const gh: GitHub = {
    rest: async (method, path, body): Promise<any> => (routes[`${method} ${path}`] ?? (() => ({ status: 404, data: {} })))(body),
    graphql: async (): Promise<any> => ({}),
  };
  let tick = async () => {};
  const h = handler(config, {
    verify: async (t) => tokens.get(t) ?? Promise.reject(new Error("bad signature")),
    github: async () => gh,
    bot: async () => "seidroid[bot]",
    publish: async (_gh, target, outcome) => (published.push({ target, outcome }), { conclusion: "success", title: "2 findings", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "" }),
    schedule: (t) => void (tick = t),
    sessions,
    now,
  });
  const server = createServer((req, res) => void h(req, res)).listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (path: string, body: unknown, c: Claims | null = claims()) => {
    const token = c ? `t${tokens.size}` : "forged";
    if (c) tokens.set(token, c);
    const res = await fetch(url + path, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const metrics = async () => (await fetch(`${url}/metrics`)).text();
  const session = async (method: string, query: string, c: Claims | null = claims(), body?: Uint8Array) => {
    const token = c ? `t${tokens.size}` : "forged";
    if (c) tokens.set(token, c);
    const res = await fetch(`${url}/session?${query}`, { method, headers: { Authorization: `Bearer ${token}` }, body: body && new Uint8Array(body) });
    const raw = Buffer.from(await res.arrayBuffer());
    return { status: res.status, raw, error: res.headers.get("content-type") === "application/json" ? JSON.parse(raw.toString()).error : undefined };
  };
  return { call, session, published, close: () => server.close(), url, tokens, metrics, tick: () => tick() };
}

const ok = (data: object) => () => ({ status: 200, data });
const repo = "/repos/sei-protocol/sei-chain";
const ACTIVITY = `GET ${repo}/activity?ref=refs%2Fheads%2Ffix&per_page=100`;
const base: Record<string, (body?: any) => Response> = {
  [ACTIVITY]: ok([]),
  [`GET /repos/sei-protocol/seidroid/compare/${"a".repeat(40)}...main`]: ok({ status: "ahead" }),
  [`GET ${repo}/pulls/7`]: ok({ state: "open", head: { sha: HEAD, ref: "fix", repo: { id: 1 } }, base: { sha: "c".repeat(40), repo: { id: 1 } }, user: { login: "bob" } }),
  [`GET ${repo}/contents/REVIEW.md?ref=${"c".repeat(40)}`]: ok({ content: Buffer.from("## Accepted\n- the legacy store keeps its lock\n").toString("base64") }),
  "GET /orgs/sei-protocol/teams/eng/memberships/alice": ok({ state: "active" }),
  "GET /orgs/sei-protocol/teams/eng/memberships/bob": ok({ state: "active" }),
  [`GET ${repo}/commits/${MERGE}`]: ok({ parents: [{ sha: "c".repeat(40) }, { sha: HEAD }] }),
  [`GET ${repo}/contents/.github/workflows/seidroid.yml?ref=${MERGE}`]: ok({ sha: "1".repeat(40) }),
  [`GET ${repo}/contents/.github/workflows/seidroid.yml?ref=${"c".repeat(40)}`]: ok({ sha: "1".repeat(40) }),
  [`GET ${repo}/pulls/7/reviews?per_page=100&page=1`]: ok([]),
};
const submission = { read: 1, decision: "approve", summary: "Fine." };

test("publish rebuilds the verdict from the base commit and publishes as the run that asked", async () => {
  const s = await serve(base);
  try {
    const r = await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission, settledBy: "both\ncross-checks" } });
    assert.equal(r.status, 200);
    const [{ target, outcome }] = s.published as [{ target: Target; outcome: any }];
    assert.equal(target.runUrl, "https://github.com/sei-protocol/sei-chain/actions/runs/9/attempts/2");
    assert.equal(target.shadow, true);
    assert.equal(target.aiReviewCheck, false);
    assert.equal(target.approve, false);
    assert.deepEqual(outcome.verdict.accepted, ["the legacy store keeps its lock"]);
    assert.equal(outcome.verdict.settledBy, "both cross-checks");

    await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission: { decision: "lgtm" } } });
    assert.match((s.published[1]!.outcome as { failure: string }).failure, /broke the contract/);

    for (const shadow of [false, true, undefined]) await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission }, shadow, aiReviewCheck: true });
    assert.deepEqual(s.published.slice(2).map((p) => p.target.aiReviewCheck), [true, false, false]);

    const own = { [`GET ${repo}/contents/docs/review.md?ref=${"c".repeat(40)}`]: ok({ content: Buffer.from("## Accepted\n- docs may lag\n").toString("base64") }) };
    const elsewhere = await serve({ ...base, ...own });
    try {
      await elsewhere.call("/publish", { pr: 7, head: HEAD, outcome: { submission }, approve: true, guidelines: "docs/review.md" });
      await elsewhere.call("/publish", { pr: 7, head: HEAD, outcome: { submission }, guidelines: "../secrets" });
      const [first, second] = elsewhere.published as { target: Target; outcome: any }[];
      assert.equal(first!.target.approve, true);
      assert.deepEqual([first!.outcome.verdict.accepted, second!.outcome.verdict.accepted], [["docs may lag"], ["the legacy store keeps its lock"]]);
    } finally {
      elsewhere.close();
    }

    const asked = claims({ event_name: "issue_comment", ref: "refs/heads/main", actor: "dependabot[bot]" });
    assert.equal((await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission } }, asked)).status, 200);
  } finally {
    s.close();
  }
});

test("publish refuses tokens and requests it cannot trust", async () => {
  const s = await serve(base);
  try {
    const reused = claims();
    await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission } }, reused);
    const cases: [unknown, Claims | null, number, RegExp][] = [
      [{ pr: 7, head: HEAD }, null, 401, /bad signature/],
      [{ pr: 7, head: HEAD }, reused, 401, /already used/],
      [{ pr: 7, head: HEAD }, claims({ repository_owner: "evil" }), 403, /may not use/],
      [{ pr: 7, head: HEAD }, claims({ job_workflow_ref: "sei-protocol/sei-chain/.github/workflows/x.yml@main" }), 403, /is not/],
      [{ pr: 7, head: HEAD }, claims({ job_workflow_sha: "d".repeat(40) }), 403, /is not on/],
      [{ pr: 7, head: "e".repeat(40) }, claims(), 409, /is not on pull request/],
      [{ pr: -1, head: HEAD }, claims(), 400, /pr must be/],
      [{ pr: 7, head: "main" }, claims(), 400, /head must be/],
      [{ pr: 7, head: HEAD }, claims({ ref: "refs/pull/8/merge" }), 403, /not pull request 7/],
      [{ pr: 7, head: HEAD }, claims({ workflow_ref: "sei-protocol/sei-chain/.github/workflows/other.yml@refs/pull/7/merge" }), 403, /changes .github\/workflows\/other.yml/],
      [{ pr: 7, head: HEAD }, claims({ workflow_ref: "sei-protocol/other/.github/workflows/seidroid.yml@refs/pull/7/merge" }), 403, /changes sei-protocol\/other/],
      [{ pr: 7, head: HEAD }, claims({ sha: "e".repeat(40) }), 403, /changes .github\/workflows\/seidroid.yml/],
      [{ pr: 7, head: HEAD }, claims({ workflow_ref: "sei-protocol/sei-chain/.github/workflows/../x.yml@refs/pull/7/merge" }), 403, /changes .github\/workflows\/..\/x.yml/],
      [{ pr: 7, head: HEAD }, claims({ event_name: "issue_comment", ref: "refs/heads/main", actor: "mallory" }), 403, /not an active member/],
    ];
    for (const [body, c, status, err] of cases) {
      const r = await s.call("/publish", body, c);
      assert.equal(r.status, status, JSON.stringify(r.body));
      assert.match(r.body.error, err);
      assert.equal(r.body.code, undefined);
    }
    assert.equal(s.published.length, 1);
    const m = await s.metrics();
    for (const [reason, n] of [["token", 1], ["replay", 1], ["owner", 1], ["workflow", 1], ["trunk", 1], ["ref", 1], ["workflow_changed", 4], ["team", 1]] as const) {
      assert.match(m, new RegExp(`seidroid_refusals_total\\{route="POST /publish",reason="${reason}"\\} ${n}\n`));
    }
  } finally {
    s.close();
  }
});

test("publish and reply return 409 pr_closed on a closed pull request, after admission checks", async () => {
  let posted = 0;
  const s = await serve({
    ...base,
    [`GET ${repo}/pulls/7`]: ok({ state: "closed", head: { sha: HEAD, ref: "fix", repo: { id: 1 } }, base: { sha: "c".repeat(40), repo: { id: 1 } }, user: { login: "bob" } }),
    [`GET ${repo}/issues/comments/5`]: ok({ id: 5, user: { login: "alice" }, issue_url: `https://api.github.com${repo}/issues/7` }),
    [`GET ${repo}/issues/comments/6`]: ok({ id: 6, user: { login: "bob" }, issue_url: `https://api.github.com${repo}/issues/7` }),
    [`POST ${repo}/issues/7/comments`]: () => (posted++, { status: 201, data: { html_url: "conversation" } }),
  });
  try {
    const pub = await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission } });
    assert.equal(pub.status, 409);
    assert.deepEqual(pub.body, { error: "pull request 7 is closed", code: "pr_closed" });
    assert.equal(s.published.length, 0);

    const badRef = await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission } }, claims({ ref: "refs/pull/8/merge" }));
    assert.equal(badRef.status, 403);
    assert.equal(badRef.body.code, undefined);

    const ask = claims({ event_name: "issue_comment", ref: "refs/heads/main" });
    const rep = await s.call("/reply", { pr: 7, comment: 5, body: "Because." }, ask);
    assert.equal(rep.status, 409);
    assert.deepEqual(rep.body, { error: "pull request 7 is closed", code: "pr_closed" });
    assert.equal(posted, 0);

    const badAsker = await s.call("/reply", { pr: 7, comment: 6, body: "Because." }, claims({ event_name: "issue_comment", ref: "refs/heads/main" }));
    assert.equal(badAsker.status, 403);
    assert.equal(badAsker.body.code, undefined);

    const m = await s.metrics();
    assert.match(m, /seidroid_refusals_total\{route="POST \/publish",reason="ref"\} 1\n/);
    assert.match(m, /seidroid_refusals_total\{route="POST \/reply",reason="asker"\} 1\n/);
    assert.doesNotMatch(m, /pr_closed/);
  } finally {
    s.close();
  }
});

test("publish records the review and the job's model runs in the metrics, and compares a shadow review with v1's", async () => {
  const checks = `${repo}/commits/${HEAD}/check-runs`;
  const v1 = { id: 1, status: "completed", conclusion: "failure", started_at: "2026-11-15T10:00:00Z", completed_at: "2026-11-15T10:00:00Z", app: { slug: "seidroid" }, output: { title: "2 findings" } };
  const job = { id: 2, status: "completed", conclusion: "success", started_at: "2026-11-15T09:50:00Z", completed_at: "2026-11-15T10:00:00Z", app: { slug: "github-actions" }, output: { title: null } };
  const v2 = { id: 3, status: "completed", conclusion: "success", started_at: "2026-11-15T10:01:00Z", completed_at: "2026-11-15T10:01:00Z", external_id: "compare:pending:90", app: { slug: "seidroid" }, output: { title: "2 findings", summary: "sum", text: "record" } };
  const settled: unknown[] = [];
  const s = await serve(
    {
      ...base,
      [`GET ${checks}?check_name=review&filter=all&per_page=100`]: ok({ check_runs: [v1] }),
      [`GET ${checks}?check_name=seidroid-review%20%2F%20Review&filter=all&per_page=100`]: ok({ check_runs: [job] }),
      [`GET ${checks}?check_name=Seidroid%20Review&filter=all&per_page=100`]: ok({ check_runs: [v2] }),
      [`PATCH ${repo}/check-runs/3`]: (b) => (settled.push(b), { status: 200, data: {} }),
    },
    { ...cfg, compare: { check: "review", job: "seidroid-review / Review", guard: "seidroid-review / Guard", waitMs: 60_000 } },
  );
  try {
    const found = { ...submission, decision: "comment", non_blockers: ["tidy"], inline_comments: [{ path: "a.go", line: 3, side: "RIGHT", severity: "suggestion", body: "x" }, { path: "a.go", line: 4, side: "RIGHT", severity: "nit", body: "y" }] };
    const runs = [
      { role: "scout", model: "openai/gpt-6.1-sol", thinking: "medium", submitted: true, error: "", durationMs: 30_000, turns: 3, input: 100, output: 20, cacheRead: 5, cacheWrite: 0, cost: 0.25, commands: 0, failedCommands: 0 },
      { role: "review", model: "anthropic/claude-opus-5{evil}", submitted: false, error: "timed out after 1200s", durationMs: 1_200_000, turns: 40, input: 1e12, output: 300, cacheRead: 0, cacheWrite: 50, cost: 3, commands: 5, failedCommands: 2 },
    ];
    await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission: found }, runs, durationMs: 90_000, session: "unavailable" });
    await s.call("/publish", { pr: 7, head: HEAD, outcome: { failure: "the review did not finish: timed out after 1200s" }, shadow: false });
    assert.deepEqual(s.published.map((p) => p.target.externalId), ["compare:pending:90", undefined]);
    await s.tick();
    assert.deepEqual(settled, [{ external_id: "compare:v1:1", output: { title: "2 findings", summary: "sum", text: "record" } }]);
    const m = await s.metrics();
    for (const line of [
      'seidroid_reviews_total{repo="sei-protocol/sei-chain",mode="shadow",trigger="push",tier="standard",conclusion="success",settled="review"} 1',
      'seidroid_reviews_total{repo="sei-protocol/sei-chain",mode="live",trigger="push",tier="standard",conclusion="success",settled="none"} 1',
      'seidroid_review_failures_total{repo="sei-protocol/sei-chain",tier="standard",reason="timeout"} 1',
      'seidroid_review_sessions_total{repo="sei-protocol/sei-chain",mode="shadow",session="unavailable"} 1',
      'seidroid_review_sessions_total{repo="sei-protocol/sei-chain",mode="live",session="unknown"} 1',
      'seidroid_review_duration_seconds_sum{repo="sei-protocol/sei-chain",mode="shadow",tier="standard"} 90',
      'seidroid_findings_total{repo="sei-protocol/sei-chain",mode="shadow",tier="standard",severity="suggestion"} 2',
      'seidroid_findings_total{repo="sei-protocol/sei-chain",mode="shadow",tier="standard",severity="nit"} 0',
      'seidroid_model_runs_total{repo="sei-protocol/sei-chain",role="scout",model="openai/gpt-6.1-sol",thinking="medium",tier="standard",result="submitted"} 1',
      'seidroid_model_runs_total{repo="sei-protocol/sei-chain",role="review",model="other",thinking="",tier="standard",result="timeout"} 1',
      'seidroid_model_tokens_total{repo="sei-protocol/sei-chain",role="review",model="other",thinking="",tier="standard",kind="input"} 1000000000',
      'seidroid_model_cost_usd_total{repo="sei-protocol/sei-chain",role="scout",model="openai/gpt-6.1-sol",thinking="medium",tier="standard"} 0.25',
      'seidroid_shell_commands_total{repo="sei-protocol/sei-chain",role="review",result="failed"} 2',
      'seidroid_comparisons_total{repo="sei-protocol/sei-chain",v1="block",v2="pass"} 1',
      'seidroid_compared_findings_sum{repo="sei-protocol/sei-chain",reviewer="v1"} 2',
      'seidroid_compared_findings_sum{repo="sei-protocol/sei-chain",reviewer="v2"} 2',
      'seidroid_compared_duration_seconds_sum{repo="sei-protocol/sei-chain",reviewer="v1"} 600',
      'seidroid_compared_duration_seconds_sum{repo="sei-protocol/sei-chain",reviewer="v2"} 90',
      'seidroid_compared_first_total{repo="sei-protocol/sei-chain",reviewer="v1"} 1',
    ]) assert.ok(m.includes(`${line}\n`), line);
  } finally {
    s.close();
  }
});

test("publish accepts a pull_request run from any unchanged workflow file", async () => {
  const file = `${repo}/contents/.github/workflows/AI%20Review%20%231.yaml`;
  const s = await serve({ ...base, [`GET ${file}?ref=${MERGE}`]: ok({ sha: "3".repeat(40) }), [`GET ${file}?ref=${"c".repeat(40)}`]: ok({ sha: "3".repeat(40) }) });
  try {
    const r = await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission } }, claims({ workflow_ref: "sei-protocol/sei-chain/.github/workflows/AI Review #1.yaml@refs/pull/7/merge" }));
    assert.equal(r.status, 200);
  } finally {
    s.close();
  }
});

test("publish refuses a pull_request run whose pull request changes its workflow", async () => {
  const caller = `GET ${repo}/contents/.github/workflows/seidroid.yml?ref=${"c".repeat(40)}`;
  for (const changed of [ok({ sha: "2".repeat(40) }), () => ({ status: 404, data: {} })]) {
    const s = await serve({ ...base, [caller]: changed });
    try {
      const r = await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission } });
      assert.equal(r.status, 403);
      assert.match(r.body.error, /changes .github\/workflows\/seidroid.yml/);
      assert.equal((await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission } }, claims({ event_name: "issue_comment", ref: "refs/heads/main", actor: "dependabot[bot]" }))).status, 200);
    } finally {
      s.close();
    }
  }
});

test("publish takes a pull_request run only on a team member's pull request, whoever pushed", async () => {
  const s = await serve({ ...base, "GET /orgs/sei-protocol/teams/eng/memberships/bob": ok({ state: "pending" }) });
  try {
    const r = await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission } });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /bob is not an active member/);
    assert.equal((await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission } }, claims({ event_name: "issue_comment", ref: "refs/heads/main" }))).status, 200);
  } finally {
    s.close();
  }
});

test("publish approves for a pull_request run only the head it was started for", async () => {
  const later = "e".repeat(40);
  const s = await serve({
    ...base,
    [`GET ${repo}/pulls/7`]: ok({ state: "open", head: { sha: later, ref: "fix", repo: { id: 1 } }, base: { sha: "c".repeat(40), repo: { id: 1 } }, user: { login: "bob" } }),
    [`GET ${repo}/compare/${HEAD}...${later}`]: ok({ status: "ahead" }),
    [ACTIVITY]: ok([{ after: later, actor: { login: "bob" } }, { after: HEAD, actor: { login: "alice" } }]),
  });
  try {
    for (const head of [HEAD, later]) assert.equal((await s.call("/publish", { pr: 7, head, outcome: { submission }, approve: true })).status, 200);
    await s.call("/publish", { pr: 7, head: later, outcome: { submission }, approve: true }, claims({ event_name: "issue_comment", ref: "refs/heads/main" }));
    assert.deepEqual(s.published.map((p) => [p.target.head, p.target.approve]), [[HEAD, true], [later, false], [later, true]]);
  } finally {
    s.close();
  }
});

test("publish refuses a pull_request run once anyone but the team or an allowed bot has pushed", async () => {
  const [mid, later] = ["d".repeat(40), "e".repeat(40)];
  const by = (after: string, login: string | null, minute: number) => ({ after, timestamp: `2026-01-01T00:0${minute}:00Z`, actor: login === null ? null : { login } });
  const startedAt = "2026-01-01T00:05:00Z";
  const ran = by(HEAD, "alice", 5);
  const comment: Partial<Claims> = { event_name: "issue_comment", ref: "refs/heads/main" };
  const pushed = { pushed: true, startedAt };
  // Each case's activity is newest first, and its first entry is the pull request's head unless head says otherwise.
  const cases: [string, { log?: { after: string }[]; head?: string; over?: Partial<Claims>; body?: object; refused?: RegExp }][] = [
    ["a team member's push", {}],
    ["an allowed bot's push", { over: { actor: "dependabot[bot]" }, body: { ...pushed, allowedBots: ["dependabot[bot]"] } }],
    ["a bot's push the caller does not allow", { over: { actor: "dependabot[bot]" }, body: { ...pushed, allowedBots: [] }, refused: /dependabot\[bot\] pushed/ }],
    ["an outsider's push", { over: { actor: "mallory" }, refused: /mallory pushed/ }],
    ["an outsider turning it ready", { over: { actor: "mallory" }, body: { startedAt } }],
    ["later pushes by the team and an allowed bot", { log: [by(later, "bob", 7), by(mid, "dependabot[bot]", 6), ran] }],
    ["a later push by a bot the caller does not allow", { log: [by(later, "dependabot[bot]", 6), ran], body: { startedAt, allowedBots: ["seidroid[bot]"] }, refused: /dependabot\[bot\] pushed/ }],
    ["a later push by an outsider", { log: [by(later, "mallory", 6), ran], body: { startedAt }, refused: /mallory pushed/ }],
    ["an outsider's push under a team member's", { log: [by(later, "bob", 7), by(mid, "mallory", 6), ran], refused: /mallory pushed/ }],
    ["an outsider's push since undone", { log: [by(HEAD, "alice", 7), by(mid, "mallory", 6), ran], refused: /mallory pushed/ }],
    ["an outsider's push undone within the second the run started", { log: [by(HEAD, "alice", 5), by(mid, "mallory", 5), ran], refused: /mallory pushed/ }],
    ["a reset after a start the activity no longer reaches", { log: [by(HEAD, "alice", 8), by(mid, "bob", 7)], refused: /does not say who pushed/ }],
    ["an outsider's push undone before the run", { log: [by(later, "bob", 6), ran, by(mid, "mallory", 4), by(HEAD, "alice", 3)] }],
    ["an outsider's push undone, from a caller that does not say when it started", { log: [ran, by(mid, "mallory", 4), by(HEAD, "alice", 3)], body: {}, refused: /mallory pushed/ }],
    ["a later push by a deleted account", { log: [by(later, null, 6), ran], refused: /deleted account pushed/ }],
    ["a later push the activity lacks", { log: [ran], head: later, refused: /does not say who pushed/ }],
    ["activity that does not reach the run's push", { log: [by(later, "bob", 6)], refused: /does not say who pushed/ }],
    ["a comment's review after an outsider's push", { log: [by(later, "mallory", 6), ran], over: comment }],
  ];
  for (const [name, { log = [ran], head = log[0]!.after, over, body = pushed, refused }] of cases) {
    const s = await serve({
      ...base,
      [`GET ${repo}/pulls/7`]: ok({ state: "open", head: { sha: head, ref: "fix", repo: { id: 1 } }, base: { sha: "c".repeat(40), repo: { id: 1 } }, user: { login: "bob" } }),
      [`GET ${repo}/compare/${HEAD}...${later}`]: ok({ status: "ahead" }),
      [ACTIVITY]: ok(log),
    });
    try {
      const r = await s.call("/publish", { pr: 7, head: HEAD, ...body, outcome: { submission } }, claims(over));
      assert.deepEqual([r.status, r.body.code, s.published.length], refused ? [403, "pusher", 0] : [200, undefined, 1], name);
      if (refused) assert.match(r.body.error, refused, name);
    } finally {
      s.close();
    }
  }
});

test("publish approves a team member's pull request, or a review a team member asks for, but not one an allowed bot asks for", async () => {
  const asked = (actor: string): Partial<Claims> => ({ actor, event_name: "issue_comment", ref: "refs/heads/main" });
  const byBot = { [`GET ${repo}/pulls/7`]: ok({ state: "open", head: { sha: HEAD, ref: "fix", repo: { id: 1 } }, base: { sha: "c".repeat(40), repo: { id: 1 } }, user: { login: "dependabot[bot]" } }) };
  const cases: [string, Record<string, (body?: any) => Response>, Partial<Claims>, boolean][] = [
    ["a bot's push to a team member's pull request", {}, { actor: "devin-ai-integration[bot]" }, true],
    ["a push from outside the team to a team member's pull request", {}, { actor: "mallory" }, true],
    ["a push to an allowed bot's pull request", byBot, { actor: "dependabot[bot]" }, false],
    ["a team member's comment", {}, asked("alice"), true],
    ["a team member's comment on an allowed bot's pull request", byBot, asked("alice"), true],
    ["an allowed bot's comment", {}, asked("dependabot[bot]"), false],
  ];
  for (const [name, routes, over, want] of cases) {
    const s = await serve({ ...base, ...routes });
    try {
      assert.equal((await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission }, approve: true }, claims(over))).status, 200, name);
      await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission } }, claims(over));
      assert.deepEqual(s.published.map((p) => [p.target.approve, p.target.unapproved]), [[want, want ? undefined : "requester"], [false, undefined]], name);
    } finally {
      s.close();
    }
  }
});

test("publish approves with verified commits required only when every commit since the last approval is a team member's, signed", async () => {
  const [old, merged] = ["4".repeat(40), "5".repeat(40)];
  const commit = (sha: string, verified: boolean, login: string | null = "alice") => ({ sha, commit: { verification: { verified } }, committer: login === null ? null : { login } });
  const compare = (from: string, commits: object[], total = commits.length) => ({ [`GET ${repo}/compare/${from}...${HEAD}`]: ok({ total_commits: total, commits }) });
  const own = (...commits: object[]) => compare("c".repeat(40), commits);
  const approved = (...commits: object[]) => ({
    [`GET ${repo}/pulls/7/reviews?per_page=100&page=1`]: ok([{ state: "APPROVED", commit_id: old, user: { login: "seidroid[bot]" } }, { state: "APPROVED", commit_id: old, user: { login: "alice" } }]),
    ...compare(old, commits),
  });
  const cases: [string, Record<string, (body?: any) => Response>, boolean][] = [
    ["a commit verified as a team member's", own(commit(HEAD, true)), true],
    ["an unsigned commit", own(commit(HEAD, false)), false],
    ["an unsigned commit the pull request no longer lists", { ...own(commit(HEAD, false)), [`GET ${repo}/pulls/7/commits?per_page=100&page=1`]: ok([commit(HEAD, true)]) }, false],
    ["a commit verified as someone outside the team's", own(commit(HEAD, true, "mallory")), false],
    ["a verified commit GitHub ties to no account", own(commit(HEAD, true, null)), false],
    ["an unsigned commit before the last approval", { ...own(commit(old, false), commit(HEAD, true)), ...approved(commit(HEAD, true)) }, true],
    ["an unsigned commit after the last approval", { ...own(commit(old, true), commit(HEAD, false)), ...approved(commit(HEAD, false)) }, false],
    ["an unsigned base commit merged after the last approval", { ...own(commit(old, true), commit(HEAD, true)), ...approved(commit(merged, false), commit(HEAD, true)) }, true],
    ["more commits than GitHub compares", compare("c".repeat(40), [commit(HEAD, true)], 300), false],
    ["more commits since the approval than GitHub compares", { ...own(commit(old, true), commit(HEAD, true)), ...approved(commit(HEAD, true)), ...compare(old, [commit(HEAD, true)], 300) }, false],
    ["commits GitHub fails to compare", { [`GET ${repo}/compare/${"c".repeat(40)}...${HEAD}`]: () => ({ status: 502, data: {} }) }, false],
  ];
  for (const [name, routes, want] of cases) {
    const s = await serve({ ...base, ...routes });
    try {
      for (const c of [claims(), claims({ event_name: "issue_comment", ref: "refs/heads/main" })]) {
        assert.equal((await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission }, approve: true, requireVerifiedCommits: true }, c)).status, 200, name);
      }
      await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission }, approve: true });
      const held = want ? undefined : "commits";
      assert.deepEqual(s.published.map((p) => [p.target.approve, p.target.unapproved]), [[want, held], [want, held], [true, undefined]], name);
    } finally {
      s.close();
    }
  }
});

test("publish stops reading commits after thirty seconds and does not approve", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const s = await serve({ ...base, [`GET ${repo}/compare/${"c".repeat(40)}...${HEAD}`]: () => (setImmediate(() => mock.timers.tick(30_000)), new Promise(() => {})) as never });
  try {
    assert.equal((await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission }, approve: true, requireVerifiedCommits: true })).status, 200);
    assert.deepEqual([s.published[0]!.target.approve, s.published[0]!.target.unapproved], [false, "commits"]);
  } finally {
    s.close();
    mock.timers.reset();
  }
});

test("publish refuses a pull request from a fork", async () => {
  const s = await serve({ ...base, [`GET ${repo}/pulls/7`]: ok({ state: "open", head: { sha: HEAD, repo: { id: 2 } }, base: { sha: "c".repeat(40), repo: { id: 1 } } }) });
  try {
    const r = await s.call("/publish", { pr: 7, head: HEAD, outcome: { submission } });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /fork/);
  } finally {
    s.close();
  }
});

test("history reads back what this App's latest check run on the newest commit recorded for the pull request", async () => {
  const run = (slug: string, completed: string | null, text: string | null) => ({ conclusion: completed && "failure", completed_at: completed, app: { slug }, output: { text } });
  const record = (detail: string, pr = 7) => `<!-- seidroid-review:findings {"pr":${pr},"findings":[{"file":"a.go","line":3,"severity":"blocker","detail":"${detail}"}]} -->`;
  const runs = (check_runs: object[]) => ok({ check_runs });
  const checks = (sha: string) => `GET ${repo}/commits/${sha}/check-runs?check_name=Seidroid%20Review&filter=all&per_page=100`;
  const s = await serve({
    ...base,
    [`GET ${repo}/pulls/7/commits?per_page=100&page=1`]: ok([{ sha: "1" }, { sha: "2" }, { sha: "3" }]),
    [checks("3")]: runs([run("seidroid", null, null), run("other", "2026-01-03T00:00:00Z", record("forged")), run("seidroid", "2026-01-02T00:00:00Z", "no record"), run("seidroid", "2026-01-04T00:00:00Z", record("another pull request", 8))]),
    [checks("2")]: runs([run("seidroid", "2026-01-01T00:00:00Z", record("older")), run("seidroid", "2026-01-02T00:00:00Z", record("newer"))]),
    [checks("1")]: runs([run("seidroid", "2026-01-03T00:00:00Z", record("oldest commit"))]),
  });
  try {
    const r = await s.call("/history", { pr: 7 });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { threads: [{ id: "", file: "a.go", line: 3, body: "**blocker** — newer", replies: [], resolved: false }], conclusion: "failure" });
    assert.equal((await s.call("/history", { pr: 7 }, claims({ job_workflow_ref: "sei-protocol/other/.github/workflows/review.yml@main" }))).status, 403);
  } finally {
    s.close();
  }
});

test("allow reports team membership of the actor and the author", async () => {
  const reacted: string[] = [];
  const s = await serve({
    ...base,
    "GET /orgs/sei-protocol/teams/eng/memberships/bob": () => ({ status: 404, data: {} }),
    [`GET ${repo}/issues/comments/5`]: ok({ user: { login: "alice" } }),
    [`GET ${repo}/issues/comments/6`]: ok({ user: { login: "bob" } }),
    [`GET ${repo}/issues/comments/8`]: ok({ user: { login: "dependabot[bot]" } }),
    [`POST ${repo}/issues/comments/5/reactions`]: () => (reacted.push("alice"), { status: 201, data: {} }),
    [`POST ${repo}/issues/comments/6/reactions`]: () => (reacted.push("bob"), { status: 201, data: {} }),
    [`POST ${repo}/issues/comments/8/reactions`]: () => (reacted.push("dependabot[bot]"), { status: 201, data: {} }),
  });
  try {
    const r = await s.call("/allow", { pr: 7, comment: 5 });
    assert.deepEqual(r.body, { actor: true, author: false, tier: "standard" });
    await s.call("/allow", { pr: 7, comment: 6 });
    assert.deepEqual((await s.call("/allow", { pr: 7, comment: 5 }, claims({ actor: "mallory" }))).body, { actor: false, author: false, tier: "standard" });
    assert.deepEqual((await s.call("/allow", { pr: 7, comment: 8 }, claims({ actor: "dependabot[bot]" }))).body, { actor: true, author: false, tier: "standard" });
    assert.deepEqual(reacted, ["alice", "dependabot[bot]"]);
    const m = await (await fetch(`${s.url}/metrics`)).text();
    assert.match(m, /seidroid_requests_total\{route="POST \/allow",code="200"\} 4/);
  } finally {
    s.close();
  }
});

test("reply retries a post GitHub failed, unless the reply landed anyway", async () => {
  for (const landed of [false, true]) {
    let posts = 0;
    let existing: object[] = [];
    const s = await serve({
      ...base,
      "GET /orgs/sei-protocol/teams/eng/memberships/alice": ok({ state: "active" }),
      [`GET ${repo}/issues/comments/5`]: ok({ id: 5, user: { login: "alice" }, issue_url: `https://api.github.com${repo}/issues/7` }),
      [`GET ${repo}/issues/7/comments?per_page=100&page=1`]: () => ({ status: 200, data: existing }),
      [`POST ${repo}/issues/7/comments`]: (b: { body: string }) => {
        if (++posts > 1) return { status: 201, data: { html_url: "retried" } };
        if (landed) existing = [{ user: { login: "mallory" }, body: b.body, html_url: "x" }, { user: { login: "seidroid[bot]" }, body: b.body, html_url: "landed" }];
        return { status: 500, data: {} };
      },
    });
    try {
      const r = await s.call("/reply", { pr: 7, comment: 5, body: "Because." }, claims({ event_name: "issue_comment", ref: "refs/heads/main" }));
      assert.deepEqual([r.status, r.body, posts], landed ? [200, { url: "landed" }, 1] : [200, { url: "retried" }, 2]);
    } finally {
      s.close();
    }
  }
});

test("reply answers the asker's own comment in its thread, as the App", async () => {
  const posted: [string, string][] = [];
  const post = (where: string) => (body: { body: string }) => (posted.push([where, body.body]), { status: 201, data: { html_url: where } });
  const s = await serve({
    ...base,
    "GET /orgs/sei-protocol/teams/eng/memberships/alice": ok({ state: "active" }),
    "GET /orgs/sei-protocol/teams/eng/memberships/mallory": ok({ state: "pending" }),
    [`GET ${repo}/issues/comments/5`]: ok({ id: 5, user: { login: "alice" }, issue_url: `https://api.github.com${repo}/issues/7` }),
    [`GET ${repo}/issues/comments/6`]: ok({ id: 6, user: { login: "alice" }, issue_url: `https://api.github.com${repo}/issues/8` }),
    [`GET ${repo}/pulls/comments/9`]: ok({ id: 9, in_reply_to_id: 3, user: { login: "alice" }, pull_request_url: `https://api.github.com${repo}/pulls/7` }),
    [`GET ${repo}/pulls/7/reviews/4`]: ok({ id: 4, user: { login: "bob" } }),
    [`POST ${repo}/issues/7/comments`]: post("conversation"),
    [`POST ${repo}/pulls/7/comments/3/replies`]: post("thread"),
  });
  const asking = (event_name: string, actor = "alice") => claims({ event_name, actor, ref: "refs/heads/main" });
  try {
    const r = await s.call("/reply", { pr: 7, comment: 5, body: "Because.", runs: [{ role: "reply", model: "m", submitted: true }] }, asking("issue_comment"));
    assert.deepEqual([r.status, r.body], [200, { url: "conversation" }]);
    assert.equal((await s.call("/reply", { pr: 7, comment: 9, body: "Inline." }, asking("pull_request_review_comment"))).status, 200);
    const m = await s.metrics();
    assert.match(m, /seidroid_replies_total\{repo="sei-protocol\/sei-chain",answered="true"\} 1\n/);
    assert.match(m, /seidroid_replies_total\{repo="sei-protocol\/sei-chain",answered="unknown"\} 1\n/);
    assert.match(m, /seidroid_model_runs_total\{repo="sei-protocol\/sei-chain",role="reply",model="m",thinking="",tier="",result="submitted"\} 1\n/);
    assert.deepEqual(posted.map(([where]) => where), ["conversation", "thread"]);
    assert.match(posted[0]![1], /^<!-- seidroid-reply -->\nBecause\.\n\n<sub>seidroid v2 · \[run\]\(https:\/\/github\.com\/sei-protocol\/sei-chain\/actions\/runs\/9\/attempts\/2\)<\/sub>$/);
    const refused: [unknown, Claims, number][] = [
      [{ pr: 7, comment: 6, body: "x" }, asking("issue_comment"), 403],
      [{ pr: 7, comment: 4, body: "x" }, asking("pull_request_review"), 403],
      [{ pr: 7, comment: 5, body: "x" }, asking("issue_comment", "mallory"), 403],
      [{ pr: 7, comment: 5, body: "x" }, asking("issue_comment", "dependabot[bot]"), 403],
      [{ pr: 7, comment: 5, body: "x" }, claims(), 403],
      [{ pr: 7, comment: 5, body: " " }, asking("issue_comment"), 400],
      [{ pr: 7, comment: 5, body: "ghp_" + "a".repeat(36) }, asking("issue_comment"), 422],
    ];
    for (const [body, c, status] of refused) assert.equal((await s.call("/reply", body, c)).status, status, JSON.stringify([body, c.actor, c.event_name]));
    assert.equal(posted.length, 2);
  } finally {
    s.close();
  }
});

test("react leaves one App reaction on the asker's comment for where the run got to", async () => {
  const reactions = new Map<string, { id: number; content: string; user: { login: string } }[]>();
  let next = 1;
  const at = (path: string) => reactions.get(path) ?? (reactions.set(path, []), reactions.get(path)!);
  const issue = `${repo}/issues/comments/5/reactions`;
  const code = `${repo}/pulls/comments/9/reactions`;
  at(issue).push({ id: next++, content: "eyes", user: { login: "alice" } });
  const routes: Record<string, (body?: any) => Response> = {
    ...base,
    "GET /orgs/sei-protocol/teams/eng/memberships/alice": ok({ state: "active" }),
    "GET /orgs/sei-protocol/teams/eng/memberships/mallory": ok({ state: "pending" }),
    [`GET ${repo}/issues/comments/5`]: ok({ id: 5, user: { login: "alice" }, issue_url: `https://api.github.com${repo}/issues/7` }),
    [`GET ${repo}/issues/comments/6`]: ok({ id: 6, user: { login: "bob" }, issue_url: `https://api.github.com${repo}/issues/7` }),
    [`GET ${repo}/pulls/comments/9`]: ok({ id: 9, user: { login: "alice" }, pull_request_url: `https://api.github.com${repo}/pulls/7` }),
  };
  for (const path of [issue, code]) {
    routes[`GET ${path}?per_page=100&page=1`] = () => ({ status: 200, data: at(path) });
    routes[`POST ${path}`] = (b: { content: string }) => {
      if (!at(path).some((r) => r.user.login === "seidroid[bot]" && r.content === b.content)) at(path).push({ id: next++, content: b.content, user: { login: "seidroid[bot]" } });
      return { status: 201, data: {} };
    };
    for (let id = 1; id <= 20; id++) routes[`DELETE ${path}/${id}`] = () => (reactions.set(path, at(path).filter((r) => r.id !== id)), { status: 204, data: {} });
  }
  const s = await serve(routes);
  const mine = (path: string) => at(path).filter((r) => r.user.login === "seidroid[bot]").map((r) => r.content);
  const asking = (event_name: string, actor = "alice") => claims({ event_name, actor, ref: "refs/heads/main" });
  try {
    for (const [state, want] of [["working", ["eyes"]], ["working", ["eyes"]], ["success", ["+1"]], ["failure", ["-1"]], ["none", []]] as const) {
      assert.equal((await s.call("/react", { pr: 7, comment: 5, state }, asking("issue_comment"))).status, 200, state);
      assert.deepEqual(mine(issue), want, state);
    }
    assert.ok(at(issue).some((r) => r.user.login === "alice"));
    await s.call("/react", { pr: 7, comment: 9, state: "working" }, asking("pull_request_review_comment"));
    await s.call("/react", { pr: 7, comment: 9, state: "success" }, asking("pull_request_review_comment"));
    assert.deepEqual(mine(code), ["+1"]);
    const refused: [unknown, Claims, number][] = [
      [{ pr: 7, comment: 5, state: "smile" }, asking("issue_comment"), 400],
      [{ pr: 7, comment: 4, state: "success" }, asking("pull_request_review"), 409],
      [{ pr: 7, comment: 6, state: "success" }, asking("issue_comment"), 403],
      [{ pr: 7, comment: 5, state: "success" }, asking("issue_comment", "mallory"), 403],
      [{ pr: 8, comment: 5, state: "success" }, asking("issue_comment"), 403],
    ];
    for (const [body, c, status] of refused) assert.equal((await s.call("/react", body, c)).status, status, JSON.stringify([body, c.actor, c.event_name]));
    assert.deepEqual(mine(issue), []);
  } finally {
    s.close();
  }
});

test("session keeps one session per admitted run's repository, pull request and mode under the prefix, and only for it", async () => {
  const kept = new Map<string, Buffer>();
  const store: Sessions = { get: async (k) => kept.get(k), put: async (k, b) => void kept.set(k, b) };
  const seth = "/repos/sei-protocol/seth";
  const s = await serve({
    ...base,
    [`GET ${repo}/issues/comments/5`]: ok({ id: 5, user: { login: "alice" }, issue_url: `https://api.github.com${repo}/issues/7` }),
    [`GET ${repo}/issues/comments/6`]: ok({ id: 6, user: { login: "bob" }, issue_url: `https://api.github.com${repo}/issues/7` }),
    [`GET ${repo}/issues/comments/8`]: ok({ id: 8, user: { login: "alice" }, issue_url: `https://api.github.com${repo}/issues/8` }),
    [`GET ${seth}/pulls/7`]: base[`GET ${repo}/pulls/7`]!,
    [`GET ${seth}/issues/comments/5`]: ok({ id: 5, user: { login: "alice" }, issue_url: `https://api.github.com${seth}/issues/7` }),
  }, cfg, store);
  const dir = mkdtempSync(path.join(tmpdir(), "seidroid-session-"));
  writeFileSync(path.join(dir, "a_seidroid.jsonl"), "{}\n");
  const packed = pack(dir);
  const comment = (over: Partial<Claims> = {}) => claims({ event_name: "issue_comment", ref: "refs/heads/main", ...over });
  try {
    assert.equal((await s.session("PUT", "pr=7&shadow=false", claims(), packed)).status, 200);
    assert.deepEqual([...kept.keys()], ["sei-protocol/sei-chain/7/live/session.tar.zst"]);
    const got = await s.session("GET", "pr=7&comment=5&shadow=false", comment());
    assert.equal(got.status, 200);
    assert.deepEqual(got.raw, packed);
    assert.equal((await s.session("GET", "pr=7&comment=0&shadow=true")).status, 404);
    assert.equal((await s.session("GET", "pr=7&comment=5&shadow=false", comment({ repository: "sei-protocol/seth" }))).status, 404);

    const cases: [string, string, Claims | null, number, RegExp, Uint8Array?][] = [
      ["GET", "pr=7&shadow=false", null, 401, /bad signature/],
      ["GET", "pr=7&shadow=false", claims({ ref: "refs/pull/8/merge" }), 403, /not pull request 7/],
      ["GET", "pr=7&shadow=false", claims({ job_workflow_sha: "d".repeat(40) }), 403, /is not on/],
      ["GET", "pr=7&comment=6&shadow=false", comment(), 403, /not alice's on pull request 7/],
      ["GET", "pr=7&comment=8&shadow=false", comment(), 403, /not alice's on pull request 7/],
      ["GET", "pr=7&comment=5&shadow=false", comment({ actor: "mallory" }), 403, /not an active member/],
      ["GET", "pr=7&shadow=false", comment(), 400, /comment must be/],
      ["GET", "pr=7&shadow=false", claims({ event_name: "workflow_dispatch", ref: "refs/heads/main" }), 403, /has no pull request/],
      ["GET", "pr=x", claims(), 400, /pr must be/],
      ["PUT", "pr=7&shadow=false", claims(), 413, /too large/, new Uint8Array(MAX_SESSION + 1)],
      ["PUT", "pr=7&shadow=false", claims(), 400, /corrupt header|Unknown frame/, new Uint8Array(100)],
      ["PUT", "pr=7&comment=6&shadow=false", comment(), 403, /not alice's/, packed],
    ];
    for (const [method, query, c, status, err, body] of cases) {
      const r = await s.session(method, query, c, body);
      assert.equal(r.status, status, `${method} ${query}: ${r.error}`);
      assert.match(r.error, err);
    }
    assert.equal((await s.session("PUT", "pr=7&shadow=false", claims({ actor: "mallory" }), packed)).status, 200);
    assert.deepEqual([...kept.keys()], ["sei-protocol/sei-chain/7/live/session.tar.zst"]);
  } finally {
    s.close();
  }
  const prefixed = await serve(base, { ...cfg, sessionPrefix: "/review//dev/" }, store);
  try {
    kept.clear();
    assert.equal((await prefixed.session("PUT", "pr=7&shadow=false", claims(), packed)).status, 200);
    assert.deepEqual([...kept.keys()], ["review/dev/sei-protocol/sei-chain/7/live/session.tar.zst"]);
    assert.equal((await prefixed.session("GET", "pr=7&shadow=false")).status, 200);
  } finally {
    prefixed.close();
  }
  for (const bad of ["review/../prod", "./review", "review/.."]) {
    await assert.rejects(serve(base, { ...cfg, sessionPrefix: bad }, store), /no \. or \.\. segments/);
  }
  const off = await serve(base);
  try {
    const r = await off.session("GET", "pr=7");
    assert.equal(r.status, 501);
    assert.match(r.error, /keeps no sessions/);
  } finally {
    off.close();
  }
});

test("sessionStore picks the store SEIDROID_SESSION_STORE names and refuses one it cannot run", () => {
  assert.equal(sessionStore({}), undefined);
  assert.equal(sessionStore({ SEIDROID_SESSION_STORE: "" }), undefined);
  assert.throws(() => sessionStore({ SEIDROID_SESSION_BUCKET: "seidroid" }), /SEIDROID_SESSION_STORE is empty/);
  assert.equal(typeof sessionStore({ SEIDROID_SESSION_STORE: "s3", SEIDROID_SESSION_BUCKET: "seidroid" })?.get, "function");
  assert.throws(() => sessionStore({ SEIDROID_SESSION_STORE: "s3" }), /SEIDROID_SESSION_BUCKET is not set/);
  assert.throws(() => sessionStore({ SEIDROID_SESSION_STORE: "gcs", SEIDROID_SESSION_BUCKET: "seidroid" }), /must be s3 or empty, not "gcs"/);
});

test("an S3 read denied for a key the listing does not hold is no session, and any other denial is an error", async () => {
  const denied = Object.assign(new Error("Access Denied"), { name: "AccessDenied" });
  const s3 = (listing: () => Promise<{ Contents?: { Key: string }[] }>) =>
    s3Sessions("seidroid", {
      send: async (cmd: unknown) => {
        if (cmd instanceof GetObjectCommand) throw denied;
        assert.ok(cmd instanceof ListObjectsV2Command);
        assert.deepEqual(cmd.input, { Bucket: "seidroid", Prefix: "review/dev/k", MaxKeys: 1 });
        return listing();
      },
    } as unknown as Pick<S3Client, "send">);
  assert.equal(await s3(async () => ({})).get("review/dev/k"), undefined);
  assert.equal(await s3(async () => ({ Contents: [{ Key: "review/dev/k.bak" }] })).get("review/dev/k"), undefined);
  await assert.rejects(s3(async () => ({ Contents: [{ Key: "review/dev/k" }] })).get("review/dev/k"), denied);
  const listDenied = new Error("list denied");
  await assert.rejects(s3(async () => { throw listDenied; }).get("review/dev/k"), listDenied);
});

test("deep reviews enforce a per-repo daily cap, skip outsiders and push events, and label metrics by tier", async () => {
  let clock = Date.UTC(2026, 11, 13, 23, 59, 0);
  const reacted: string[] = [];
  const other = "/repos/sei-protocol/other";
  const s = await serve(
    {
      ...base,
      [`GET ${other}/pulls/7`]: base[`GET ${repo}/pulls/7`]!,
      "GET /orgs/sei-protocol/teams/eng/memberships/alice": ok({ state: "active" }),
      "GET /orgs/sei-protocol/teams/eng/memberships/mallory": ok({ state: "pending" }),
      [`GET ${repo}/issues/comments/5`]: ok({ id: 5, user: { login: "alice" }, issue_url: `https://api.github.com${repo}/issues/7` }),
      [`GET ${repo}/issues/comments/6`]: ok({ id: 6, user: { login: "mallory" }, issue_url: `https://api.github.com${repo}/issues/7` }),
      [`GET ${other}/issues/comments/5`]: ok({ id: 5, user: { login: "alice" }, issue_url: `https://api.github.com${other}/issues/7` }),
      [`POST ${repo}/issues/comments/5/reactions`]: () => (reacted.push("sei-chain"), { status: 201, data: {} }),
      [`POST ${other}/issues/comments/5/reactions`]: () => (reacted.push("other"), { status: 201, data: {} }),
    },
    { ...cfg, deepDailyCap: 2 },
    undefined,
    () => clock,
  );
  const ask = (over: Partial<Claims> = {}) => claims({ event_name: "issue_comment", ref: "refs/heads/main", ...over });
  try {
    // Outsider does not consume a cap slot or trigger a reaction.
    const out = await s.call("/allow", { pr: 7, comment: 6, tier: "deep" }, ask({ actor: "mallory", run_id: "1" }));
    assert.deepEqual([out.status, out.body], [200, { actor: false, author: true, tier: "deep" }]);

    // Push events cannot ask for a deep review on /allow or /publish.
    assert.equal((await s.call("/allow", { pr: 7, tier: "deep" }, claims({ run_id: "2" }))).status, 403);
    assert.equal((await s.call("/publish", { pr: 7, head: HEAD, tier: "deep", outcome: { submission } }, claims({ run_id: "2" }))).status, 403);

    // Invalid tier is rejected with 400.
    assert.equal((await s.call("/allow", { pr: 7, comment: 5, tier: "ultra" }, ask({ run_id: "2" }))).status, 400);
    assert.equal((await s.call("/publish", { pr: 7, head: HEAD, tier: "ultra", outcome: { submission } }, ask({ run_id: "2" }))).status, 400);

    // Run 10: /allow admits and reacts; /publish for the same run does not double-count, even across UTC midnight.
    const a1 = await s.call("/allow", { pr: 7, comment: 5, tier: "deep" }, ask({ run_id: "10", run_attempt: "1" }));
    assert.deepEqual([a1.status, a1.body], [200, { actor: true, author: true, tier: "deep" }]);
    const runs = [
      { role: "scout", model: "openai/gpt-6.3-astra", thinking: "medium", submitted: true, cost: 0.4 },
      { role: "review", model: "anthropic/claude-opus-5-5", thinking: "high", submitted: true, cost: 2.15 },
    ];
    const p1 = await s.call("/publish", { pr: 7, head: HEAD, tier: "deep", shadow: false, durationMs: 252_000, runs, outcome: { submission } }, ask({ run_id: "10", run_attempt: "1" }));
    assert.equal(p1.status, 200);
    assert.equal(s.published[0]!.target.tier, "deep");
    assert.equal(s.published[0]!.target.durationSeconds, 252);
    assert.equal(s.published[0]!.target.cost, 2.55);
    assert.equal(s.published[0]!.target.externalId, undefined);

    // Run 11 (model-started, no comment id on /allow) fills the 2/day cap; run 12 is downgraded to standard and still reacts.
    const a2 = await s.call("/allow", { pr: 7, tier: "deep" }, ask({ run_id: "11", run_attempt: "1" }));
    assert.deepEqual([a2.status, a2.body], [200, { actor: true, author: true, tier: "deep" }]);
    const over = await s.call("/allow", { pr: 7, comment: 5, tier: "deep" }, ask({ run_id: "12", run_attempt: "1" }));
    assert.deepEqual([over.status, over.body], [200, { actor: true, author: true, tier: "standard", deepCapped: true, deepCap: 2 }]);
    // Publishing the downgraded run passes the service's deepCap onto the target.
    const pDown = await s.call("/publish", { pr: 7, head: HEAD, tier: "standard", deepCapped: true, shadow: false, outcome: { submission } }, ask({ run_id: "12", run_attempt: "1" }));
    assert.equal(pDown.status, 200);
    assert.equal(s.published[1]!.target.tier, "standard");
    assert.equal(s.published[1]!.target.deepCapped, 2);
    // Skipping /allow and calling /publish directly with tier=deep is still hard-capped (no fail-open).
    const direct = await s.call("/publish", { pr: 7, head: HEAD, tier: "deep", shadow: false, outcome: { submission } }, ask({ run_id: "13", run_attempt: "1" }));
    assert.equal(direct.status, 429);
    assert.equal(direct.body.code, "deep_cap");

    // Another repository has its own independent daily cap.
    const otherOk = await s.call("/allow", { pr: 7, comment: 5, tier: "deep" }, ask({ repository: "sei-protocol/other", run_id: "20", run_attempt: "1" }));
    assert.equal(otherOk.status, 200);

    // After UTC midnight, run 11 (admitted yesterday) still publishes and a fresh run 14 is admitted.
    clock = Date.UTC(2026, 11, 14, 0, 5, 0);
    assert.equal((await s.call("/publish", { pr: 7, head: HEAD, tier: "deep", shadow: false, outcome: { submission } }, ask({ run_id: "11", run_attempt: "1" }))).status, 200);
    assert.equal((await s.call("/allow", { pr: 7, comment: 5, tier: "deep" }, ask({ run_id: "14", run_attempt: "1" }))).status, 200);
    assert.deepEqual(reacted, ["sei-chain", "sei-chain", "other", "sei-chain"]);

    const m = await s.metrics();
    assert.match(m, /seidroid_reviews_total\{repo="sei-protocol\/sei-chain",mode="live",trigger="comment",tier="deep",conclusion="success",settled="review"\} 2\n/);
    assert.match(m, /seidroid_model_runs_total\{repo="sei-protocol\/sei-chain",role="scout",model="openai\/gpt-6\.3-astra",thinking="medium",tier="deep",result="submitted"\} 1\n/);
    assert.match(m, /seidroid_refusals_total\{route="POST \/allow",reason="deep_cap"\} 1\n/);
    assert.match(m, /seidroid_refusals_total\{route="POST \/publish",reason="deep_cap"\} 1\n/);
  } finally {
    s.close();
  }
});

test("parseDeepDailyCap accepts non-negative integers and refuses anything else", () => {
  assert.equal(parseDeepDailyCap("0"), 0);
  assert.equal(parseDeepDailyCap("10"), 10);
  for (const bad of ["", "-1", "1.5", "abc", "10 "]) assert.throws(() => parseDeepDailyCap(bad), /SEIDROID_DEEP_DAILY_CAP/);
});
