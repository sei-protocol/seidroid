import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { runCli } from "../src/cli.ts";
import type { GitHub } from "../src/github.ts";
import { guard } from "../src/job.ts";
import type { Claims } from "../src/oidc.ts";
import { handler, type Config, type Sessions } from "../src/server.ts";
import { DEFAULT_TICKET_TTL_SECONDS, hmacTicketSigner, MAX_TICKET_BYTES, rsaTicketSigner } from "../src/ticket.ts";
import { formatTriggerResult, parsePrArg, triggerExitCode, triggerReview, validateServiceUrl } from "../src/trigger.ts";
import { MARKER } from "../src/render.ts";

const HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);
const BASE_SHA = "c".repeat(40);
const WORKFLOW = "sei-protocol/seidroid/.github/workflows/review.yml";

const cfg = (over: Partial<Config> = {}): Config => ({
  owners: ["sei-protocol"],
  workflow: WORKFLOW,
  trunk: "main",
  team: "sei-protocol/eng",
  bots: ["allowed[bot]"],
  checkName: "Seidroid Review",
  deepDailyCap: 1,
  ...over,
});

function claims(over: Partial<Claims> = {}): Claims {
  return {
    jti: Math.random().toString(36).slice(2),
    exp: Math.floor(Date.now() / 1000) + 300,
    repository: "sei-protocol/seidroid",
    repository_owner: "sei-protocol",
    actor: "seidroid[bot]",
    event_name: "workflow_dispatch",
    ref: "refs/heads/main",
    sha: BASE_SHA,
    run_id: "55",
    run_attempt: "1",
    workflow_ref: "sei-protocol/seidroid/.github/workflows/seidroid.yml@refs/heads/main",
    job_workflow_ref: `${WORKFLOW}@refs/heads/main`,
    job_workflow_sha: BASE_SHA,
    ...over,
  };
}

function fakeUserClient(
  tokens: Record<string, { status: number; data: { login?: string; type?: string } }> = {
    "pat-alice": { status: 200, data: { login: "alice", type: "User" } },
  },
  opts: { repoStatus?: number; prStatus?: number } = {},
): (token: string) => GitHub {
  return (token: string): GitHub => ({
    async rest<T = unknown>(method: string, path: string): Promise<{ status: number; data: T }> {
      if (method === "GET" && path === "/user") {
        const res = tokens[token] ?? { status: 401, data: {} };
        return { status: res.status, data: res.data as T };
      }
      if (method === "GET" && /^\/repos\/[^/]+\/[^/]+$/i.test(path)) {
        const s = opts.repoStatus ?? 200;
        return { status: s, data: (s === 200 ? { full_name: "sei-protocol/seidroid" } : {}) as T };
      }
      if (method === "GET" && /^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/i.test(path)) {
        const s = opts.prStatus ?? 200;
        return { status: s, data: (s === 200 ? { number: Number(path.split("/").pop()) } : {}) as T };
      }
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> { return {} as T; },
  });
}

function fakeGitHub(over: {
  members?: string[];
  pull?: Record<string, unknown>;
  checks?: unknown[];
  reviews?: unknown[];
  runs?: unknown[];
  dispatchStatus?: number;
  dispatchBody?: unknown;
  dispatches?: { path: string; body: any }[];
} = {}): GitHub {
  const members = new Set(over.members ?? ["alice"]);
  const dispatches = over.dispatches ?? [];
  const pull = {
    state: "open",
    head: { sha: HEAD, repo: { id: 1 } },
    base: { sha: BASE_SHA, repo: { id: 1 } },
    user: { login: "alice" },
    labels: [],
    ...over.pull,
  };
  return {
    async rest<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
      if (method === "GET" && path.includes("/compare/") && path.endsWith("...main")) {
        return { status: 200, data: { status: "identical" } as T };
      }
      if (method === "GET" && /\/orgs\/[^/]+\/teams\/[^/]+\/memberships\//.test(path)) {
        const login = decodeURIComponent(path.split("/").pop()!);
        return members.has(login) ? { status: 200, data: { state: "active" } as T } : { status: 404, data: {} as T };
      }
      if (method === "GET" && path === "/repos/sei-protocol/seidroid") {
        return { status: 200, data: { default_branch: "main" } as T };
      }
      if (method === "GET" && path === "/repos/sei-protocol/seidroid/pulls/7") {
        return { status: 200, data: pull as T };
      }
      if (method === "GET" && path.startsWith(`/repos/sei-protocol/seidroid/commits/${HEAD}/check-runs`)) {
        return { status: 200, data: { check_runs: over.checks ?? [] } as T };
      }
      if (method === "GET" && path.startsWith("/repos/sei-protocol/seidroid/pulls/7/reviews")) {
        return { status: 200, data: (over.reviews ?? []) as T };
      }
      if (method === "GET" && path.startsWith("/repos/sei-protocol/seidroid/actions/workflows/")) {
        return { status: 200, data: { workflow_runs: over.runs ?? [] } as T };
      }
      if (method === "GET" && path.startsWith("/repos/sei-protocol/seidroid/actions/runs/")) {
        return { status: 200, data: { status: "in_progress", html_url: "https://github.com/sei-protocol/seidroid/actions/runs/999" } as T };
      }
      if (method === "POST" && path.endsWith("/dispatches")) {
        dispatches.push({ path, body });
        return {
          status: over.dispatchStatus ?? 200,
          data: (over.dispatchBody ?? { workflow_run_id: 999, html_url: "https://github.com/sei-protocol/seidroid/actions/runs/999" }) as T,
        };
      }
      if (method === "GET" && path.includes("/contents/REVIEW.md")) {
        return { status: 404, data: {} as T };
      }
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> {
      return {} as T;
    },
  };
}

async function start(h: (req: any, res: any) => Promise<void>): Promise<{ url: string; close: () => Promise<void> }> {
  const srv: Server = createServer((req, res) => void h(req, res));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((r) => srv.close(() => r())),
  };
}

