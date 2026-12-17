import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { runCli } from "../src/cli.ts";
import type { GitHub } from "../src/github.ts";
import { buildLocalPatch, DEFAULT_LOCAL_WAIT_TIMEOUT_MS, formatLocalReview, localExitCode, runLocalReview } from "../src/local.ts";
import { LOCAL_STUCK_JOB_MS, memoryLocalStore, s3LocalStore, type LocalStore } from "../src/local-store.ts";
import type { Claims } from "../src/oidc.ts";
import { handler, type Config, type Deps } from "../src/server.ts";
import { hmacTicketSigner, rsaTicketSigner } from "../src/ticket.ts";

const BASE_SHA = "1111111111111111111111111111111111111111";
const WORKFLOW_SHA = "2222222222222222222222222222222222222222";
const LOCAL_WORKFLOW = "sei-protocol/seidroid/.github/workflows/local-review.yml";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeTempRepo(): { dir: string; origin: string; baseSha: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(os.tmpdir(), "seidroid-local-test-"));
  const origin = path.join(root, "origin.git");
  const dir = path.join(root, "work");
  execFileSync("git", ["init", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", origin, dir]);
  git(dir, ["remote", "set-url", "origin", "https://github.com/sei-protocol/seidroid.git"]);
  writeFileSync(path.join(dir, "a.txt"), "hello\n");
  git(dir, ["add", "a.txt"]);
  git(dir, ["commit", "-m", "initial"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["update-ref", "refs/remotes/origin/main", baseSha]);
  git(dir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  return { dir, origin, baseSha, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("buildLocalPatch includes local commits, uncommitted changes, untracked files, and binary files", () => {
  const { dir, baseSha, cleanup } = makeTempRepo();
  try {
    // Local commit
    writeFileSync(path.join(dir, "committed.txt"), "from commit\n");
    git(dir, ["add", "committed.txt"]);
    git(dir, ["commit", "-m", "local commit"]);
    // Uncommitted tracked modification
    writeFileSync(path.join(dir, "a.txt"), "hello world\n");
    // Untracked text file
    writeFileSync(path.join(dir, "untracked.txt"), "new untracked\n");
    // Untracked binary file with null bytes
    const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
    writeFileSync(path.join(dir, "icon.bin"), bin);

    const built = buildLocalPatch({ cwd: dir });
    assert.equal(built.repo, "sei-protocol/seidroid");
    assert.equal(built.base, baseSha);
    const text = built.patch.toString("utf8");
    assert.match(text, /committed\.txt/);
    assert.match(text, /a\.txt/);
    assert.match(text, /untracked\.txt/);
    assert.match(text, /icon\.bin/);
    assert.match(text, /GIT binary patch/);

    // Verify the patch applies cleanly onto a fresh checkout at baseSha
    const checkDir = mkdtempSync(path.join(os.tmpdir(), "seidroid-apply-"));
    try {
      git(checkDir, ["init"]);
      writeFileSync(path.join(checkDir, "a.txt"), "hello\n");
      git(checkDir, ["add", "a.txt"]);
      git(checkDir, ["commit", "-m", "base"]);
      const patchFile = path.join(checkDir, "p.patch");
      writeFileSync(patchFile, built.patch);
      git(checkDir, ["apply", "--binary", "--check", patchFile]);
    } finally {
      rmSync(checkDir, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

test("buildLocalPatch --staged captures only staged changes and rejects unpushed HEAD", () => {
  const { dir, baseSha, cleanup } = makeTempRepo();
  try {
    writeFileSync(path.join(dir, "staged.txt"), "staged\n");
    writeFileSync(path.join(dir, "unstaged.txt"), "unstaged\n");
    git(dir, ["add", "staged.txt"]);

    const built = buildLocalPatch({ cwd: dir, staged: true });
    assert.equal(built.base, baseSha);
    const text = built.patch.toString("utf8");
    assert.match(text, /staged\.txt/);
    assert.doesNotMatch(text, /unstaged\.txt/);

    // Once committed locally without being on origin, --staged must fail clearly
    git(dir, ["commit", "-m", "unpushed"]);
    writeFileSync(path.join(dir, "a.txt"), "more\n");
    git(dir, ["add", "a.txt"]);
    assert.throws(() => buildLocalPatch({ cwd: dir, staged: true }), /HEAD to exist on origin/);
  } finally {
    cleanup();
  }
});

test("buildLocalPatch fails clearly on missing origin default branch, empty diff, and oversized patch", () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    assert.throws(() => buildLocalPatch({ cwd: dir }), /no local changes/);

    writeFileSync(path.join(dir, "big.txt"), "x".repeat(2048));
    assert.throws(() => buildLocalPatch({ cwd: dir, maxPatchBytes: 512 }), /exceeding the .* limit/);

    git(dir, ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
    git(dir, ["update-ref", "-d", "refs/remotes/origin/main"]);
    assert.throws(() => buildLocalPatch({ cwd: dir }), /origin default branch not found/);
  } finally {
    cleanup();
  }
});

test("local tickets bind {id, repo, base, patchSha256, tier, requester} and cannot cross-replay with trigger tickets", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const signers = [rsaTicketSigner(privateKey), hmacTicketSigner("a".repeat(32))];
  const hash = createHash("sha256").update("diff").digest("hex");
  for (const s of signers) {
    const localTok = s.signLocal({ id: "loc-1", repo: "sei-protocol/seidroid", base: BASE_SHA, patchSha256: hash, tier: "deep", deepCapped: false, requester: "alice" }, { nowSeconds: 1000, ttlSeconds: 60 });
    const parsed = s.verifyLocal(localTok, 1010);
    assert.equal(parsed.id, "loc-1");
    assert.equal(parsed.patchSha256, hash);
    assert.equal(parsed.tier, "deep");
    assert.throws(() => s.verify(localTok, 1010), /unexpected ticket header/);
    assert.throws(() => s.verifyLocal(localTok, 1061), /expired/);

    const prTok = s.sign({ id: "pr-1", repo: "sei-protocol/seidroid", pr: 7, head: BASE_SHA, tier: "standard", deepCapped: false, requester: "alice" }, { nowSeconds: 1000, ttlSeconds: 60 });
    assert.throws(() => s.verifyLocal(prTok, 1010), /unexpected ticket header/);
  }
});

test("s3LocalStore uses review/<env>/local/<id>/ prefix and deletes patches", async () => {
  const objects = new Map<string, Buffer>();
  const fakeS3 = {
    async send(cmd: any) {
      const name = cmd.constructor.name;
      const key = cmd.input.Key as string;
      if (name === "PutObjectCommand") {
        objects.set(key, Buffer.isBuffer(cmd.input.Body) ? cmd.input.Body : Buffer.from(cmd.input.Body));
        return {};
      }
      if (name === "GetObjectCommand") {
        const val = objects.get(key);
        if (!val) throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
        return { Body: { transformToByteArray: async () => new Uint8Array(val) } };
      }
      if (name === "DeleteObjectCommand") {
        objects.delete(key);
        return {};
      }
      throw new Error(`unexpected command ${name}`);
    },
  };
  const store = s3LocalStore("seidroid", "review/dev", fakeS3);
  await store.putPatch("abc-12345", Buffer.from("patch-data"));
  assert.ok(objects.has("review/dev/local/abc-12345/patch"));
  assert.equal((await store.getPatch("abc-12345"))?.toString("utf8"), "patch-data");
  await store.deletePatch("abc-12345");
  assert.equal(await store.getPatch("abc-12345"), undefined);
});

async function call(
  serve: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  method: string,
  url: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  const raw = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body)) : Buffer.alloc(0);
  const req = Readable.from(raw.length ? [raw] : []) as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = {
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    ...(raw.length ? { "content-length": String(raw.length) } : {}),
  };
  let status = 200;
  let out = "";
  const res = {
    writeHead(s: number) {
      status = s;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk) out += chunk.toString();
    },
  } as unknown as ServerResponse;
  await serve(req, res);
  try {
    return { status, body: JSON.parse(out) };
  } catch {
    return { status, body: out };
  }
}

test("POST /local, GET /local, POST /local/patch, and POST /local/result enforce auth, deep cap, requester isolation, ticket binding, patch deletion, and no GitHub publishing", async () => {
  const signer = hmacTicketSigner("k".repeat(32));
  const localStore = memoryLocalStore();
  let published = false;
  const dispatches: { url: string; body: any }[] = [];
  let dispatchFail = false;

  const teamMembers = new Set(["alice", "bob"]);
  const makeGh = (): GitHub => ({
    async rest<T>(method: string, p: string, body?: unknown): Promise<{ status: number; data: T }> {
      if (method === "GET" && p.startsWith("/orgs/sei-protocol/teams/eng/memberships/")) {
        const who = decodeURIComponent(p.split("/").pop()!);
        return { status: teamMembers.has(who) ? 200 : 404, data: (teamMembers.has(who) ? { state: "active" } : {}) as T };
      }
      if (method === "GET" && p === `/repos/sei-protocol/seidroid/commits/${BASE_SHA}`) {
        return { status: 200, data: { sha: BASE_SHA } as T };
      }
      if (method === "GET" && p.startsWith("/repos/sei-protocol/seidroid/commits/")) {
        return { status: 404, data: {} as T };
      }
      if (method === "GET" && p === "/repos/sei-protocol/seidroid") {
        return { status: 200, data: { default_branch: "main", full_name: "sei-protocol/seidroid" } as T };
      }
      if (method === "GET" && p === "/repos/sei-protocol/platform") {
        return { status: 200, data: { default_branch: "main" } as T };
      }
      if (method === "GET" && p === `/repos/sei-protocol/seidroid/compare/${WORKFLOW_SHA}...main`) {
        return { status: 200, data: { status: "identical" } as T };
      }
      if (method === "GET" && p.startsWith("/repos/sei-protocol/seidroid/contents/REVIEW.md")) {
        return { status: 404, data: {} as T };
      }
      if (method === "POST" && p === "/repos/sei-protocol/platform/actions/workflows/seidroid-local.yml/dispatches") {
        if (dispatchFail) return { status: 403, data: {} as T };
        dispatches.push({ url: p, body });
        return { status: 200, data: { workflow_run_id: 999, html_url: "https://github.com/sei-protocol/platform/actions/runs/999" } as T };
      }
      throw new Error(`unexpected GitHub call: ${method} ${p}`);
    },
    async graphql(): Promise<any> {
      throw new Error("unexpected graphql call");
    },
  });

  let jtiCounter = 0;
  const oidcMap = new Map<string, Claims>();
  const mintOidc = (overrides: Partial<Claims> = {}): string => {
    const tok = `oidc-${++jtiCounter}`;
    oidcMap.set(tok, {
      jti: tok,
      exp: Math.floor(Date.now() / 1000) + 300,
      repository: "sei-protocol/platform",
      repository_owner: "sei-protocol",
      workflow_ref: "sei-protocol/platform/.github/workflows/seidroid-local.yml@refs/heads/main",
      job_workflow_ref: `${LOCAL_WORKFLOW}@refs/heads/main`,
      job_workflow_sha: WORKFLOW_SHA,
      event_name: "workflow_dispatch",
      ref: "refs/heads/main",
      sha: WORKFLOW_SHA,
      actor: "seidroid[bot]",
      run_id: "999",
      run_attempt: "1",
      ...overrides,
    });
    return tok;
  };

  const cfg: Config = {
    owners: ["sei-protocol"],
    workflow: "sei-protocol/seidroid/.github/workflows/review.yml",
    trunk: "main",
    team: "sei-protocol/eng",
    bots: ["seidroid[bot]"],
    checkName: "Seidroid Review",
    deepDailyCap: 1,
    localRunnerRepo: "sei-protocol/platform",
    localRunnerWorkflow: "seidroid-local.yml",
    localWorkflow: LOCAL_WORKFLOW,
  };
  let appCalls = 0;
  const deps: Deps = {
    verify: async (t) => {
      const c = oidcMap.get(t);
      if (!c) throw new Error("invalid oidc");
      return c;
    },
    github: async () => { appCalls++; return makeGh(); },
    readOnlyToken: async (_o, _r) => "ghs_readonly_scoped",
    bot: async () => "seidroid[bot]",
    userClient: (tok) => ({
      async rest<T = unknown>(method: string, path: string): Promise<{ status: number; data: T }> {
        if (method === "GET" && path === "/user") {
          if (tok === "alice-tok" || tok === "noscope-tok") return { status: 200, data: { login: "alice", type: "User" } as T };
          if (tok === "bob-tok") return { status: 200, data: { login: "bob", type: "User" } as T };
          if (tok === "mallory-tok") return { status: 200, data: { login: "mallory", type: "User" } as T };
          if (tok === "bot-tok") return { status: 200, data: { login: "seidroid[bot]", type: "Bot" } as T };
          return { status: 401, data: {} as T };
        }
        if (method === "GET" && /^\/repos\/[^/]+\/[^/]+$/i.test(path)) {
          if (tok === "noscope-tok") return { status: 403, data: {} as T };
          return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
        }
        return { status: 404, data: {} as T };
      },
      async graphql<T = unknown>(): Promise<T> { return {} as T; },
    }),
    tickets: signer,
    localStore,
    publish: (async () => {
      published = true;
      throw new Error("publish must never be called for local reviews");
    }) as any,
  };

  const serve = handler(cfg, deps);
  const patchB64 = Buffer.from("diff --git a/a.txt b/a.txt\n+hello\n").toString("base64");

  // Auth & validation checks
  assert.equal((await call(serve, "POST", "/local")).status, 401);
  assert.equal((await call(serve, "POST", "/local", { token: "bot-tok", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, patch: patchB64 } })).status, 403);
  // Caller token without repo read access fails closed before App permissions are used
  appCalls = 0;
  assert.equal((await call(serve, "POST", "/local", { token: "noscope-tok", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, patch: patchB64 } })).status, 403);
  assert.equal(appCalls, 0);
  assert.equal((await call(serve, "POST", "/local", { token: "mallory-tok", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, patch: patchB64 } })).status, 403);
  assert.equal((await call(serve, "POST", "/local", { token: "alice-tok", body: { repo: "sei-protocol/seidroid", base: "f".repeat(40), patch: patchB64 } })).status, 400);

  // Dispatch failure releases deep cap slot and deletes stored patch
  dispatchFail = true;
  const failedSub = await call(serve, "POST", "/local", { token: "alice-tok", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "deep", patch: patchB64 } });
  assert.equal(failedSub.status, 502);
  dispatchFail = false;

  // First deep review succeeds (cap = 1)
  const sub1 = await call(serve, "POST", "/local", { token: "alice-tok", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "deep", ask: "check auth", patch: patchB64 } });
  assert.equal(sub1.status, 200);
  assert.equal(sub1.body.tier, "deep");
  assert.equal(sub1.body.deepCapped, undefined);
  assert.equal(dispatches.length, 1);
  // Ensure patch and ask are NOT passed in workflow_dispatch inputs
  assert.deepEqual(Object.keys(dispatches[0]!.body.inputs).sort(), ["id", "ticket"]);
  const ticket1 = dispatches[0]!.body.inputs.ticket as string;

  // Second deep review downgrades to standard
  const sub2 = await call(serve, "POST", "/local", { token: "alice-tok", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "deep", patch: patchB64 } });
  assert.equal(sub2.status, 200);
  assert.equal(sub2.body.tier, "standard");
  assert.equal(sub2.body.deepCapped, true);

  // Requester-only polling: bob gets 403, alice gets 200
  assert.equal((await call(serve, "GET", `/local?id=${sub1.body.id}`, { token: "bob-tok" })).status, 403);
  const poll1 = await call(serve, "GET", `/local?id=${sub1.body.id}`, { token: "alice-tok" });
  assert.equal(poll1.status, 200);
  assert.equal(poll1.body.status, "queued");

  // Wrong runner repo OIDC rejected on /local/patch
  assert.equal((await call(serve, "POST", "/local/patch", { token: mintOidc({ repository: "sei-protocol/seidroid" }), body: { ticket: ticket1 } })).status, 403);
  // Non-default branch rejected
  assert.equal((await call(serve, "POST", "/local/patch", { token: mintOidc({ ref: "refs/heads/feature" }), body: { ticket: ticket1 } })).status, 403);

  // Unbound ticket verdict is rejected on /local/result before /local/patch binds it (and wrong run_id early failure is rejected)
  assert.equal((await call(serve, "POST", "/local/result", { token: mintOidc({ run_id: "999", run_attempt: "1" }), body: { ticket: ticket1, outcome: { submission: { decision: "approve", summary: "ok", read: 1, comments: [], blockers: [], non_blockers: [] } } } })).status, 403);
  assert.equal((await call(serve, "POST", "/local/result", { token: mintOidc({ run_id: "700", run_attempt: "1" }), body: { ticket: ticket1, outcome: { failure: "x" } } })).status, 403);

  // Wrong run_id rejected when dispatchedRunId (999) is known
  assert.equal((await call(serve, "POST", "/local/patch", { token: mintOidc({ run_id: "700", run_attempt: "1" }), body: { ticket: ticket1 } })).status, 403);

  // Dispatched runner (run 999) fetches patch + read-only checkout token and binds ticket1 to run 999
  const fetched = await call(serve, "POST", "/local/patch", { token: mintOidc({ run_id: "999", run_attempt: "1" }), body: { ticket: ticket1 } });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.checkoutToken, "ghs_readonly_scoped");
  assert.equal(fetched.body.ask, "check auth");
  assert.equal(fetched.body.patch, patchB64);

  // Re-running a job in the same run_id (attempt 2) is allowed on /local/patch
  assert.equal((await call(serve, "POST", "/local/patch", { token: mintOidc({ run_id: "999", run_attempt: "2" }), body: { ticket: ticket1 } })).status, 200);

  // A different run_id replaying ticket1 is rejected on /local/patch and /local/result
  assert.equal((await call(serve, "POST", "/local/patch", { token: mintOidc({ run_id: "701", run_attempt: "1" }), body: { ticket: ticket1 } })).status, 403);
  assert.equal((await call(serve, "POST", "/local/result", { token: mintOidc({ run_id: "701", run_attempt: "1" }), body: { ticket: ticket1, outcome: { failure: "x" } } })).status, 403);

  // Fresh handler instance (service restart) still rejects replay via persisted LocalJob.claimedRun
  const restarted = handler(cfg, deps);
  assert.equal((await call(restarted, "POST", "/local/patch", { token: mintOidc({ run_id: "702", run_attempt: "1" }), body: { ticket: ticket1 } })).status, 403);
  assert.equal((await call(restarted, "POST", "/local/result", { token: mintOidc({ run_id: "702", run_attempt: "1" }), body: { ticket: ticket1, outcome: { failure: "x" } } })).status, 403);

  // Original bound runner posts verdict to /local/result
  const reported = await call(restarted, "POST", "/local/result", {
    token: mintOidc({ run_id: "999", run_attempt: "1" }),
    body: {
      ticket: ticket1,
      durationMs: 12345,
      runs: [{ role: "review", model: "anthropic/claude-opus-5-5", thinking: "high", submitted: true, error: "", durationMs: 12000, turns: 4, input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.12, commands: 1, failedCommands: 0 }],
      outcome: {
        submission: {
          decision: "request_changes",
          summary: "Found one blocker.",
          read: 10,
          inline_comments: [{ path: "a.txt", line: 1, severity: "blocker", body: "Bug: Fix it." }],
          pre_existing_issues: [],
        },
      },
    },
  });
  assert.equal(reported.status, 200);
  assert.equal(reported.body.status, "completed");
  // Patch deleted from store immediately after result
  assert.equal(await localStore.getPatch(sub1.body.id), undefined);
  // Never called GitHub publish
  assert.equal(published, false);

  // Alice polls and receives verdict
  const done = await call(serve, "GET", `/local?id=${sub1.body.id}`, { token: "alice-tok" });
  assert.equal(done.status, 200);
  assert.equal(done.body.status, "completed");
  assert.equal(done.body.result.decision, "request_changes");
  assert.equal(done.body.result.findings.length, 1);

  // Separate Prometheus metrics labels (mode="local", trigger="local")
  const metricsRes = await call(restarted, "GET", "/metrics");
  assert.match(metricsRes.body, /seidroid_reviews_total\{[^}]*mode="local"[^}]*trigger="local"/);

  // Reusable local-review workflow must not expose the ticket in step env
  const localYml = readFileSync(new URL("../.github/workflows/local-review.yml", import.meta.url), "utf8");
  assert.doesNotMatch(localYml, /SEIDROID_TICKET\s*:/);

  // Local client refuses non-loopback http:// service URLs
  await assert.rejects(
    runLocalReview({ token: "alice-tok", serviceUrl: "http://seidroid.example" }),
    /https/,
  );
});

