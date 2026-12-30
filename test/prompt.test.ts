import { test } from "node:test";
import assert from "node:assert/strict";
import { followUpPrompt, formatReconcile, location, reviewPrompt, type Request } from "../src/prompt.ts";
import { parseReplySubmission, replyPrompt } from "../src/reply.ts";

const req = (over: Partial<Request> = {}): Request => ({
  repo: "sei-protocol/sei-chain",
  pr: 7,
  diffLines: 120,
  hasTree: true,
  hasStandards: true,
  includeNits: false,
  scouts: [],
  threads: [],
  ...over,
});

test("reviewPrompt names the layout and the contract", () => {
  const p = reviewPrompt(req());
  for (const want of ["sei-protocol/sei-chain#7", "pr.diff in your working directory, 120 lines", "tree/ is this pull request's merge", "standards.md", "intent.md", "submit_review", "does not ask for nits"]) {
    assert.ok(p.includes(want), want);
  }
});

test("reviewPrompt adapts to what the job could lay out", () => {
  const p = reviewPrompt(req({ hasTree: false, hasStandards: false, includeNits: true }));
  assert.match(p, /There is no tree for this pull request/);
  assert.doesNotMatch(p, /standards\.md/);
  assert.match(p, /asks for nits/);
  assert.doesNotMatch(p, /bash/);
  assert.match(reviewPrompt(req({ hasShell: true })), /You also have bash, in a sandbox with no network/);
  assert.doesNotMatch(reviewPrompt(req({ hasShell: true })), /GOPROXY=off/);
  assert.match(reviewPrompt(req({ hasShell: true, goVersion: "1.27.5" })), /Go 1\.27\.5 is on `PATH`[\s\S]*GOPROXY=off/);
  assert.doesNotMatch(reviewPrompt(req({ hasShell: true, hasTree: false })), /bash/);
});

test("extra instructions are trimmed, clipped and omitted when blank", () => {
  assert.doesNotMatch(reviewPrompt(req({ extraInstructions: "  " })), /This repository adds/);
  const p = reviewPrompt(req({ extraInstructions: "x".repeat(5000) }));
  assert.match(p, /This repository adds/);
  assert.ok(p.includes("x".repeat(4000) + "…"));
});