test("ticket signers mint and verify RSA and HMAC tickets and reject tampering or expiry", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { privateKey: otherKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rsa = rsaTicketSigner(privateKey);
  const otherRsa = rsaTicketSigner(otherKey);
  const hmac = hmacTicketSigner(randomBytes(32));

  const payload = { id: "t1", repo: "sei-protocol/seidroid", pr: 7, head: HEAD, tier: "deep" as const, deepCapped: false, requester: "alice" };
  for (const signer of [rsa, hmac]) {
    const token = signer.sign(payload, { nowSeconds: 1000, ttlSeconds: 300 });
    const parsed = signer.verify(token, 1100);
    assert.equal(parsed.repo, "sei-protocol/seidroid");
    assert.equal(parsed.pr, 7);
    assert.equal(parsed.head, HEAD);
    assert.equal(parsed.tier, "deep");
    assert.equal(parsed.requester, "alice");
    assert.throws(() => signer.verify(token, 1301), /expired/);
    assert.throws(() => signer.verify(token, 900), /not yet valid/);
    const parts = token.split(".");
    const tampered = `${parts[0]}.${Buffer.from(JSON.stringify({ ...payload, tier: "standard", iat: 1000, exp: 1300 })).toString("base64url")}.${parts[2]}`;
    assert.throws(() => signer.verify(tampered, 1100), /bad ticket signature/);
  }
  const rsaTok = rsa.sign(payload, { nowSeconds: 1000 });
  assert.throws(() => otherRsa.verify(rsaTok, 1000), /bad ticket signature/);

  const botTok = rsa.sign({ ...payload, requester: "seidroid[bot]" }, { nowSeconds: 1000 });
  assert.throws(() => rsa.verify(botTok, 1000), /invalid ticket requester/);
});

test("POST /trigger enforces human team user auth, PR admission, dedupe, deep cap, and signed ticket dispatch", async () => {
  const tickets = hmacTicketSigner(randomBytes(32));
  const dispatches: { path: string; body: any }[] = [];
  let gh = fakeGitHub({ dispatches });
  let clock = Date.UTC(2026, 5, 1, 12, 0, 0);
  const tokens: Record<string, { status: number; data: { login?: string; type?: string } }> = {
    "pat-alice": { status: 200, data: { login: "alice", type: "User" } },
    "pat-mallory": { status: 200, data: { login: "mallory", type: "User" } },
    "pat-bot": { status: 200, data: { login: "allowed[bot]", type: "Bot" } },
    "inst-token": { status: 403, data: {} },
  };
  const srv = await start(
    handler(cfg({ deepDailyCap: 1 }), {
      verify: async () => claims(),
      github: async () => gh,
      bot: async () => "seidroid[bot]",
      userClient: fakeUserClient(tokens),
      tickets,
      publish: async () => ({ conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" }),
      now: () => clock,
    }),
  );

  const post = (token: string | undefined, body: object) =>
    fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });

  try {
    // Missing, invalid, installation, bot, non-team, disallowed owner
    assert.equal((await post(undefined, { repo: "sei-protocol/seidroid", pr: 7 })).status, 401);
    assert.equal((await post("bad", { repo: "sei-protocol/seidroid", pr: 7 })).status, 401);
    assert.equal((await post("inst-token", { repo: "sei-protocol/seidroid", pr: 7 })).status, 401);
    assert.equal((await post("pat-bot", { repo: "sei-protocol/seidroid", pr: 7 })).status, 403);
    assert.equal((await post("pat-mallory", { repo: "sei-protocol/seidroid", pr: 7 })).status, 403);
    assert.equal((await post("pat-alice", { repo: "other-org/repo", pr: 7 })).status, 403);

    // Fork, closed, head mismatch, skip label
    gh = fakeGitHub({ pull: { head: { sha: HEAD, repo: { id: 2 } } }, dispatches });
    assert.equal((await post("pat-alice", { repo: "sei-protocol/seidroid", pr: 7 })).status, 403);
    gh = fakeGitHub({ pull: { state: "closed" }, dispatches });
    assert.equal((await post("pat-alice", { repo: "sei-protocol/seidroid", pr: 7 })).status, 409);
    gh = fakeGitHub({ dispatches });
    assert.equal((await post("pat-alice", { repo: "sei-protocol/seidroid", pr: 7, head: OTHER_HEAD })).status, 409);
    gh = fakeGitHub({ pull: { labels: [{ name: "ai: skip-review" }] }, dispatches });
    assert.equal((await post("pat-alice", { repo: "sei-protocol/seidroid", pr: 7 })).status, 409);

    // Dedupe: already reviewed standard head skips standard, allows deep
    gh = fakeGitHub({
      checks: [{ name: "Seidroid Review", status: "completed", conclusion: "success", details_url: "https://github.com/sei-protocol/seidroid/actions/runs/10", app: { slug: "seidroid" }, output: { summary: "ok" }, pull_requests: [{ number: 7, base: { sha: BASE_SHA } }] }],
      dispatches,
    });
    const skippedRes = await (await post("pat-alice", { repo: "sei-protocol/seidroid", pr: 7, tier: "standard" })).json() as any;
    assert.equal(skippedRes.skipped, true);
    assert.equal(skippedRes.reason, "already_reviewed");
    assert.equal(dispatches.length, 0);

    // Failed dispatch (403 missing actions: write) returns 502 and releases the deep cap slot
    gh = fakeGitHub({ dispatchStatus: 403, dispatches });
    const failRes = await post("pat-alice", { repo: "sei-protocol/seidroid", pr: 7, tier: "deep" });
    assert.equal(failRes.status, 502);
    assert.match(((await failRes.json()) as any).error, /actions: write/);
    dispatches.length = 0;

    // Deep review succeeds on that head and consumes the daily cap of 1
    gh = fakeGitHub({
      checks: [{ name: "Seidroid Review", status: "completed", conclusion: "success", details_url: "https://github.com/sei-protocol/seidroid/actions/runs/10", app: { slug: "seidroid" }, output: { summary: "ok" }, pull_requests: [{ number: 7, base: { sha: BASE_SHA } }] }],
      dispatches,
    });
    const deepRes = await (await post("pat-alice", { repo: "sei-protocol/seidroid", pr: 7, tier: "deep", ask: "check auth" })).json() as any;
    assert.equal(deepRes.dispatched, true);
    assert.equal(deepRes.tier, "deep");
    assert.equal(deepRes.requester, "alice");
    assert.equal(deepRes.runUrl, "https://github.com/sei-protocol/seidroid/actions/runs/999");
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0]!.body.ref, "main");
    assert.equal(dispatches[0]!.body.inputs.ask, "check auth");
    const parsedTicket = tickets.verify(dispatches[0]!.body.inputs.ticket, Math.floor(clock / 1000));
    assert.equal(parsedTicket.requester, "alice");
    assert.equal(parsedTicket.tier, "deep");
    assert.equal(parsedTicket.head, HEAD);

    // Repeat on same head while in-flight is deduped
    const inFlightRes = await (await post("pat-alice", { repo: "sei-protocol/seidroid", pr: 7, tier: "deep" })).json() as any;
    assert.equal(inFlightRes.skipped, true);
    assert.equal(inFlightRes.reason, "in_flight");
    assert.equal(dispatches.length, 1);

    // New head on same day requesting deep is downgraded to standard by daily cap
    gh = fakeGitHub({ pull: { head: { sha: OTHER_HEAD, repo: { id: 1 } } }, dispatches });
    const cappedRes = await (await post("pat-alice", { repo: "sei-protocol/seidroid", pr: 7, tier: "deep" })).json() as any;
    assert.equal(cappedRes.dispatched, true);
    assert.equal(cappedRes.tier, "standard");
    assert.equal(cappedRes.deepCapped, true);
    assert.equal(cappedRes.deepCap, 1);
    const cappedTicket = tickets.verify(dispatches[1]!.body.inputs.ticket, Math.floor(clock / 1000));
    assert.equal(cappedTicket.tier, "standard");
    assert.equal(cappedTicket.deepCapped, true);
  } finally {
    await srv.close();
  }
});

