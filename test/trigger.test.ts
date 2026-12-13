import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { runCli } from "../src/cli.ts";
import type { GitHub } from "../src/github.ts";
import { guard } from "../src/job.ts";
import type { Claims } from "../src/oidc.ts";
import { handler, type Config, type Sessions } from "../src/server.ts";
import { hmacTicketSigner, rsaTicketSigner } from "../src/ticket.ts";
import { formatTriggerResult, parsePrArg, triggerExitCode, triggerReview } from "../src/trigger.ts";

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

function fakeGitHub(over: {
  members?: string[];
  pull?: Record<string, unknown>;
  checks?: unknown[];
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
      user: async (t) => tokens[t] ?? { status: 401, data: {} },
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
      checks: [{ name: "Seidroid Review", status: "completed", conclusion: "success", details_url: "https://github.com/sei-protocol/seidroid/actions/runs/10", app: { slug: "seidroid" }, output: { summary: "ok" } }],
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
      checks: [{ name: "Seidroid Review", status: "completed", conclusion: "success", details_url: "https://github.com/sei-protocol/seidroid/actions/runs/10", app: { slug: "seidroid" }, output: { summary: "ok" } }],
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
      inputs: { pr: "7", tier: "deep", ask: "forged unsigned ask", ticket: "signed-ticket" },
    },
  };
  const gate = await guard(
    ev,
    opts,
    gh,
    async (pr, _c, _t, ticket) => {
      assert.equal(pr, 7);
      assert.equal(ticket, "signed-ticket");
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