test("CLI seidroid review --local polls by default, supports --no-wait and --json, and maps exit codes", async () => {
  const { dir, baseSha, cleanup } = makeTempRepo();
  try {
    writeFileSync(path.join(dir, "a.txt"), "changed\n");
    let polls = 0;
    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/local") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "11111111-1111-1111-1111-111111111111", status: "queued", repo: "sei-protocol/seidroid", base: baseSha, tier: "standard" }), { status: 200 });
      }
      polls++;
      return new Response(JSON.stringify({
        id: "11111111-1111-1111-1111-111111111111",
        status: polls < 2 ? "running" : "completed",
        repo: "sei-protocol/seidroid",
        base: baseSha,
        tier: "standard",
        result: polls < 2 ? undefined : {
          decision: "request_changes",
          conclusion: "failure",
          summary: "One blocker found",
          findings: [{ file: "a.txt", line: 1, side: "RIGHT", severity: "blocker", detail: "Bad: Fix" }],
          blockers: [],
          nonBlockers: [],
          preExisting: [],
          durationMs: 5000,
          cost: 0.05,
          tier: "standard",
          deepCapped: false,
        },
      }), { status: 200 });
    };

    const res = await runLocalReview({ cwd: dir, serviceUrl: "https://seidroid.example", token: "tok", pollIntervalMs: 1, fetch: fakeFetch });
    assert.equal(res.status, "completed");
    assert.equal(localExitCode(res), 2);
    assert.match(formatLocalReview(res), /REQUEST CHANGES/);

    // CLI wires --local with wait=true by default and --no-wait sets wait=false
    let seenWait: boolean | undefined;
    let out = "";
    const code = await runCli(["review", "--local", "--no-wait", "--json"], { stdout: (t) => (out += t), stderr: () => {} }, {
      runLocalReview: async (o) => {
        seenWait = o.wait;
        return { id: "id-1", status: "queued", repo: "sei-protocol/seidroid", base: baseSha, tier: "standard" };
      },
    });
    assert.equal(code, 0);
    assert.equal(seenWait, false);
    assert.equal(JSON.parse(out).status, "queued");
  } finally {
    cleanup();
  }
});