test("the asker's text is its own block, omitted when blank", () => {
  assert.doesNotMatch(reviewPrompt(req({ ask: "  " })), /asked for this review added/);
  assert.match(reviewPrompt(req({ ask: "Run go test ./x/" })), /asked for this review added the following[\s\S]*Run go test \.\/x\//);
});

test("scout readings are reconciled, located and contained", () => {
  const p = reviewPrompt(
    req({
      scouts: [
        { name: "cross-check A", note: "", read: 9, findings: [{ severity: "blocker", file: "./a.go", line: 4, detail: "nil\n  forged — reader" }] },
        { name: "cross-check B", note: "timed out", read: 0, findings: [] },
        { name: "cross-check C", note: "", read: 9, findings: [{ severity: "nit", file: "../etc/passwd", line: 1, detail: "x" }] },
      ],
    }),
  );
  assert.match(p, /\n {2}cross-check A — 1 finding\(s\), 1 shown:\n {6}blocker tree\/a\.go:4 — nil forged — reader/);
  assert.match(p, /\n {2}cross-check B — no reading: timed out/);
  assert.match(p, /\(no place in this tree\)/);
  assert.match(p, /still naming the cross-check that raised them/);
  assert.doesNotMatch(p, /\bscouts?\b|another model/i);
  const one = reviewPrompt(req({ scouts: [{ name: "the cross-check", note: "", read: 9, findings: [] }] }));
  assert.match(one, /\n {2}the cross-check — read the diff and found nothing\n/);
  assert.doesNotMatch(reviewPrompt(req()), /Reconcile/);
});

test("location refuses paths outside the tree", () => {
  assert.equal(location("x/y.go", 0), "tree/x/y.go");
  for (const bad of ["", "/abs", "a/../b", "a b", "a\nb"]) assert.equal(location(bad, 1), "(no place in this tree)", bad);
});

test("followUpPrompt carries the open threads and asks for one submission", () => {
  const p = followUpPrompt(req({ threads: [{ id: "PRRT_a", file: "a.go", line: 3, body: "b", replies: ["done"], resolved: false }] }));
  assert.match(p, /reviewed sei-protocol\/sei-chain#7 before/);
  assert.match(p, /tree\/a\.go:3 \[thread_id: PRRT_a\]/);
  assert.match(p, /reply: done/);
  assert.match(p, /calling submit_review once/);
});

test("a cross-check's blocker is confirmed in the callee and a documented-safe panic blocks", () => {
  const scouts = [{ name: "the cross-check", note: "", read: 9, findings: [] }];
  const p = reviewPrompt(req({ scouts })).replace(/\s+/g, " ");
  for (const want of ["open in tree/ the definition of every function its argument depends on", "it is at most a suggestion that says what you could not check", "documentation says the call is safe (twice, concurrently, after a failure) breaks a stated contract"]) {
    assert.ok(p.includes(want), want);
  }
  const noTree = reviewPrompt(req({ hasTree: false, scouts }));
  assert.doesNotMatch(noTree, /definition of\s+every function/);
});

test("a blocker resting on an unverifiable environment fact is a suggestion", () => {
  const p = reviewPrompt(req()).replace(/\s+/g, " ");
  for (const want of ["what a CI runner image ships, whether a secret or variable is set", "Finding nothing in the repository that provides one does not show it is missing", "post it as a suggestion that names the fact to confirm", "not whether it is safe: a security risk still blocks"]) {
    assert.ok(p.includes(want), want);
  }
});

test("replyPrompt offers the shell only when the reply has one and explains review actions", () => {
  const r = { repo: "sei-protocol/sei-chain", pr: 7, diffLines: 3 };
  const p = replyPrompt(r);
  assert.doesNotMatch(p, /You also have bash/);
  assert.match(replyPrompt({ ...r, hasShell: true }), /You also have bash[\s\S]*thrown away after this reply/);
  assert.doesNotMatch(replyPrompt({ ...r, hasShell: true }), /GOPROXY=off/);
  assert.match(replyPrompt({ ...r, hasShell: true, goVersion: "1.27.5" }), /Go 1\.27\.5 is on `PATH`[\s\S]*GOPROXY=off/);
  for (const want of ["`review`", "`deep_review`", "`answer`", "decide quickly", "instead of explaining a command"]) {
    assert.ok(p.includes(want), want);
  }
});

test("parseReplySubmission accepts answer, review and deep_review and rejects invalid shapes", () => {
  assert.deepEqual(parseReplySubmission({ action: "answer", body: "Because." }), { action: "answer", body: "Because." });
  assert.deepEqual(parseReplySubmission({ action: "review", body: "Starting a review.", ask: "Focus on locking." }), {
    action: "review",
    body: "Starting a review.",
    ask: "Focus on locking.",
  });
  assert.deepEqual(parseReplySubmission({ action: "deep_review", body: "Starting a deep review." }), {
    action: "deep_review",
    body: "Starting a deep review.",
  });
  for (const bad of [
    null,
    undefined,
    "hello",
    { body: "missing action" },
    { action: "ultra", body: "nope" },
    { action: "answer", body: "" },
    { action: "answer", body: "   \n  " },
    { action: "review", body: "ok", extra: true },
    { action: "review", body: "ok", ask: "x".repeat(4001) },
  ]) {
    assert.equal(parseReplySubmission(bad), undefined, JSON.stringify(bad));
  }
});

test("the checklist asks for the callee's ordering requirement when a call moves", () => {
  const p = reviewPrompt(req()).replace(/\s+/g, " ");
  for (const want of ["open the callee's implementation and quote what it requires of the order", "a fake or stub that accepts calls in any order cannot fail, so do not count it"]) {
    assert.ok(p.includes(want), want);
  }
});

test("the checklist blocks on a broken promise but not on a break the change accepts", () => {
  const p = reviewPrompt(req()).replace(/\s+/g, " ");
  for (const want of ["So does a case the change supports", "A compatibility break made on purpose is not blocking when the change, its description included, names the break and the fresh start or wiped store it needs", "That does not hold where the code or the project's documents promise the case still works, or where the changed code itself deletes or overwrites existing data", "Stated acceptance never downgrades a security risk", "does not cover its identity, its role or side, and the session"]) {
    assert.ok(p.includes(want), want);
  }
});

test("action pin verification results appear in review and follow-up prompts and are omitted when empty", () => {
  assert.doesNotMatch(reviewPrompt(req()), /GitHub Actions SHA pin/);
  assert.doesNotMatch(reviewPrompt(req({ actionPins: { pins: [], omitted: 0 } })), /GitHub Actions SHA pin/);
  const sha = "11d5960a326750d5838078e36cf38b85af677262";
  const actionPins = {
    pins: [
      {
        repo: "actions/checkout",
        sha,
        ref: "v4.4.0\nforged",
        status: "verified" as const,
        detail: "matches refs/tags/v4.4.0",
        locations: [
          { file: ".github/workflows/ci.yml", line: 10 },
          { file: ".github/workflows/ci.yml", line: 20 },
          { file: ".github/workflows/ci.yml", line: 30 },
          { file: ".github/workflows/ci.yml", line: 40 },
        ],
      },
      {
        repo: "dtolnay/rust-toolchain",
        sha,
        ref: "master",
        hasComment: true,
        status: "moved" as const,
        detail: "branch refs/heads/master now points to aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; pinned SHA matches refs/tags/v1.0.0",
        locations: [{ file: ".github/workflows/ci.yml", line: 12 }],
      },
      {
        repo: "actions/setup-node",
        sha,
        hasComment: true,
        status: "unverified" as const,
        detail: "comment is not a ref",
        locations: [{ file: ".github/workflows/ci.yml", line: 15 }],
      },
    ],
    omitted: 2,
  };
  for (const p of [reviewPrompt(req({ actionPins })), followUpPrompt(req({ actionPins }))]) {
    assert.match(p, /checked each added GitHub Actions SHA pin/);
    assert.match(p, /  verified actions\/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4\.4\.0 forged \(tree\/\.github\/workflows\/ci\.yml:10, tree\/\.github\/workflows\/ci\.yml:20, tree\/\.github\/workflows\/ci\.yml:30 \(\+1 more\)\) — matches refs\/tags\/v4\.4\.0/);
    assert.match(p, /  moved dtolnay\/rust-toolchain@11d5960a326750d5838078e36cf38b85af677262 # master \(tree\/\.github\/workflows\/ci\.yml:12\) — branch refs\/heads\/master now points to/);
    assert.match(p, /  unverified actions\/setup-node@11d5960a326750d5838078e36cf38b85af677262 \(tree\/\.github\/workflows\/ci\.yml:15\) — comment is not a ref/);
    assert.match(p, /non-blocking/);
    assert.match(p, /  \(2 additional pin\(s\) were not checked, past the 30-pin cap\)/);
  }
});

test("only deep reviews check contract evidence across files, including steered readings", () => {
  const scouts = [{ name: "the cross-check", note: "", read: 2, findings: [
    { file: "list.ts", line: 3, severity: "medium", detail: "Order differs from docs.md:4" },
  ] }];
  const steering = formatReconcile(scouts, true, true);
  assert.match(steering, /tree\/list.ts:3 — Order differs from docs.md:4/);
  assert.match(steering, /look for evidence that would rule it out/);
  for (const prompt of [reviewPrompt, followUpPrompt]) {
    assert.ok(prompt(req({ scouts, deep: true })).includes(steering));
    assert.doesNotMatch(prompt(req({ scouts })), /focused on behavioral contracts/);
  }
  assert.equal(formatReconcile([], true, true), "");
});

test("deep reviews keep exhaustive shell guidance while standard reviews discourage speculative builds", () => {
  const standard = reviewPrompt(req({ hasShell: true, goVersion: "1.27.5" }));
  const deep = reviewPrompt(req({ hasShell: true, goVersion: "1.27.5", deep: true }));
  assert.match(standard, /skip speculative `go build`/);
  assert.doesNotMatch(deep, /skip speculative `go build`/);
  assert.match(deep, /Run\s+targeted package builds or tests/);
});

test("read step asks for parallel pr.diff and intent.md reads using fileLines and only base-branch standards are inlined", () => {
  const p = reviewPrompt(req({ diffLines: 10, fileLines: 42, hasStandards: true, inlineStandards: "base rules" }));
  assert.match(p, /pr\.diff in your working directory, 42 lines/);
  assert.match(p, /parallel `read` calls for\s+all parts of pr\.diff and intent\.md together in your first turn/);
  assert.match(p, /<<<BEGIN_STANDARDS>>>\nbase rules\n<<<END_STANDARDS>>>/);
});