test("workflow_dispatch requires a valid default-branch signed ticket on /allow, /publish, and /session", async () => {
  const tickets = hmacTicketSigner(randomBytes(32));
  const nowSec = Math.floor(Date.now() / 1000);
  const store = new Map<string, Buffer>();
  const sessions: Sessions = {
    async get(k) { return store.get(k); },
    async put(k, b) { store.set(k, b); },
  };
  let lastTarget: any;
  let activeClaims = claims();
  const srv = await start(
    handler(cfg({ deepDailyCap: 2 }), {
      verify: async () => ({ ...activeClaims, jti: Math.random().toString(36).slice(2) }),
      github: async () => fakeGitHub(),
      bot: async () => "seidroid[bot]",
      tickets,
      sessions,
      publish: async (_gh, target) => {
        lastTarget = target;
        return { conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" };
      },
    }),
  );

  const call = (path: string, body: object) =>
    fetch(`${srv.url}${path}`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const validTicket = tickets.sign({ id: "t-ok", repo: "sei-protocol/seidroid", pr: 7, head: HEAD, tier: "deep", deepCapped: false, requester: "alice", ask: "focus on locks" }, { nowSeconds: nowSec });
  const stdTicket = tickets.sign({ id: "t-std", repo: "sei-protocol/seidroid", pr: 7, head: HEAD, tier: "standard", deepCapped: true, requester: "alice" }, { nowSeconds: nowSec });
  const wrongPrTicket = tickets.sign({ id: "t-pr", repo: "sei-protocol/seidroid", pr: 8, head: HEAD, tier: "standard", deepCapped: false, requester: "alice" }, { nowSeconds: nowSec });
  const nonTeamTicket = tickets.sign({ id: "t-nt", repo: "sei-protocol/seidroid", pr: 7, head: HEAD, tier: "standard", deepCapped: false, requester: "mallory" }, { nowSeconds: nowSec });

  try {
    // Missing, forged, wrong-PR, non-team tickets all fail closed on /allow
    assert.equal((await call("/allow", { pr: 7 })).status, 403);
    assert.equal((await call("/allow", { pr: 7, ticket: "forged.ticket.sig" })).status, 403);
    assert.equal((await call("/allow", { pr: 7, ticket: wrongPrTicket })).status, 403);
    assert.equal((await call("/allow", { pr: 7, ticket: nonTeamTicket })).status, 403);

    // Non-default branch ref fails closed even with a valid ticket
    activeClaims = claims({ ref: "refs/heads/feature" });
    assert.equal((await call("/allow", { pr: 7, ticket: validTicket })).status, 403);
    activeClaims = claims({ ref: "refs/heads/main" });

    // Valid ticket passes /allow and returns ticket's tier/head/requester
    const allowRes = await call("/allow", { pr: 7, ticket: validTicket });
    assert.equal(allowRes.status, 200);
    const allowed = await allowRes.json() as any;
    assert.equal(allowed.actor, true);
    assert.equal(allowed.tier, "deep");
    assert.equal(allowed.head, HEAD);
    assert.equal(allowed.requester, "alice");
    assert.equal(allowed.ask, "focus on locks");

    // /publish rejects deep tier when ticket only authorized standard, and rejects wrong head
    const submission = { decision: "approve", summary: "Clean", diffLinesRead: 10, findings: [], preExisting: [], blockers: [], nonBlockers: [] };
    assert.equal((await call("/publish", { pr: 7, head: HEAD, tier: "deep", ticket: stdTicket, outcome: { submission } })).status, 403);
    assert.equal((await call("/publish", { pr: 7, head: OTHER_HEAD, tier: "deep", ticket: validTicket, outcome: { submission } })).status, 403);

    // /publish with valid ticket approves as alice even though claims.actor is seidroid[bot]
    const pubRes = await call("/publish", { pr: 7, head: HEAD, tier: "deep", approve: true, shadow: false, ticket: validTicket, outcome: { submission } });
    assert.equal(pubRes.status, 200);
    assert.equal(lastTarget.approve, true);
    assert.equal(lastTarget.tier, "deep");

    // /session rejects workflow_dispatch without ticket header, admits with valid X-Seidroid-Ticket header
    assert.equal((await fetch(`${srv.url}/session?pr=7&shadow=false`, { headers: { Authorization: "Bearer oidc" } })).status, 403);
    assert.equal((await fetch(`${srv.url}/session?pr=7&shadow=false`, { headers: { Authorization: "Bearer oidc", "X-Seidroid-Ticket": validTicket } })).status, 404);
  } finally {
    await srv.close();
  }
});

test("guard handles workflow_dispatch using the verified ticket response", async () => {
  const gh = fakeGitHub();
  const opts = { phrase: "@seidroid", skipLabel: "ai: skip-review", reReviewOnPush: false, allowedBots: [], shadow: false };
  const ev = {
    name: "workflow_dispatch",
    actor: "seidroid[bot]",
    payload: {
      repository: { full_name: "sei-protocol/seidroid" },
      inputs: { pr: "7", tier: "deep", ask: "forged unsigned ask", ticket: "hdr.pay.sig" },
    },
  };
  const gate = await guard(
    ev,
    opts,
    gh,
    async (pr, _c, _t, ticket) => {
      assert.equal(pr, 7);
      assert.equal(ticket, "hdr.pay.sig");
      return { actor: true, author: true, tier: "standard", head: HEAD, requester: "alice", ask: "focus on locks", deepCapped: true };
    },
    async () => false,
  );
  assert.equal(gate.run, true);
  assert.equal(gate.reply, false);
  assert.equal(gate.pr, 7);
  assert.equal(gate.head, HEAD);
  assert.equal(gate.tier, "standard");
  assert.equal(gate.deepCapped, true);
  assert.equal(gate.ask, "focus on locks");

  const unsignedAsk = await guard(
    ev,
    opts,
    gh,
    async () => ({ actor: true, author: true, tier: "standard", head: HEAD, requester: "alice" }),
    async () => false,
  );
  assert.equal(unsignedAsk.ask, "");

  const missingTicket = await guard(
    { ...ev, payload: { repository: { full_name: "sei-protocol/seidroid" }, inputs: { pr: "7" } } },
    opts,
    gh,
    async () => ({ actor: true, author: true }),
    async () => false,
  );
  assert.equal(missingTicket.run, false);
});

test("CLI and trigger client parse PR args, call POST /trigger, and poll with --wait", async () => {
  assert.deepEqual(parsePrArg("https://github.com/sei-protocol/seidroid/pull/42"), { repo: "sei-protocol/seidroid", pr: 42 });
  assert.deepEqual(parsePrArg("sei-protocol/seidroid#42"), { repo: "sei-protocol/seidroid", pr: 42 });
  assert.deepEqual(parsePrArg("42", "sei-protocol/seidroid"), { repo: "sei-protocol/seidroid", pr: 42 });

  let polls = 0;
  const fakeFetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/trigger")) {
      return new Response(JSON.stringify({
        dispatched: true,
        skipped: false,
        repo: "sei-protocol/seidroid",
        pr: 42,
        head: HEAD,
        tier: "deep",
        requester: "alice",
        runId: 123,
        runUrl: "https://github.com/sei-protocol/seidroid/actions/runs/123",
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    polls++;
    return new Response(JSON.stringify({
      status: polls >= 2 ? "completed" : "in_progress",
      conclusion: polls >= 2 ? "failure" : null,
      html_url: "https://github.com/sei-protocol/seidroid/actions/runs/123",
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const res = await triggerReview({
    repo: "sei-protocol/seidroid",
    pr: 42,
    deep: true,
    wait: true,
    token: "pat-alice",
    serviceUrl: "https://seidroid.example",
    pollIntervalMs: 1,
    fetch: fakeFetch,
  });
  assert.equal(res.status, "completed");
  assert.equal(res.conclusion, "failure");
  assert.equal(triggerExitCode(res), 2);
  assert.match(formatTriggerResult(res), /Dispatched deep review for sei-protocol\/seidroid#42/);

  let out = "";
  let err = "";
  const code = await runCli(
    ["review", "sei-protocol/seidroid#42", "--deep", "--ask", "check auth", "--json"],
    { stdout: (t) => (out += t), stderr: (t) => (err += t) },
    {
      triggerReview: async (o) => {
        assert.equal(o.repo, "sei-protocol/seidroid");
        assert.equal(o.pr, 42);
        assert.equal(o.deep, true);
        assert.equal(o.ask, "check auth");
        return { dispatched: true, skipped: false, repo: o.repo, pr: o.pr, head: HEAD, tier: "deep", runUrl: "https://github.com/sei-protocol/seidroid/actions/runs/123" };
      },
    },
  );
  assert.equal(code, 0);
  assert.equal(err, "");
  assert.equal(JSON.parse(out).runUrl, "https://github.com/sei-protocol/seidroid/actions/runs/123");
});

test("dispatch tickets are single-use per run, survive restarts in sessions, and stay out of workflow step env", async () => {
  const signer = hmacTicketSigner(randomBytes(32));
  const store = new Map<string, Buffer>();
  const sessions: Sessions = {
    get: async (k) => store.get(k),
    put: async (k, v) => { store.set(k, v); },
  };
  let nextClaims = claims({ run_id: "100", run_attempt: "1" });
  const makeServer = () => start(handler(cfg({ sessionPrefix: "review/dev" }), {
    verify: async () => ({ ...nextClaims, jti: Math.random().toString(36).slice(2) }),
    github: async () => fakeGitHub(),
    bot: async () => "seidroid[bot]",
    tickets: signer,
    sessions,
    publish: async () => ({ conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" }),
  }));

  const ticket = signer.sign({ id: "single-use-1", repo: "sei-protocol/seidroid", pr: 7, head: HEAD, tier: "standard", deepCapped: false, requester: "alice" });
  const srv1 = await makeServer();
  try {
    // Unbound ticket is refused on /session and /publish before /allow.
    const unboundSession = await fetch(`${srv1.url}/session?pr=7&mode=review`, {
      headers: { Authorization: "Bearer oidc", "X-Seidroid-Ticket": ticket },
    });
    assert.equal(unboundSession.status, 403);
    const unboundPublish = await fetch(`${srv1.url}/publish`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, head: HEAD, tier: "standard", ticket, outcome: { failure: "x" } }),
    });
    assert.equal(unboundPublish.status, 403);

    // First run binds the ticket at /allow and can use /session and /publish.
    const allow1 = await fetch(`${srv1.url}/allow`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, ticket }),
    });
    assert.equal(allow1.status, 200);
    assert.ok(store.has("review/dev/tickets/single-use-1"));

    const session1 = await fetch(`${srv1.url}/session?pr=7&mode=review`, {
      headers: { Authorization: "Bearer oidc", "X-Seidroid-Ticket": ticket },
    });
    assert.equal(session1.status, 404);
    const pub1 = await fetch(`${srv1.url}/publish`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, head: HEAD, tier: "standard", ticket, outcome: { failure: "x" } }),
    });
    assert.equal(pub1.status, 200);

    // Re-running a job within the same run_id (attempt 2) is allowed on /allow, /session, and /publish.
    nextClaims = claims({ run_id: "100", run_attempt: "2" });
    assert.equal((await fetch(`${srv1.url}/allow`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, ticket }),
    })).status, 200);
    assert.equal((await fetch(`${srv1.url}/session?pr=7&mode=review`, {
      headers: { Authorization: "Bearer oidc", "X-Seidroid-Ticket": ticket },
    })).status, 404);
    assert.equal((await fetch(`${srv1.url}/publish`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, head: HEAD, tier: "standard", ticket, outcome: { failure: "x" } }),
    })).status, 200);

    // A different run_id is rejected on /allow, /session, and /publish.
    nextClaims = claims({ run_id: "101", run_attempt: "1" });
    const rAllow = await fetch(`${srv1.url}/allow`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, ticket }),
    });
    assert.equal(rAllow.status, 403);
    const rSess = await fetch(`${srv1.url}/session?pr=7&mode=review`, {
      headers: { Authorization: "Bearer oidc", "X-Seidroid-Ticket": ticket },
    });
    assert.equal(rSess.status, 403);
    const rPub = await fetch(`${srv1.url}/publish`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, head: HEAD, tier: "standard", ticket, outcome: { failure: "x" } }),
    });
    assert.equal(rPub.status, 403);
  } finally {
    await srv1.close();
  }

  // After restart (fresh handler with same sessions store), replay from another run is still rejected.
  const srv2 = await makeServer();
  try {
    nextClaims = claims({ run_id: "200", run_attempt: "1" });
    const afterRestart = await fetch(`${srv2.url}/allow`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, ticket }),
    });
    assert.equal(afterRestart.status, 403);

    // Original run still matches its persisted binding.
    nextClaims = claims({ run_id: "100", run_attempt: "1" });
    const sameRun = await fetch(`${srv2.url}/publish`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, head: HEAD, tier: "standard", ticket, outcome: { failure: "x" } }),
    });
    assert.equal(sameRun.status, 200);
  } finally {
    await srv2.close();
  }

  // Workflow must not expose the ticket in step env, and guard masks it in Actions.
  const reviewYml = readFileSync(new URL("../.github/workflows/review.yml", import.meta.url), "utf8");
  assert.doesNotMatch(reviewYml, /SEIDROID_TICKET\s*:/);

  const prevActions = process.env.GITHUB_ACTIONS;
  let masked = "";
  const origWrite = process.stdout.write.bind(process.stdout);
  process.env.GITHUB_ACTIONS = "true";
  (process.stdout.write as any) = (chunk: string | Uint8Array) => {
    masked += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  try {
    await guard(
      {
        name: "workflow_dispatch",
        actor: "seidroid[bot]",
        payload: { repository: { full_name: "sei-protocol/seidroid" }, inputs: { pr: "7", ticket: "hdr.pay.sig" } },
      },
      { phrase: "@seidroid", skipLabel: "ai: skip-review", reReviewOnPush: false, allowedBots: [], shadow: false },
      fakeGitHub(),
      async () => ({ actor: true, author: true, tier: "standard", head: HEAD, requester: "alice" }),
      async () => false,
    );
  } finally {
    process.stdout.write = origWrite;
    if (prevActions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = prevActions;
  }
  assert.match(masked, /::add-mask::hdr\.pay\.sig/);
});