test("buildLocalPatch ignores diff.noprefix, color.diff=always, and GIT_EXTERNAL_DIFF on both paths", () => {
  const { dir, cleanup } = makeTempRepo();
  const prevExtDiff = process.env.GIT_EXTERNAL_DIFF;
  try {
    git(dir, ["config", "diff.noprefix", "true"]);
    git(dir, ["config", "color.diff", "always"]);
    git(dir, ["config", "diff.external", "/bin/true"]);
    process.env.GIT_EXTERNAL_DIFF = "/bin/true";

    writeFileSync(path.join(dir, "a.txt"), "changed under hostile git config\n");
    git(dir, ["add", "a.txt"]);

    for (const staged of [false, true]) {
      const built = buildLocalPatch({ cwd: dir, staged });
      const text = built.patch.toString("utf8");
      assert.match(text, /^diff --git a\/a\.txt b\/a\.txt$/m);
      assert.doesNotMatch(text, /\x1b\[/);

      // Applies cleanly with explicit -p1 onto base commit
      const checkDir = mkdtempSync(path.join(os.tmpdir(), "seidroid-apply-cfg-"));
      try {
        git(checkDir, ["init"]);
        writeFileSync(path.join(checkDir, "a.txt"), "hello\n");
        git(checkDir, ["add", "a.txt"]);
        git(checkDir, ["commit", "-m", "base"]);
        const patchFile = path.join(checkDir, "p.patch");
        writeFileSync(patchFile, built.patch);
        git(checkDir, ["apply", "--binary", "--index", "-p1", patchFile]);
      } finally {
        rmSync(checkDir, { recursive: true, force: true });
      }
    }
  } finally {
    if (prevExtDiff === undefined) delete process.env.GIT_EXTERNAL_DIFF;
    else process.env.GIT_EXTERNAL_DIFF = prevExtDiff;
    cleanup();
  }
});

test("POST /local/result preserves line-free blockers and non_blockers, refuses terminal overwrites, and tolerates deletePatch errors", async () => {
  const signer = hmacTicketSigner("local-secret-result-at-least-32-bytes");
  const baseStore = memoryLocalStore();
  let failDelete = true;
  const localStore: LocalStore = {
    ...baseStore,
    async deletePatch(id) {
      if (failDelete) throw new Error("AccessDenied: s3:DeleteObject not granted");
      return baseStore.deletePatch(id);
    },
  };
  const oidcMap = new Map<string, Claims>();
  const mintOidc = (runId: string) => {
    const t = `oidc-${runId}-${Math.random()}`;
    oidcMap.set(t, {
      repository: "sei-protocol/platform",
      repository_owner: "sei-protocol",
      actor: "seidroid[bot]",
      event_name: "workflow_dispatch",
      ref: "refs/heads/main",
      sha: "3".repeat(40),
      run_id: runId,
      run_attempt: "1",
      job_workflow_ref: `${LOCAL_WORKFLOW}@${WORKFLOW_SHA}`,
      job_workflow_sha: WORKFLOW_SHA,
      workflow_ref: "sei-protocol/platform/.github/workflows/seidroid-local.yml@refs/heads/main",
      jti: `jti-${runId}-${Math.random()}`,
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    return t;
  };
  let ticket = "";
  const gh: GitHub = {
    async rest<T = unknown>(method: string, p: string, body?: unknown): Promise<{ status: number; data: T }> {
      if (method === "GET" && p.includes("/teams/eng/memberships/alice")) return { status: 200, data: { state: "active" } as T };
      if (method === "GET" && p === "/repos/sei-protocol/seidroid") return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
      if (method === "GET" && p === `/repos/sei-protocol/seidroid/commits/${BASE_SHA}`) return { status: 200, data: { sha: BASE_SHA } as T };
      if (method === "GET" && p === "/repos/sei-protocol/platform") return { status: 200, data: { default_branch: "main" } as T };
      if (method === "GET" && p.startsWith("/repos/sei-protocol/seidroid/compare/")) return { status: 200, data: { status: "identical" } as T };
      if (method === "POST" && p.includes("/dispatches")) {
        ticket = (body as { inputs: { ticket: string } }).inputs.ticket;
        return { status: 200, data: { workflow_run_id: 500 } as T };
      }
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> { return {} as T; },
  };
  const cfg: Config = {
    owners: ["sei-protocol"],
    workflow: "sei-protocol/seidroid/.github/workflows/review.yml",
    trunk: "main",
    team: "sei-protocol/eng",
    bots: [],
    checkName: "AI review",
    localRunnerRepo: "sei-protocol/platform",
    localWorkflow: LOCAL_WORKFLOW,
  };
  const serve = handler(cfg, {
    verify: async (t) => oidcMap.get(t)!,
    github: async () => gh,
    readOnlyToken: async () => "ghs_ro",
    bot: async () => "seidroid[bot]",
    userClient: () => ({
      async rest<T = unknown>(_m: string, p: string): Promise<{ status: number; data: T }> {
        if (p === "/user") return { status: 200, data: { login: "alice", type: "User" } as T };
        return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
      },
      async graphql<T = unknown>(): Promise<T> { return {} as T; },
    }),
    tickets: signer,
    localStore,
    publish: (async () => { throw new Error("never"); }) as any,
  });

  const patchB64 = Buffer.from("diff --git a/a.txt b/a.txt\n+x\n").toString("base64");
  const sub = await call(serve, "POST", "/local", { token: "alice", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, patch: patchB64 } });
  assert.equal(sub.status, 200);
  assert.equal((await call(serve, "POST", "/local/patch", { token: mintOidc("500"), body: { ticket } })).status, 200);

  // Line-free blocker + non_blocker with empty inline_comments; deletePatch throws but result still succeeds (200)
  const res = await call(serve, "POST", "/local/result", {
    token: mintOidc("500"),
    body: {
      ticket,
      durationMs: 2500,
      runs: [],
      outcome: {
        submission: {
          decision: "request_changes",
          summary: "Architecture issue.",
          read: 5,
          blockers: ["Missing migration for new column."],
          non_blockers: ["Consider extracting helper."],
          inline_comments: [],
          pre_existing_issues: [],
        },
      },
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "completed");

  // Second /local/result (e.g. runner failure fallback) is refused with 409 and does NOT overwrite completed verdict
  failDelete = false;
  const overwrite = await call(serve, "POST", "/local/result", {
    token: mintOidc("500"),
    body: { ticket, outcome: { failure: "runner cleanup timed out" } },
  });
  assert.equal(overwrite.status, 409);

  // GET /local returns line-free blockers and nonBlockers, and formatLocalReview prints both
  const polled = await call(serve, "GET", `/local?id=${sub.body.id}`, { token: "alice" });
  assert.equal(polled.status, 200);
  assert.equal(polled.body.status, "completed");
  assert.deepEqual(polled.body.result.blockers, ["Missing migration for new column."]);
  assert.deepEqual(polled.body.result.nonBlockers, ["Consider extracting helper."]);
  const formatted = formatLocalReview(polled.body);
  assert.match(formatted, /REQUEST CHANGES/);
  assert.match(formatted, /BLOCKERS \(1\):/);
  assert.match(formatted, /Missing migration for new column\./);
  assert.match(formatted, /NON-BLOCKING \(1\):/);
  assert.match(formatted, /Consider extracting helper\./);
});

test("POST /local validates runner repo before storing, rolls back on dispatch throw, and avoids stale queued overwrite", async () => {
  const signer = hmacTicketSigner("local-secret-rollback-at-least-32-bytes");
  const baseStore = memoryLocalStore();
  let putPatchCount = 0;
  let storedPatchIds: string[] = [];
  const localStore: LocalStore = {
    ...baseStore,
    async putPatch(id, patch) {
      putPatchCount++;
      storedPatchIds.push(id);
      return baseStore.putPatch(id, patch);
    },
  };
  let runnerRepoStatus = 500;
  let throwDispatch = false;
  let onDispatch: ((ticket: string) => Promise<void>) | undefined;
  const gh: GitHub = {
    async rest<T = unknown>(method: string, p: string, body?: unknown): Promise<{ status: number; data: T }> {
      if (method === "GET" && p.includes("/teams/eng/memberships/alice")) return { status: 200, data: { state: "active" } as T };
      if (method === "GET" && p === "/repos/sei-protocol/seidroid") return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
      if (method === "GET" && p === `/repos/sei-protocol/seidroid/commits/${BASE_SHA}`) return { status: 200, data: { sha: BASE_SHA } as T };
      if (method === "GET" && p === "/repos/sei-protocol/platform") {
        return { status: runnerRepoStatus, data: (runnerRepoStatus === 200 ? { default_branch: "main" } : {}) as T };
      }
      if (method === "GET" && p.startsWith("/repos/sei-protocol/seidroid/compare/")) return { status: 200, data: { status: "identical" } as T };
      if (method === "POST" && p.includes("/dispatches")) {
        if (throwDispatch) throw new Error("ECONNRESET");
        const ticket = (body as { inputs: { ticket: string } }).inputs.ticket;
        if (onDispatch) await onDispatch(ticket);
        return { status: 200, data: { workflow_run_id: 888, html_url: "https://github.com/sei-protocol/platform/actions/runs/888" } as T };
      }
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> { return {} as T; },
  };
  const oidcMap = new Map<string, Claims>();
  const mintOidc = (runId: string) => {
    const t = `oidc-${runId}-${Math.random()}`;
    oidcMap.set(t, {
      repository: "sei-protocol/platform",
      repository_owner: "sei-protocol",
      actor: "seidroid[bot]",
      event_name: "workflow_dispatch",
      ref: "refs/heads/main",
      sha: "3".repeat(40),
      run_id: runId,
      run_attempt: "1",
      job_workflow_ref: `${LOCAL_WORKFLOW}@${WORKFLOW_SHA}`,
      job_workflow_sha: WORKFLOW_SHA,
      workflow_ref: "sei-protocol/platform/.github/workflows/seidroid-local.yml@refs/heads/main",
      jti: `jti-${runId}-${Math.random()}`,
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    return t;
  };
  const cfg: Config = {
    owners: ["sei-protocol"],
    workflow: "sei-protocol/seidroid/.github/workflows/review.yml",
    trunk: "main",
    team: "sei-protocol/eng",
    bots: [],
    checkName: "AI review",
    deepDailyCap: 1,
    localRunnerRepo: "sei-protocol/platform",
    localWorkflow: LOCAL_WORKFLOW,
  };
  const serve = handler(cfg, {
    verify: async (t) => oidcMap.get(t)!,
    github: async () => gh,
    readOnlyToken: async () => "ghs_ro",
    bot: async () => "seidroid[bot]",
    userClient: () => ({
      async rest<T = unknown>(_m: string, p: string): Promise<{ status: number; data: T }> {
        if (p === "/user") return { status: 200, data: { login: "alice", type: "User" } as T };
        return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
      },
      async graphql<T = unknown>(): Promise<T> { return {} as T; },
    }),
    tickets: signer,
    localStore,
    publish: (async () => { throw new Error("never"); }) as any,
  });

  const patchB64 = Buffer.from("diff --git a/a.txt b/a.txt\n+x\n").toString("base64");

  // 1) Runner repo read fails before storing patch or reserving deep cap
  const failRunner = await call(serve, "POST", "/local", { token: "alice", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "deep", patch: patchB64 } });
  assert.equal(failRunner.status, 502);
  assert.equal(putPatchCount, 0);

  // 2) Dispatch throws -> deep cap slot released, patch deleted, job marked failed
  runnerRepoStatus = 200;
  throwDispatch = true;
  const failDispatch = await call(serve, "POST", "/local", { token: "alice", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "deep", patch: patchB64 } });
  assert.equal(failDispatch.status, 502);
  assert.equal(putPatchCount, 1);
  const rolledBackId = storedPatchIds[0]!;
  assert.equal(await localStore.getPatch(rolledBackId), undefined);
  assert.equal((await localStore.getJob(rolledBackId))?.status, "failed");

  // 3) Deep cap slot was released, so next deep request succeeds; also simulate /local/patch racing before post-dispatch updateJob
  throwDispatch = false;
  onDispatch = async (t) => {
    const r = await call(serve, "POST", "/local/patch", { token: mintOidc("888"), body: { ticket: t } });
    assert.equal(r.status, 200);
  };
  const ok = await call(serve, "POST", "/local", { token: "alice", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "deep", patch: patchB64 } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.tier, "deep");
  // Post-dispatch updateJob preserved status="running" and claimedRun="888" instead of overwriting with stale queued snapshot
  const jobAfter = await localStore.getJob(ok.body.id);
  assert.equal(jobAfter?.status, "running");
  assert.equal(jobAfter?.claimedRun, "888");
  assert.equal(jobAfter?.dispatchedRunId, "888");
});

test("s3LocalStore.claimRun uses conditional IfNoneMatch write and returns winning claimant on 412", async () => {
  const objects = new Map<string, string>();
  const fakeS3 = {
    async send(cmd: any): Promise<any> {
      const name = cmd.constructor.name;
      if (name === "PutObjectCommand") {
        const { Key, Body, IfNoneMatch } = cmd.input;
        if (IfNoneMatch === "*" && objects.has(Key)) {
          const err = new Error("PreconditionFailed");
          err.name = "PreconditionFailed";
          (err as any).$metadata = { httpStatusCode: 412 };
          throw err;
        }
        objects.set(Key, String(Body));
        return {};
      }
      if (name === "GetObjectCommand") {
        const val = objects.get(cmd.input.Key);
        if (val === undefined) {
          const err = new Error("NoSuchKey");
          err.name = "NoSuchKey";
          throw err;
        }
        return { Body: { transformToByteArray: async () => Buffer.from(val, "utf8") } };
      }
      return {};
    },
  };
  const store = s3LocalStore("bucket", "review/dev", fakeS3 as any);
  assert.equal(await store.claimRun("job-1", "101"), "101");
  // Second replica racing with run 202 gets 412 and sees the first claimant (101)
  assert.equal(await store.claimRun("job-1", "202"), "101");
  assert.equal(await store.getClaim("job-1"), "101");
});

test("GET /local marks cancelled or stuck runner jobs as failed and default CLI wait exceeds workflow timeout", async () => {
  const signer = hmacTicketSigner("local-secret-stuck-at-least-32-bytes");
  let clock = 1_700_000_000_000;
  const localStore = memoryLocalStore(() => clock);
  let runStatus: { status: string; conclusion: string | null } = { status: "in_progress", conclusion: null };
  let dispatchNum = 0;
  const gh: GitHub = {
    async rest<T = unknown>(method: string, p: string): Promise<{ status: number; data: T }> {
      if (method === "GET" && p.includes("/teams/eng/memberships/alice")) return { status: 200, data: { state: "active" } as T };
      if (method === "GET" && p === "/repos/sei-protocol/seidroid") return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
      if (method === "GET" && p === `/repos/sei-protocol/seidroid/commits/${BASE_SHA}`) return { status: 200, data: { sha: BASE_SHA } as T };
      if (method === "GET" && p === "/repos/sei-protocol/platform") return { status: 200, data: { default_branch: "main" } as T };
      if (method === "POST" && p.includes("/dispatches")) {
        dispatchNum++;
        // First dispatch returns run ID; second returns 204 without run ID
        if (dispatchNum === 1) return { status: 200, data: { workflow_run_id: 601 } as T };
        return { status: 204, data: {} as T };
      }
      if (method === "GET" && p === "/repos/sei-protocol/platform/actions/runs/601") {
        return { status: 200, data: runStatus as T };
      }
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> { return {} as T; },
  };
  const cfg: Config = {
    owners: ["sei-protocol"],
    workflow: "sei-protocol/seidroid/.github/workflows/review.yml",
    trunk: "main",
    team: "sei-protocol/eng",
    bots: [],
    checkName: "AI review",
    localRunnerRepo: "sei-protocol/platform",
    localWorkflow: LOCAL_WORKFLOW,
  };
  const serve = handler(cfg, {
    verify: async () => { throw new Error("unused"); },
    github: async () => gh,
    readOnlyToken: async () => "ghs_ro",
    bot: async () => "seidroid[bot]",
    userClient: () => ({
      async rest<T = unknown>(_m: string, p: string): Promise<{ status: number; data: T }> {
        if (p === "/user") return { status: 200, data: { login: "alice", type: "User" } as T };
        return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
      },
      async graphql<T = unknown>(): Promise<T> { return {} as T; },
    }),
    tickets: signer,
    localStore,
    now: () => clock,
    publish: (async () => { throw new Error("never"); }) as any,
  });

  const patchB64 = Buffer.from("diff --git a/a.txt b/a.txt\n+x\n").toString("base64");

  // 1) Cancelled runner run transitions job to failed on GET /local (throttled per 60s) and deletes patch
  const sub1 = await call(serve, "POST", "/local", { token: "alice", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, patch: patchB64 } });
  assert.equal(sub1.status, 200);
  assert.equal((await call(serve, "GET", `/local?id=${sub1.body.id}`, { token: "alice" })).body.status, "queued");
  // Even past LOCAL_STUCK_JOB_MS, a live in_progress run is NOT prematurely marked failed
  clock += LOCAL_STUCK_JOB_MS + 60_000;
  assert.equal((await call(serve, "GET", `/local?id=${sub1.body.id}`, { token: "alice" })).body.status, "queued");
  // Once Actions reports completed without verdict, next unthrottled poll marks it failed
  runStatus = { status: "completed", conclusion: "cancelled" };
  clock += 60_000;
  const cancelledPoll = await call(serve, "GET", `/local?id=${sub1.body.id}`, { token: "alice" });
  assert.equal(cancelledPoll.status, 200);
  assert.equal(cancelledPoll.body.status, "failed");
  assert.match(cancelledPoll.body.error, /cancelled/);
  assert.equal(await localStore.getPatch(sub1.body.id), undefined);

  // 2) Stuck job without a run ID transitions to failed after LOCAL_STUCK_JOB_MS
  const sub2 = await call(serve, "POST", "/local", { token: "alice", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, patch: patchB64 } });
  assert.equal(sub2.status, 200);
  clock += LOCAL_STUCK_JOB_MS + 1_000;
  const stuckPoll = await call(serve, "GET", `/local?id=${sub2.body.id}`, { token: "alice" });
  assert.equal(stuckPoll.status, 200);
  assert.equal(stuckPoll.body.status, "failed");
  assert.match(stuckPoll.body.error, /timed out/);
  assert.equal(await localStore.getPatch(sub2.body.id), undefined);

  // 3) Default CLI wait timeout exceeds the workflow's default timeout-minutes (45m)
  const localYml = readFileSync(new URL("../.github/workflows/local-review.yml", import.meta.url), "utf8");
  const timeoutMatch = /timeout-minutes:[\s\S]*?default:\s*(\d+)/.exec(localYml);
  assert.ok(timeoutMatch, "local-review.yml must declare default timeout-minutes");
  const workflowTimeoutMs = Number(timeoutMatch[1]) * 60_000;
  assert.ok(DEFAULT_LOCAL_WAIT_TIMEOUT_MS > workflowTimeoutMs, `expected ${DEFAULT_LOCAL_WAIT_TIMEOUT_MS} > ${workflowTimeoutMs}`);
});

test("buildLocalPatch ignores diff.relative when invoked from a subdirectory", () => {
  const { dir, baseSha, cleanup } = makeTempRepo();
  try {
    const sub = path.join(dir, "pkg", "nested");
    mkdirSync(sub, { recursive: true });
    git(dir, ["config", "diff.relative", "true"]);
    writeFileSync(path.join(dir, "root.txt"), "root change\n");
    writeFileSync(path.join(sub, "inner.txt"), "inner change\n");

    // Default (working tree) mode from subdirectory includes both root and nested files with full a/ b/ paths
    const full = buildLocalPatch({ cwd: sub });
    const fullText = full.patch.toString("utf8");
    assert.match(fullText, /^diff --git a\/root\.txt b\/root\.txt$/m);
    assert.match(fullText, /^diff --git a\/pkg\/nested\/inner\.txt b\/pkg\/nested\/inner\.txt$/m);

    // Staged mode from subdirectory also emits full repo-relative paths
    git(dir, ["add", "root.txt", "pkg/nested/inner.txt"]);
    const staged = buildLocalPatch({ cwd: sub, staged: true });
    const stagedText = staged.patch.toString("utf8");
    assert.match(stagedText, /^diff --git a\/root\.txt b\/root\.txt$/m);
    assert.match(stagedText, /^diff --git a\/pkg\/nested\/inner\.txt b\/pkg\/nested\/inner\.txt$/m);

    // Verify patch applies cleanly at repo root with git apply -p1
    const clean = mkdtempSync(path.join(os.tmpdir(), "seidroid-apply-rel-"));
    try {
      git(clean, ["clone", dir, "."]);
      git(clean, ["checkout", "--detach", baseSha]);
      const pFile = path.join(clean, "p.diff");
      writeFileSync(pFile, full.patch);
      git(clean, ["apply", "--binary", "--index", "-p1", pFile]);
      assert.equal(readFileSync(path.join(clean, "root.txt"), "utf8"), "root change\n");
      assert.equal(readFileSync(path.join(clean, "pkg/nested/inner.txt"), "utf8"), "inner change\n");
    } finally {
      rmSync(clean, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

test("s3LocalStore.updateJob uses conditional IfMatch ETag writes and retries on 412", async () => {
  const objects = new Map<string, { body: string; etag: string }>();
  let version = 0;
  let injectedRace = false;
  let injectedTerminalRace = false;
  const fakeS3 = {
    async send(cmd: any): Promise<any> {
      const name = cmd.constructor.name;
      if (name === "PutObjectCommand") {
        const { Key, Body, IfMatch } = cmd.input;
        const cur = objects.get(Key);
        if (IfMatch && cur && cur.etag !== IfMatch) {
          const err = new Error("PreconditionFailed");
          err.name = "PreconditionFailed";
          (err as any).$metadata = { httpStatusCode: 412 };
          throw err;
        }
        version++;
        objects.set(Key, { body: String(Body), etag: `"v${version}"` });
        return { ETag: `"v${version}"` };
      }
      if (name === "GetObjectCommand") {
        const cur = objects.get(cmd.input.Key);
        if (!cur) {
          const err = new Error("NoSuchKey");
          err.name = "NoSuchKey";
          throw err;
        }
        // Simulate another replica mutating state.json right after GetObject
        if (injectedRace) {
          injectedRace = false;
          const raced = { ...JSON.parse(cur.body), status: "running", claimedRun: "777" };
          version++;
          objects.set(cmd.input.Key, { body: JSON.stringify(raced), etag: `"v${version}"` });
        } else if (injectedTerminalRace) {
          injectedTerminalRace = false;
          const raced = { ...JSON.parse(cur.body), status: "completed" };
          version++;
          objects.set(cmd.input.Key, { body: JSON.stringify(raced), etag: `"v${version}"` });
        }
        return { Body: { transformToByteArray: async () => Buffer.from(cur.body, "utf8") }, ETag: cur.etag };
      }
      return {};
    },
  };
  const store = s3LocalStore("bucket", "review/dev", fakeS3 as any);
  const nowMs = Date.now();
  await store.putJob({
    id: "job-cas",
    repo: "sei-protocol/seidroid",
    base: BASE_SHA,
    patchSha256: "a".repeat(64),
    tier: "standard",
    deepCapped: false,
    requester: "alice",
    status: "queued",
    createdAt: nowMs,
    updatedAt: nowMs,
  });

  // 1) Concurrent writer advances status->running + claimedRun; updateJob retries on 412 and preserves both
  injectedRace = true;
  const merged = await store.updateJob("job-cas", { dispatchedRunId: "777", runUrl: "https://example/777" });
  assert.equal(merged?.status, "running");
  assert.equal(merged?.claimedRun, "777");
  assert.equal(merged?.dispatchedRunId, "777");

  // 2) Concurrent writer completes job; guarded updateJob retries on 412 and refuses to overwrite completed
  injectedTerminalRace = true;
  const afterGuard = await store.updateJob(
    "job-cas",
    { status: "failed", error: "timed out" },
    (j) => j.status === "queued" || j.status === "running",
  );
  assert.equal(afterGuard?.status, "completed");
  assert.equal((await store.getJob("job-cas"))?.status, "completed");
});

test("GET /local caches team membership and throttles Actions run lookups", async () => {
  const signer = hmacTicketSigner("local-secret-cache-at-least-32-bytes!");
  let clock = 1_700_000_000_000;
  const localStore = memoryLocalStore(() => clock);
  let memberCalls = 0;
  let runCalls = 0;
  const gh: GitHub = {
    async rest<T = unknown>(method: string, p: string): Promise<{ status: number; data: T }> {
      if (method === "GET" && p.includes("/teams/eng/memberships/alice")) {
        memberCalls++;
        return { status: 200, data: { state: "active" } as T };
      }
      if (method === "GET" && p === "/repos/sei-protocol/seidroid") return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
      if (method === "GET" && p === `/repos/sei-protocol/seidroid/commits/${BASE_SHA}`) return { status: 200, data: { sha: BASE_SHA } as T };
      if (method === "GET" && p === "/repos/sei-protocol/platform") return { status: 200, data: { default_branch: "main" } as T };
      if (method === "POST" && p.includes("/dispatches")) return { status: 200, data: { workflow_run_id: 901 } as T };
      if (method === "GET" && p === "/repos/sei-protocol/platform/actions/runs/901") {
        runCalls++;
        return { status: 200, data: { status: "in_progress", conclusion: null } as T };
      }
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> { return {} as T; },
  };
  const cfg: Config = {
    owners: ["sei-protocol"],
    workflow: "sei-protocol/seidroid/.github/workflows/review.yml",
    trunk: "main",
    team: "sei-protocol/eng",
    bots: [],
    checkName: "AI review",
    localRunnerRepo: "sei-protocol/platform",
    localWorkflow: LOCAL_WORKFLOW,
  };
  const serve = handler(cfg, {
    verify: async () => { throw new Error("unused"); },
    github: async () => gh,
    readOnlyToken: async () => "ghs_ro",
    bot: async () => "seidroid[bot]",
    userClient: () => ({
      async rest<T = unknown>(_m: string, p: string): Promise<{ status: number; data: T }> {
        if (p === "/user") return { status: 200, data: { login: "alice", type: "User" } as T };
        return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
      },
      async graphql<T = unknown>(): Promise<T> { return {} as T; },
    }),
    tickets: signer,
    localStore,
    now: () => clock,
    publish: (async () => { throw new Error("never"); }) as any,
  });

  const patchB64 = Buffer.from("diff --git a/a.txt b/a.txt\n+x\n").toString("base64");
  const sub = await call(serve, "POST", "/local", { token: "alice", body: { repo: "sei-protocol/seidroid", base: BASE_SHA, patch: patchB64 } });
  assert.equal(sub.status, 200);
  const memberAfterSubmit = memberCalls;

  // Poll 5 times over 25 seconds -> only 1 membership check and 1 Actions run lookup
  for (let i = 0; i < 5; i++) {
    clock += 5_000;
    const p = await call(serve, "GET", `/local?id=${sub.body.id}`, { token: "alice" });
    assert.equal(p.status, 200);
  }
  assert.equal(memberCalls, memberAfterSubmit + 1);
  assert.equal(runCalls, 1);

  // Advance past 60s throttle -> Actions run lookup runs once more, membership still cached (< 5m)
  clock += 60_000;
  await call(serve, "GET", `/local?id=${sub.body.id}`, { token: "alice" });
  assert.equal(memberCalls, memberAfterSubmit + 1);
  assert.equal(runCalls, 2);

  // Advance past 5m membership cache -> membership refreshes
  clock += 5 * 60_000;
  await call(serve, "GET", `/local?id=${sub.body.id}`, { token: "alice" });
  assert.equal(memberCalls, memberAfterSubmit + 2);
  assert.equal(runCalls, 3);
});

test("runLocalReview retries transient poll errors with backoff and supports --resume <id>", async () => {
  const { dir, cleanup } = makeTempRepo();
  try {
    writeFileSync(path.join(dir, "x.txt"), "hello\n");
    const jobId = "11111111-2222-4333-8444-555555555555";
    let pollAttempt = 0;
    const logs: string[] = [];
    const res = await runLocalReview({
      cwd: dir,
      serviceUrl: "https://seidroid.example",
      token: "ghp_test",
      pollIntervalMs: 5,
      waitTimeoutMs: 5_000,
      log: (l) => logs.push(l),
      fetch: (async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (init?.method === "POST" && u.endsWith("/local")) {
          return new Response(JSON.stringify({ id: jobId, status: "queued", repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "standard" }), { status: 200 });
        }
        pollAttempt++;
        if (pollAttempt === 1) throw new Error("ECONNRESET");
        if (pollAttempt === 2) return new Response(JSON.stringify({ error: "bad gateway" }), { status: 502 });
        return new Response(JSON.stringify({
          id: jobId,
          status: "completed",
          repo: "sei-protocol/seidroid",
          base: BASE_SHA,
          tier: "standard",
          result: { decision: "approve", conclusion: "success", summary: "ok", findings: [], blockers: [], nonBlockers: [], preExisting: [], durationMs: 100, cost: 0.01, tier: "standard", deepCapped: false },
        }), { status: 200 });
      }) as typeof globalThis.fetch,
    });
    assert.equal(res.status, "completed");
    assert.equal(pollAttempt, 3);
    assert.ok(logs.some((l) => l.includes("ECONNRESET")));
    assert.ok(logs.some((l) => l.includes("bad gateway")));

    // Timeout error prints job id and --resume command
    await assert.rejects(
      () => runLocalReview({
        resume: jobId,
        serviceUrl: "https://seidroid.example",
        token: "ghp_test",
        pollIntervalMs: 5,
        waitTimeoutMs: 25,
        fetch: (async () => new Response(JSON.stringify({ error: "unavailable" }), { status: 503 })) as typeof globalThis.fetch,
      }),
      new RegExp(`seidroid review --local --resume ${jobId}`),
    );

    // CLI --resume skips POST /local and polls GET /local?id=<id> directly
    let out = "";
    let err = "";
    let seenOpts: any;
    const code = await runCli(
      ["review", "--local", "--resume", jobId, "--json"],
      { stdout: (t) => { out += t; }, stderr: (t) => { err += t; } },
      {
        runLocalReview: async (o) => {
          seenOpts = o;
          return {
            id: jobId,
            status: "completed",
            repo: "sei-protocol/seidroid",
            base: BASE_SHA,
            tier: "standard",
            result: { decision: "approve", conclusion: "success", summary: "resumed", findings: [], blockers: [], nonBlockers: [], preExisting: [], durationMs: 100, cost: 0.01, tier: "standard", deepCapped: false },
          };
        },
      },
    );
    assert.equal(code, 0, err);
    assert.equal(seenOpts.resume, jobId);
    assert.equal(JSON.parse(out).result.summary, "resumed");

    // Empty --resume "" fails fast without building or uploading a new patch
    await assert.rejects(
      () => runLocalReview({
        resume: "",
        cwd: dir,
        serviceUrl: "https://seidroid.example",
        token: "ghp_test",
        fetch: (async () => {
          throw new Error("should not fetch when --resume is empty");
        }) as typeof globalThis.fetch,
      }),
      /--resume requires a local review id/,
    );

    // Stalled poll fetch is aborted by AbortSignal.timeout(remaining) within waitTimeoutMs
    let seenSignal: AbortSignal | undefined;
    const t0 = Date.now();
    await assert.rejects(
      () => runLocalReview({
        resume: jobId,
        serviceUrl: "https://seidroid.example",
        token: "ghp_test",
        pollIntervalMs: 5,
        waitTimeoutMs: 60,
        fetch: (async (_url: string | URL, init?: RequestInit) => {
          seenSignal = init?.signal ?? undefined;
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal!.reason ?? new Error("aborted")));
          });
        }) as typeof globalThis.fetch,
      }),
      new RegExp(`seidroid review --local --resume ${jobId}`),
    );
    assert.ok(seenSignal?.aborted);
    assert.ok(Date.now() - t0 < 1_000);
  } finally {
    cleanup();
  }
});

test("authenticateUser returns 503 for transient GitHub /user errors and 401 for 401/403", async () => {
  const localStore = memoryLocalStore();
  const tickets = hmacTicketSigner("test-local-auth-503-secret-32-bytes");
  const baseCfg: Config = {
    owners: ["sei-protocol"],
    workflow: "sei-protocol/seidroid/.github/workflows/review.yml",
    team: "sei-protocol/eng",
    bots: [],
    checkName: "AI Review",
    trunk: "main",
    localRunnerRepo: "sei-protocol/platform",
    localWorkflow: LOCAL_WORKFLOW,
  };
  let userStatus = 502;
  const serve = handler(baseCfg, {
    verify: async () => { throw new Error("unused"); },
    publish: async () => { throw new Error("unused"); },
    bot: async () => "seidroid[bot]",
    github: async () => ({
      async rest<T = unknown>() { return { status: 200, data: {} as T }; },
      async graphql<T = unknown>() { return {} as T; },
    }),
    userClient: () => ({
      async rest<T = unknown>() { return { status: userStatus, data: {} as T }; },
      async graphql<T = unknown>() { return {} as T; },
    }),
    tickets,
    localStore,
  });

  for (const status of [0, 429, 500, 502, 503]) {
    userStatus = status;
    const res = await call(serve, "GET", "/local?id=11111111-2222-4333-8444-555555555555", { token: "alice" });
    assert.equal(res.status, 503, `expected 503 for upstream status ${status}`);
  }
  for (const status of [401, 403]) {
    userStatus = status;
    const res = await call(serve, "GET", "/local?id=11111111-2222-4333-8444-555555555555", { token: "alice" });
    assert.equal(res.status, 401, `expected 401 for upstream status ${status}`);
  }
});

test("POST /local still returns job id when post-dispatch updateJob fails", async () => {
  const inner = memoryLocalStore();
  const localStore: LocalStore = {
    ...inner,
    updateJob: async () => {
      throw new Error("simulated S3 412 exhaustion");
    },
  };
  const tickets = hmacTicketSigner("test-local-post-dispatch-update-32b");
  const baseCfg: Config = {
    owners: ["sei-protocol"],
    workflow: "sei-protocol/seidroid/.github/workflows/review.yml",
    team: "sei-protocol/eng",
    bots: [],
    checkName: "AI Review",
    trunk: "main",
    localRunnerRepo: "sei-protocol/platform",
    localWorkflow: LOCAL_WORKFLOW,
  };
  let dispatches = 0;
  const gh: GitHub = {
    async rest<T = unknown>(method: string, p: string): Promise<{ status: number; data: T }> {
      if (p.includes("/teams/eng/memberships/alice")) return { status: 200, data: { state: "active" } as T };
      if (p === "/repos/sei-protocol/seidroid") return { status: 200, data: { full_name: "sei-protocol/seidroid", default_branch: "main" } as T };
      if (p === "/repos/sei-protocol/platform") return { status: 200, data: { full_name: "sei-protocol/platform", default_branch: "main" } as T };
      if (p === `/repos/sei-protocol/seidroid/commits/${BASE_SHA}`) return { status: 200, data: { sha: BASE_SHA } as T };
      if (method === "POST" && p.includes("/dispatches")) {
        dispatches++;
        return { status: 200, data: { workflow_run_id: 777, html_url: "https://github.com/sei-protocol/platform/actions/runs/777" } as T };
      }
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> { return {} as T; },
  };
  const serve = handler(baseCfg, {
    verify: async () => { throw new Error("unused"); },
    publish: async () => { throw new Error("unused"); },
    bot: async () => "seidroid[bot]",
    github: async () => gh,
    userClient: () => ({
      async rest<T = unknown>(_m: string, p: string): Promise<{ status: number; data: T }> {
        if (p === "/user") return { status: 200, data: { login: "alice", type: "User" } as T };
        if (p === "/repos/sei-protocol/seidroid") return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
        return { status: 404, data: {} as T };
      },
      async graphql<T = unknown>(): Promise<T> { return {} as T; },
    }),
    tickets,
    localStore,
  });

  const sub = await call(serve, "POST", "/local", {
    token: "alice",
    body: { repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "standard", patch: Buffer.from("diff\n").toString("base64") },
  });
  assert.equal(sub.status, 200);
  assert.equal(dispatches, 1);
  assert.ok(sub.body.id);
  assert.equal(sub.body.runUrl, "https://github.com/sei-protocol/platform/actions/runs/777");
});

test("POST /local/patch and POST /local/result do not overwrite a concurrently terminal job or record metrics", async () => {
  const inner = memoryLocalStore();
  let raceToFailedOnNextUpdate = false;
  const localStore: LocalStore = {
    ...inner,
    updateJob: async (id, patch, onlyIf) => {
      if (raceToFailedOnNextUpdate) {
        raceToFailedOnNextUpdate = false;
        await inner.updateJob(id, { status: "failed", error: "reconciled concurrently", updatedAt: Date.now() });
      }
      return inner.updateJob(id, patch, onlyIf);
    },
  };
  const tickets = hmacTicketSigner("test-local-terminal-guard-secret-32b");
  const baseCfg: Config = {
    owners: ["sei-protocol"],
    workflow: "sei-protocol/seidroid/.github/workflows/review.yml",
    team: "sei-protocol/eng",
    bots: [],
    checkName: "AI Review",
    trunk: "main",
    localRunnerRepo: "sei-protocol/platform",
    localWorkflow: LOCAL_WORKFLOW,
  };
  let jtiCounter = 0;
  let dispatchedTicket = "";
  const gh: GitHub = {
    async rest<T = unknown>(method: string, p: string, body?: unknown): Promise<{ status: number; data: T }> {
      if (p.includes("/teams/eng/memberships/alice")) return { status: 200, data: { state: "active" } as T };
      if (p === "/repos/sei-protocol/seidroid") return { status: 200, data: { full_name: "sei-protocol/seidroid", default_branch: "main" } as T };
      if (p === "/repos/sei-protocol/platform") return { status: 200, data: { full_name: "sei-protocol/platform", default_branch: "main" } as T };
      if (p === `/repos/sei-protocol/seidroid/commits/${BASE_SHA}`) return { status: 200, data: { sha: BASE_SHA } as T };
      if (p.includes(`/compare/${WORKFLOW_SHA}...main`)) return { status: 200, data: { status: "identical" } as T };
      if (method === "POST" && p.includes("/dispatches")) {
        dispatchedTicket = (body as { inputs: { ticket: string } }).inputs.ticket;
        return { status: 200, data: { workflow_run_id: 901 } as T };
      }
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> { return {} as T; },
  };
  const runnerClaims = (): Claims => ({
    jti: `jti-${++jtiCounter}`,
    exp: Math.floor(Date.now() / 1000) + 600,
    repository: "sei-protocol/platform",
    repository_owner: "sei-protocol",
    ref: "refs/heads/main",
    sha: WORKFLOW_SHA,
    event_name: "workflow_dispatch",
    actor: "alice",
    run_id: "901",
    run_attempt: "1",
    workflow_ref: "sei-protocol/platform/.github/workflows/seidroid-local.yml@refs/heads/main",
    job_workflow_ref: `${LOCAL_WORKFLOW}@refs/heads/main`,
    job_workflow_sha: WORKFLOW_SHA,
  });
  const serve = handler(baseCfg, {
    verify: async () => runnerClaims(),
    publish: async () => { throw new Error("unused"); },
    bot: async () => "seidroid[bot]",
    github: async () => gh,
    userClient: () => ({
      async rest<T = unknown>(_m: string, p: string): Promise<{ status: number; data: T }> {
        if (p === "/user") return { status: 200, data: { login: "alice", type: "User" } as T };
        if (p === "/repos/sei-protocol/seidroid") return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
        return { status: 404, data: {} as T };
      },
      async graphql<T = unknown>(): Promise<T> { return {} as T; },
    }),
    readOnlyToken: async () => "ghs_ro",
    tickets,
    localStore,
  });

  // 1) Concurrent failure during POST /local/result does not flip failed -> completed or record metrics
  const sub1 = await call(serve, "POST", "/local", {
    token: "alice",
    body: { repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "standard", patch: Buffer.from("diff\n").toString("base64") },
  });
  assert.equal(sub1.status, 200);
  const ticket1 = dispatchedTicket;
  const patch1 = await call(serve, "POST", "/local/patch", { token: "oidc", body: { ticket: ticket1 } });
  assert.equal(patch1.status, 200);

  raceToFailedOnNextUpdate = true;
  const res1 = await call(serve, "POST", "/local/result", {
    token: "oidc",
    body: {
      ticket: ticket1,
      durationMs: 1000,
      runs: [{ role: "opus", model: "claude", turns: 1, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.01, submitted: true }],
      outcome: {
        submission: { decision: "approve", summary: "late verdict", read: 1, comments: [], blockers: [], non_blockers: [] },
      },
    },
  });
  assert.equal(res1.status, 409);
  assert.equal(res1.body.code, "already_terminal");
  const job1 = await inner.getJob(sub1.body.id);
  assert.equal(job1?.status, "failed");
  assert.equal(job1?.error, "reconciled concurrently");
  const metricsRes = await call(serve, "GET", "/metrics");
  assert.ok(!String(metricsRes.body).includes('mode="local"'));

  // 2) Concurrent failure during POST /local/patch does not flip failed -> running
  const sub2 = await call(serve, "POST", "/local", {
    token: "alice",
    body: { repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "standard", patch: Buffer.from("diff2\n").toString("base64") },
  });
  assert.equal(sub2.status, 200);
  const ticket2 = dispatchedTicket;
  raceToFailedOnNextUpdate = true;
  const patch2 = await call(serve, "POST", "/local/patch", { token: "oidc", body: { ticket: ticket2 } });
  assert.equal(patch2.status, 409);
  assert.equal(patch2.body.code, "already_terminal");
  const job2 = await inner.getJob(sub2.body.id);
  assert.equal(job2?.status, "failed");

  // 3) Early failure report before /local/patch claims and fails the job (unclaimed verdict still rejected)
  const sub3 = await call(serve, "POST", "/local", {
    token: "alice",
    body: { repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "standard", patch: Buffer.from("diff3\n").toString("base64") },
  });
  assert.equal(sub3.status, 200);
  const ticket3 = dispatchedTicket;
  const unboundVerdict = await call(serve, "POST", "/local/result", {
    token: "oidc",
    body: {
      ticket: ticket3,
      durationMs: 100,
      runs: [],
      outcome: { submission: { decision: "approve", summary: "ok", read: 1, comments: [], blockers: [], non_blockers: [] } },
    },
  });
  assert.equal(unboundVerdict.status, 403);
  const earlyFail = await call(serve, "POST", "/local/result", {
    token: "oidc",
    body: { ticket: ticket3, durationMs: 0, runs: [], outcome: { failure: "local review runner failed before review started" } },
  });
  assert.equal(earlyFail.status, 200);
  assert.equal((await inner.getJob(sub3.body.id))?.status, "failed");
  assert.equal(await inner.getPatch(sub3.body.id), undefined);
});

test("buildLocalPatch ignores diff.context=0 and diff.submodule=log and leaves .git/objects untouched", () => {
  const { dir, origin, baseSha, cleanup } = makeTempRepo();
  const applyDir = mkdtempSync(path.join(os.tmpdir(), "seidroid-apply-ctx-"));
  try {
    writeFileSync(path.join(dir, "lines.txt"), "1\n2\n3\n4\n5\n6\n7\n8\n");
    git(dir, ["add", "lines.txt"]);
    git(dir, ["commit", "-m", "add lines"]);
    const pushedBase = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["push", origin, "main"]);
    git(dir, ["update-ref", "refs/remotes/origin/main", pushedBase]);

    git(dir, ["config", "diff.context", "0"]);
    git(dir, ["config", "diff.submodule", "log"]);

    const listObjects = (): string[] => {
      const objRoot = path.join(dir, ".git", "objects");
      const out: string[] = [];
      for (const entry of readdirSync(objRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[0-9a-f]{2}$/.test(entry.name)) {
          for (const f of readdirSync(path.join(objRoot, entry.name))) {
            out.push(`${entry.name}/${f}`);
          }
        }
      }
      return out.sort();
    };
    const beforeObjects = listObjects();

    writeFileSync(path.join(dir, "lines.txt"), "1\n2\n3\nFOUR\n5\n6\n7\n8\n");
    writeFileSync(path.join(dir, "untracked-new.txt"), "should not enter real git object store\n");

    const { base, patch } = buildLocalPatch({ cwd: dir, repo: "sei-protocol/seidroid" });
    assert.equal(base, pushedBase);
    assert.notEqual(base, baseSha);
    assert.deepEqual(listObjects(), beforeObjects);
    const text = patch.toString("utf8");
    assert.ok(text.includes(" 2\n 3\n-4\n+FOUR\n 5\n 6\n"), "expected -U3 context lines despite diff.context=0");

    execFileSync("git", ["clone", origin, applyDir]);
    git(applyDir, ["checkout", pushedBase]);
    const patchFile = path.join(applyDir, ".tmp.patch");
    writeFileSync(patchFile, patch);
    execFileSync("git", ["-C", applyDir, "apply", "--binary", "--index", "-p1", patchFile]);
    assert.equal(readFileSync(path.join(applyDir, "lines.txt"), "utf8"), "1\n2\n3\nFOUR\n5\n6\n7\n8\n");
    assert.equal(readFileSync(path.join(applyDir, "untracked-new.txt"), "utf8"), "should not enter real git object store\n");
  } finally {
    rmSync(applyDir, { recursive: true, force: true });
    cleanup();
  }
});

test("GET /local stuck-job reconciliation does not overwrite a concurrent queued->running transition", async () => {
  let clock = 1_700_000_000_000;
  const inner = memoryLocalStore(() => clock);
  let raceToRunningOnNextUpdate = false;
  const localStore: LocalStore = {
    ...inner,
    updateJob: async (id, patch, onlyIf) => {
      if (raceToRunningOnNextUpdate) {
        raceToRunningOnNextUpdate = false;
        await inner.updateJob(id, { status: "running", claimedRun: "901", updatedAt: clock });
      }
      return inner.updateJob(id, patch, onlyIf);
    },
  };
  const tickets = hmacTicketSigner("test-local-reconcile-race-secret-32b");
  const cfg: Config = {
    owners: ["sei-protocol"],
    workflow: "sei-protocol/seidroid/.github/workflows/review.yml",
    team: "sei-protocol/eng",
    bots: [],
    checkName: "AI Review",
    trunk: "main",
    localRunnerRepo: "sei-protocol/platform",
    localWorkflow: LOCAL_WORKFLOW,
  };
  const gh: GitHub = {
    async rest<T = unknown>(method: string, p: string): Promise<{ status: number; data: T }> {
      if (p.includes("/teams/eng/memberships/alice")) return { status: 200, data: { state: "active" } as T };
      if (p === "/repos/sei-protocol/seidroid") return { status: 200, data: { full_name: "sei-protocol/seidroid", default_branch: "main" } as T };
      if (p === "/repos/sei-protocol/platform") return { status: 200, data: { full_name: "sei-protocol/platform", default_branch: "main" } as T };
      if (p === `/repos/sei-protocol/seidroid/commits/${BASE_SHA}`) return { status: 200, data: { sha: BASE_SHA } as T };
      if (method === "POST" && p.includes("/dispatches")) return { status: 204, data: {} as T };
      return { status: 404, data: {} as T };
    },
    async graphql<T = unknown>(): Promise<T> { return {} as T; },
  };
  const serve = handler(cfg, {
    verify: async () => { throw new Error("unused"); },
    publish: async () => { throw new Error("unused"); },
    bot: async () => "seidroid[bot]",
    github: async () => gh,
    userClient: () => ({
      async rest<T = unknown>(_m: string, p: string): Promise<{ status: number; data: T }> {
        if (p === "/user") return { status: 200, data: { login: "alice", type: "User" } as T };
        return { status: 200, data: { full_name: "sei-protocol/seidroid" } as T };
      },
      async graphql<T = unknown>(): Promise<T> { return {} as T; },
    }),
    tickets,
    localStore,
    now: () => clock,
  });

  const sub = await call(serve, "POST", "/local", {
    token: "alice",
    body: { repo: "sei-protocol/seidroid", base: BASE_SHA, tier: "standard", patch: Buffer.from("diff\n").toString("base64") },
  });
  assert.equal(sub.status, 200);

  // Advance past LOCAL_STUCK_JOB_MS; /local/patch transitions to running right before GET /local writes failed
  clock += LOCAL_STUCK_JOB_MS + 1_000;
  raceToRunningOnNextUpdate = true;
  const poll = await call(serve, "GET", `/local?id=${sub.body.id}`, { token: "alice" });
  assert.equal(poll.status, 200);
  assert.equal(poll.body.status, "running");
  assert.ok(await inner.getPatch(sub.body.id), "patch must not be deleted when reconciliation lost the race");
});
