import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { runCli } from "../src/cli.ts";
import type { GitHub } from "../src/github.ts";
import { buildLocalPatch, formatLocalReview, localExitCode, runLocalReview } from "../src/local.ts";
import { memoryLocalStore, s3LocalStore } from "../src/local-store.ts";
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

  // Unbound ticket is rejected on /local/result before /local/patch binds it
  assert.equal((await call(serve, "POST", "/local/result", { token: mintOidc({ run_id: "700", run_attempt: "1" }), body: { ticket: ticket1, outcome: { failure: "x" } } })).status, 403);

  // Valid runner fetches patch + read-only checkout token and binds ticket1 to run 700:1
  const fetched = await call(serve, "POST", "/local/patch", { token: mintOidc({ run_id: "700", run_attempt: "1" }), body: { ticket: ticket1 } });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.checkoutToken, "ghs_readonly_scoped");
  assert.equal(fetched.body.ask, "check auth");
  assert.equal(fetched.body.patch, patchB64);

  // Re-running a job in the same run_id (attempt 2) is allowed on /local/patch
  assert.equal((await call(serve, "POST", "/local/patch", { token: mintOidc({ run_id: "700", run_attempt: "2" }), body: { ticket: ticket1 } })).status, 200);

  // A different run_id replaying ticket1 is rejected on /local/patch and /local/result
  assert.equal((await call(serve, "POST", "/local/patch", { token: mintOidc({ run_id: "701", run_attempt: "1" }), body: { ticket: ticket1 } })).status, 403);
  assert.equal((await call(serve, "POST", "/local/result", { token: mintOidc({ run_id: "701", run_attempt: "1" }), body: { ticket: ticket1, outcome: { failure: "x" } } })).status, 403);

  // Fresh handler instance (service restart) still rejects replay via persisted LocalJob.claimedRun
  const restarted = handler(cfg, deps);
  assert.equal((await call(restarted, "POST", "/local/patch", { token: mintOidc({ run_id: "702", run_attempt: "1" }), body: { ticket: ticket1 } })).status, 403);
  assert.equal((await call(restarted, "POST", "/local/result", { token: mintOidc({ run_id: "702", run_attempt: "1" }), body: { ticket: ticket1, outcome: { failure: "x" } } })).status, 403);

  // Original bound runner posts verdict to /local/result
  const reported = await call(restarted, "POST", "/local/result", {
    token: mintOidc({ run_id: "700", run_attempt: "1" }),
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