test("deep cap is charged per run and refuses a ticket already claimed by another run", async () => {
  const signer = hmacTicketSigner(randomBytes(32));
  let nextClaims = claims({ run_id: "300", run_attempt: "1" });
  const dispatches: { path: string; body: any }[] = [];
  const srv = await start(handler(cfg({ deepDailyCap: 1 }), {
    verify: async () => ({ ...nextClaims, jti: Math.random().toString(36).slice(2) }),
    github: async () => fakeGitHub({ dispatches }),
    bot: async () => "seidroid[bot]",
    tickets: signer,
    userClient: fakeUserClient(),
    publish: async () => ({ conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" }),
  }));
  try {
    // Trigger reserves the single deep slot and mints a deep ticket.
    const trig = await fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7, tier: "deep" }),
    });
    assert.equal(trig.status, 200);
    const ticket1 = dispatches[0]!.body.inputs.ticket as string;

    // Run 300:1 takes over the reservation at /allow and publishes deep.
    const a1 = await fetch(`${srv.url}/allow`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, ticket: ticket1 }),
    });
    assert.equal(a1.status, 200);
    assert.equal((await a1.json() as any).tier, "deep");

    const p1 = await fetch(`${srv.url}/publish`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, head: HEAD, tier: "deep", ticket: ticket1, outcome: { failure: "x" } }),
    });
    assert.equal(p1.status, 200);

    // Re-running attempt 2 of the same run_id 300 stays admitted as deep without double-charging the cap.
    nextClaims = claims({ run_id: "300", run_attempt: "2" });
    const a1Retry = await fetch(`${srv.url}/allow`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, ticket: ticket1 }),
    });
    assert.equal(a1Retry.status, 200);
    assert.equal((await a1Retry.json() as any).tier, "deep");

    // Run 301:1 replaying ticket1 is rejected (403), not admitted as deep.
    nextClaims = claims({ run_id: "301", run_attempt: "1" });
    const replay = await fetch(`${srv.url}/allow`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, ticket: ticket1 }),
    });
    assert.equal(replay.status, 403);

    // A second distinct deep ticket on run 302:1 is downgraded because run 300:1 consumed the cap.
    const ticket2 = signer.sign({ id: "deep-2", repo: "sei-protocol/seidroid", pr: 7, head: HEAD, tier: "deep", deepCapped: false, requester: "alice" });
    nextClaims = claims({ run_id: "302", run_attempt: "1" });
    const a2 = await fetch(`${srv.url}/allow`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, ticket: ticket2 }),
    });
    assert.equal(a2.status, 200);
    const a2Body = (await a2.json()) as any;
    assert.equal(a2Body.tier, "standard");
    assert.equal(a2Body.deepCapped, true);
  } finally {
    await srv.close();
  }
});

test("POST /trigger reserves in-flight synchronously, clears on failure, never guesses runId, queries pull_request runs, canonicalizes repo, and echoes actual tier", async () => {
  const signer = hmacTicketSigner(randomBytes(32));
  const dispatches: { path: string; body: any }[] = [];
  const runQueries: string[] = [];
  let releaseChecks!: () => void;
  let checksGate = new Promise<void>((r) => { releaseChecks = r; });
  let failDispatch = false;
  let dispatchReturnRunDetails = false;
  let checks: unknown[] = [];

  const gh: GitHub = {
    async rest<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
      if (method === "GET" && /\/orgs\/[^/]+\/teams\/[^/]+\/memberships\//.test(path)) {
        return { status: 200, data: { state: "active" } as T };
      }
      if (method === "GET" && /^\/repos\/[^/]+\/[^/]+$/i.test(path)) {
        return { status: 200, data: { default_branch: "main", full_name: "sei-protocol/seidroid" } as T };
      }
      if (method === "GET" && /\/pulls\/7$/i.test(path)) {
        return {
          status: 200,
          data: { state: "open", head: { sha: HEAD, repo: { id: 1 } }, base: { sha: BASE_SHA, repo: { id: 1 } }, user: { login: "alice" }, labels: [] } as T,
        };
      }
      if (method === "GET" && path.includes("/check-runs")) {
        await checksGate;
        return { status: 200, data: { check_runs: checks } as T };
      }
      if (method === "GET" && path.includes("/actions/workflows/")) {
        runQueries.push(path);
        return {
          status: 200,
          data: {
            workflow_runs: [{ id: 888, status: "in_progress", head_sha: BASE_SHA, created_at: new Date().toISOString(), html_url: "https://github.com/sei-protocol/seidroid/actions/runs/888" }],
          } as T,
        };
      }
      if (method === "POST" && path.endsWith("/dispatches")) {
        if (failDispatch) return { status: 500, data: {} as T };
        dispatches.push({ path, body });
        return {
          status: dispatchReturnRunDetails ? 200 : 204,
          data: (dispatchReturnRunDetails ? { workflow_run_id: 777, html_url: "https://github.com/sei-protocol/seidroid/actions/runs/777" } : {}) as T,
        };
      }
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> { return {} as T; },
  };

  const srv = await start(handler(cfg({ deepDailyCap: 2 }), {
    verify: async () => claims(),
    github: async () => gh,
    bot: async () => "seidroid[bot]",
    tickets: signer,
    userClient: fakeUserClient(),
    publish: async () => ({ conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" }),
  }));

  try {
    // 1. Concurrent overlapping requests: synchronous reservation ensures only one dispatches,
    //    and canonicalization of SEI-PROTOCOL/SEIDROID matches sei-protocol/seidroid.
    const req1 = fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/SEIDROID", pr: 7 }),
    });
    const req2 = fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7 }),
    });
    await new Promise((r) => setTimeout(r, 20));
    releaseChecks();
    const [r1, r2] = await Promise.all([req1, req2]);
    const [b1, b2] = (await Promise.all([r1.json(), r2.json()])) as any[];
    assert.equal(dispatches.length, 1);
    const dispatched = b1.dispatched ? b1 : b2;
    const skipped = b1.dispatched ? b2 : b1;
    assert.equal(dispatched.repo, "sei-protocol/seidroid");
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, "in_flight");
    // 2. When dispatch returns 204 without workflow_run_id, never guess an uncorrelated runId.
    assert.equal(dispatched.runId, undefined);
    assert.equal(dispatched.runUrl, undefined);
    // 3. Minted ticket uses canonical repo and TTL >= 3h (covers queueing + 60m timeout).
    const parsedTicket = signer.verify(dispatches[0]!.body.inputs.ticket);
    assert.equal(parsedTicket.repo, "sei-protocol/seidroid");
    assert.ok(parsedTicket.exp - parsedTicket.iat >= 3 * 3600);
    assert.ok(DEFAULT_TICKET_TTL_SECONDS >= 3 * 3600);
    // 4. Workflow runs query targets pull_request events explicitly.
    assert.ok(runQueries.some((q) => q.includes("event=pull_request")));
  } finally {
    await srv.close();
  }

  // 5. Failed dispatch clears the synchronous in-flight reservation so a retry succeeds.
  checksGate = Promise.resolve();
  failDispatch = true;
  dispatchReturnRunDetails = true;
  const srv2 = await start(handler(cfg(), {
    verify: async () => claims(),
    github: async () => gh,
    bot: async () => "seidroid[bot]",
    tickets: signer,
    userClient: fakeUserClient(),
    publish: async () => ({ conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" }),
  }));
  try {
    const failed = await fetch(`${srv2.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7 }),
    });
    assert.equal(failed.status, 502);

    failDispatch = false;
    const retried = await fetch(`${srv2.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7 }),
    });
    assert.equal(retried.status, 200);
    assert.equal((await retried.json() as any).dispatched, true);
  } finally {
    await srv2.close();
  }

  // 6. Skip response echoes the tier actually running on the check run, not the requested tier.
  checks = [{ name: "Seidroid Review", status: "in_progress", app: { slug: "seidroid" }, details_url: "https://github.com/sei-protocol/seidroid/actions/runs/555", output: { summary: "Standard review" } }];
  const srv3 = await start(handler(cfg(), {
    verify: async () => claims(),
    github: async () => gh,
    bot: async () => "seidroid[bot]",
    tickets: signer,
    userClient: fakeUserClient(),
    publish: async () => ({ conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" }),
  }));
  try {
    const skipDeep = await fetch(`${srv3.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7, tier: "deep" }),
    });
    assert.equal(skipDeep.status, 200);
    const skipBody = (await skipDeep.json()) as any;
    assert.equal(skipBody.reason, "in_flight");
    assert.equal(skipBody.tier, "standard");

    checks = [{ name: "Seidroid Review", status: "in_progress", app: { slug: "seidroid" }, details_url: "https://github.com/sei-protocol/seidroid/actions/runs/556", output: { summary: "**Deep review** in progress" } }];
    const skipStd = await fetch(`${srv3.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7, tier: "standard" }),
    });
    assert.equal(skipStd.status, 200);
    assert.equal((await skipStd.json() as any).tier, "deep");
  } finally {
    await srv3.close();
  }
});

test("triggerReview --wait fails non-zero when no runId is returned, but allows already_reviewed", async () => {
  await assert.rejects(
    triggerReview({
      repo: "sei-protocol/seidroid",
      pr: 42,
      wait: true,
      token: "pat-alice",
      serviceUrl: "https://seidroid.example",
      fetch: async () => new Response(JSON.stringify({
        dispatched: true,
        skipped: false,
        repo: "sei-protocol/seidroid",
        pr: 42,
        head: HEAD,
        tier: "standard",
      }), { status: 200, headers: { "Content-Type": "application/json" } }),
    }),
    /workflow run ID/,
  );

  const already = await triggerReview({
    repo: "sei-protocol/seidroid",
    pr: 42,
    wait: true,
    token: "pat-alice",
    serviceUrl: "https://seidroid.example",
    fetch: async () => new Response(JSON.stringify({
      dispatched: false,
      skipped: true,
      reason: "already_reviewed",
      repo: "sei-protocol/seidroid",
      pr: 42,
      head: HEAD,
      tier: "standard",
    }), { status: 200, headers: { "Content-Type": "application/json" } }),
  });
  assert.equal(already.reason, "already_reviewed");
  assert.equal(triggerExitCode(already), 0);
});

test("POST /trigger fails closed when caller token cannot read target repo or PR, without using App permissions", async () => {
  const signer = hmacTicketSigner(randomBytes(32));
  let appCalls = 0;

  for (const [label, opts] of [
    ["repo 403", { repoStatus: 403, prStatus: 200 }],
    ["repo 404", { repoStatus: 404, prStatus: 200 }],
    ["pr 403", { repoStatus: 200, prStatus: 403 }],
    ["pr 404", { repoStatus: 200, prStatus: 404 }],
  ] as const) {
    appCalls = 0;
    const srv = await start(handler(cfg(), {
      verify: async () => claims(),
      github: async () => { appCalls++; return fakeGitHub(); },
      bot: async () => "seidroid[bot]",
      tickets: signer,
      userClient: fakeUserClient(undefined, opts),
      publish: async () => ({ conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" }),
    }));
    try {
      const res = await fetch(`${srv.url}/trigger`, {
        method: "POST",
        headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
        body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7 }),
      });
      assert.equal(res.status, 403, label);
      assert.equal(appCalls, 0, `${label}: App token must not be used when caller token lacks access`);
    } finally {
      await srv.close();
    }
  }
});

test("POST /trigger keeps 204 pending in-flight entry past 60s until bound at /allow or ticket expires", async () => {
  const signer = hmacTicketSigner(randomBytes(32));
  const dispatches: { path: string; body: any }[] = [];
  let clock = Date.UTC(2026, 5, 1, 12, 0, 0);
  let runStatus = "in_progress";
  const gh: GitHub = {
    async rest<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
      if (method === "GET" && path.includes("/compare/") && path.endsWith("...main")) return { status: 200, data: { status: "identical" } as T };
      if (method === "GET" && /\/orgs\/[^/]+\/teams\/[^/]+\/memberships\//.test(path)) return { status: 200, data: { state: "active" } as T };
      if (method === "GET" && path === "/repos/sei-protocol/seidroid") return { status: 200, data: { default_branch: "main", full_name: "sei-protocol/seidroid" } as T };
      if (method === "GET" && path === "/repos/sei-protocol/seidroid/pulls/7") {
        return { status: 200, data: { state: "open", head: { sha: HEAD, repo: { id: 1 } }, base: { sha: BASE_SHA, repo: { id: 1 } }, user: { login: "alice" }, labels: [] } as T };
      }
      if (method === "GET" && path.includes("/check-runs")) return { status: 200, data: { check_runs: [] } as T };
      if (method === "GET" && path.includes("/reviews")) return { status: 200, data: [] as T };
      if (method === "GET" && path.includes("/actions/workflows/")) return { status: 200, data: { workflow_runs: [] } as T };
      if (method === "GET" && path === "/repos/sei-protocol/seidroid/actions/runs/555") {
        return { status: 200, data: { status: runStatus, html_url: "https://github.com/sei-protocol/seidroid/actions/runs/555" } as T };
      }
      if (method === "POST" && path.endsWith("/dispatches")) {
        dispatches.push({ path, body });
        return { status: 204, data: {} as T };
      }
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> { return {} as T; },
  };
  const srv = await start(handler(cfg({ ticketTtlSeconds: 600 }), {
    verify: async () => claims({ run_id: "555", run_attempt: "1" }),
    github: async () => gh,
    bot: async () => "seidroid[bot]",
    tickets: signer,
    userClient: fakeUserClient(),
    publish: async () => ({ conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" }),
    now: () => clock,
  }));
  try {
    const r1 = await (await fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7 }),
    })).json() as any;
    assert.equal(r1.dispatched, true);
    assert.equal(r1.runId, undefined);
    const ticket = dispatches[0]!.body.inputs.ticket as string;

    // 5 minutes later (past the old 60s grace window, still before 10m ticket expiry): still deduped!
    clock += 5 * 60_000;
    const r2 = await (await fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7 }),
    })).json() as any;
    assert.equal(r2.skipped, true);
    assert.equal(r2.reason, "in_flight");
    assert.equal(dispatches.length, 1);

    // Once /allow binds the ticket to run 555, /trigger reports runId 555 while active and dispatches again once completed.
    assert.equal((await fetch(`${srv.url}/allow`, {
      method: "POST",
      headers: { Authorization: "Bearer oidc", "Content-Type": "application/json" },
      body: JSON.stringify({ pr: 7, ticket }),
    })).status, 200);
    const r3 = await (await fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7 }),
    })).json() as any;
    assert.equal(r3.skipped, true);
    assert.equal(r3.runId, 555);

    runStatus = "completed";
    const r4 = await (await fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7 }),
    })).json() as any;
    assert.equal(r4.dispatched, true);
    assert.equal(dispatches.length, 2);
  } finally {
    await srv.close();
  }
});

test("deep->standard downgrade re-checks completed standard review and skips without dispatching", async () => {
  const signer = hmacTicketSigner(randomBytes(32));
  const dispatches: { path: string; body: any }[] = [];
  const gh = fakeGitHub({
    reviews: [{ user: { login: "seidroid[bot]" }, commit_id: HEAD, body: `${MARKER.verdict}\nLooks good.`, html_url: "https://github.com/sei-protocol/seidroid/pull/7#pullrequestreview-1" }],
    dispatches,
  });
  const srv = await start(handler(cfg({ deepDailyCap: 0 }), {
    verify: async () => claims(),
    github: async () => gh,
    bot: async () => "seidroid[bot]",
    tickets: signer,
    userClient: fakeUserClient(),
    publish: async () => ({ conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" }),
  }));
  try {
    const res = await fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7, tier: "deep" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.dispatched, false);
    assert.equal(body.skipped, true);
    assert.equal(body.reason, "already_reviewed");
    assert.equal(body.tier, "standard");
    assert.equal(body.deepCapped, true);
    assert.equal(dispatches.length, 0);
  } finally {
    await srv.close();
  }
});

test("completed-review dedupe is keyed by PR+base+head, not head SHA alone", async () => {
  const signer = hmacTicketSigner(randomBytes(32));
  const dispatches: { path: string; body: any }[] = [];
  const OTHER_BASE = "d".repeat(40);
  const gh: GitHub = {
    async rest<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
      if (method === "GET" && /\/orgs\/[^/]+\/teams\/[^/]+\/memberships\//.test(path)) return { status: 200, data: { state: "active" } as T };
      if (method === "GET" && path === "/repos/sei-protocol/seidroid") return { status: 200, data: { default_branch: "main", full_name: "sei-protocol/seidroid" } as T };
      if (method === "GET" && path === "/repos/sei-protocol/seidroid/pulls/7") {
        return { status: 200, data: { state: "open", head: { sha: HEAD, repo: { id: 1 } }, base: { sha: BASE_SHA, repo: { id: 1 } }, user: { login: "alice" }, labels: [] } as T };
      }
      if (method === "GET" && path === "/repos/sei-protocol/seidroid/pulls/8") {
        return { status: 200, data: { state: "open", head: { sha: HEAD, repo: { id: 1 } }, base: { sha: OTHER_BASE, repo: { id: 1 } }, user: { login: "alice" }, labels: [] } as T };
      }
      if (method === "GET" && path.includes("/check-runs")) {
        return {
          status: 200,
          data: {
            check_runs: [{
              name: "Seidroid Review",
              status: "completed",
              conclusion: "success",
              app: { slug: "seidroid" },
              details_url: "https://github.com/sei-protocol/seidroid/actions/runs/10",
              output: { summary: "ok" },
              pull_requests: [{ number: 7, base: { sha: BASE_SHA } }],
            }],
          } as T,
        };
      }
      if (method === "GET" && path.startsWith("/repos/sei-protocol/seidroid/pulls/7/reviews")) {
        return { status: 200, data: [{ user: { login: "seidroid[bot]" }, commit_id: HEAD, body: `${MARKER.verdict}\nok` }] as T };
      }
      if (method === "GET" && path.startsWith("/repos/sei-protocol/seidroid/pulls/8/reviews")) {
        return { status: 200, data: [] as T };
      }
      if (method === "GET" && path.includes("/actions/workflows/")) return { status: 200, data: { workflow_runs: [] } as T };
      if (method === "POST" && path.endsWith("/dispatches")) {
        dispatches.push({ path, body });
        return { status: 200, data: { workflow_run_id: 808, html_url: "https://github.com/sei-protocol/seidroid/actions/runs/808" } as T };
      }
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> { return {} as T; },
  };
  const srv = await start(handler(cfg(), {
    verify: async () => claims(),
    github: async () => gh,
    bot: async () => "seidroid[bot]",
    tickets: signer,
    userClient: fakeUserClient(),
    publish: async () => ({ conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" }),
  }));
  try {
    // PR #7 (already reviewed) skips.
    const r7 = await (await fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7 }),
    })).json() as any;
    assert.equal(r7.reason, "already_reviewed");
    assert.equal(dispatches.length, 0);

    // PR #8 (same head SHA against a different base branch) is NOT skipped.
    const r8 = await (await fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 8 }),
    })).json() as any;
    assert.equal(r8.dispatched, true);
    assert.equal(dispatches.length, 1);
  } finally {
    await srv.close();
  }
});

test("guard rejects malformed/newline tickets before emitting ::add-mask::, multi-byte ask stays under header limit, and triggerReview requires https except loopback", async () => {
  // 1. Malformed ticket with embedded newline must not emit ::add-mask::
  const prevActions = process.env.GITHUB_ACTIONS;
  let out = "";
  const origWrite = process.stdout.write.bind(process.stdout);
  process.env.GITHUB_ACTIONS = "true";
  (process.stdout.write as any) = (chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  };
  try {
    const gate = await guard(
      {
        name: "workflow_dispatch",
        actor: "seidroid[bot]",
        payload: { repository: { full_name: "sei-protocol/seidroid" }, inputs: { pr: "7", ticket: "bad\n::set-output::injected" } },
      },
      { phrase: "@seidroid", skipLabel: "ai: skip-review", reReviewOnPush: false, allowedBots: [], shadow: false },
      fakeGitHub(),
      async () => ({ actor: true, author: true, tier: "standard", head: HEAD, requester: "alice" }),
      async () => false,
    );
    assert.equal(gate.run, false);
    assert.match(gate.reason, /malformed/);
  } finally {
    process.stdout.write = origWrite;
    if (prevActions === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = prevActions;
  }
  assert.equal(out, "");

  // 2. 4000-char multi-byte UTF-8 ask is bounded so signed ticket stays <= MAX_TICKET_BYTES (well under 16 KiB header limit)
  const signer = hmacTicketSigner(randomBytes(32));
  const dispatches: { path: string; body: any }[] = [];
  const srv = await start(handler(cfg(), {
    verify: async () => claims(),
    github: async () => fakeGitHub({ dispatches }),
    bot: async () => "seidroid[bot]",
    tickets: signer,
    userClient: fakeUserClient(),
    publish: async () => ({ conclusion: "success", title: "Clean", inline: 0, file: 0, replied: 0, unplaced: 0, resolved: [], dismissed: 0, moved: "", checkUrl: "" }),
  }));
  try {
    const bigAsk = "🔥".repeat(4000); // 16,000 UTF-8 bytes
    const res = await fetch(`${srv.url}/trigger`, {
      method: "POST",
      headers: { Authorization: "Bearer pat-alice", "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "sei-protocol/seidroid", pr: 7, ask: bigAsk }),
    });
    assert.equal(res.status, 200);
    const tok = dispatches[0]!.body.inputs.ticket as string;
    assert.ok(tok.length <= MAX_TICKET_BYTES, `ticket length ${tok.length} must be <= ${MAX_TICKET_BYTES}`);
    const parsed = signer.verify(tok);
    assert.ok(Buffer.byteLength(parsed.ask ?? "", "utf8") <= 4000);
  } finally {
    await srv.close();
  }

  // 3. validateServiceUrl rejects non-loopback http:// and allows https:// and loopback http://
  assert.throws(() => validateServiceUrl("http://seidroid.example"), /https/);
  assert.throws(() => validateServiceUrl("ftp://seidroid.example"), /https/);
  assert.equal(validateServiceUrl("https://seidroid.example/"), "https://seidroid.example");
  assert.equal(validateServiceUrl("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
  assert.equal(validateServiceUrl("http://localhost:8080"), "http://localhost:8080");
  await assert.rejects(
    triggerReview({ repo: "sei-protocol/seidroid", pr: 7, token: "pat-alice", serviceUrl: "http://seidroid.example" }),
    /https/,
  );
});
