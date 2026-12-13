import { test } from "node:test";
import assert from "node:assert/strict";
import { carriesOn, crossCheck, crossChecks, readingOf, scoutModel, scoutPrompt, settleByScouts } from "../src/scout.ts";

const inert = { read: 4, inert: true, findings: [] };

test("readingOf turns a missing or unread submission into a note that names no model", () => {
  assert.equal(readingOf("the cross-check", "no model credential: openai/gpt-x").note, "it did not finish its reading");
  assert.equal(readingOf("the cross-check", "timed out after 600s").note, "it was cut off for time before it finished its reading");
  assert.equal(readingOf("codex", { ...inert, read: 0 }).note, "it could not read the diff");
  assert.deepEqual(readingOf("codex", inert), { name: "codex", note: "", ...inert });
});

test("scoutModel reads a last :<level> as the scout's thinking level and leaves the rest of the id alone", () => {
  for (const [entry, model, thinking] of [
    ["openai/gpt-6.1-sol", "openai/gpt-6.1-sol", "high"],
    ["google-vertex/gemini-4-neon:medium", "google-vertex/gemini-4-neon", "medium"],
    ["amazon-bedrock/global.amazon.ergo-1.0", "amazon-bedrock/global.amazon.ergo-1.0", "high"],
    ["amazon-bedrock/global.amazon.ergo-1.0:off", "amazon-bedrock/global.amazon.ergo-1.0", "off"],
    ["amazon-bedrock/amazon.nova-2-lite-v1:0", "amazon-bedrock/amazon.nova-2-lite-v1:0", "high"],
    ["amazon-bedrock/amazon.nova-2-lite-v1:0:xhigh", "amazon-bedrock/amazon.nova-2-lite-v1:0", "xhigh"],
  ]) assert.deepEqual(scoutModel(entry, "high"), { model, thinking }, entry);
  for (const entry of ["google-vertex/gemini-4-neon:hgih", "google-vertex/gemini-4-neon:Medium", "google-vertex/gemini-4-neon:", ":medium"]) {
    assert.throws(() => scoutModel(entry, "high"), /names thinking level .*; use one of off, minimal, low, medium, high, xhigh, max/, entry);
  }
});

test("crossCheck labels one scout alone and several by position", () => {
  assert.equal(crossCheck(0, 1), "the cross-check");
  assert.deepEqual([0, 1, 2].map((i) => crossCheck(i, 3)), ["cross-check A", "cross-check B", "cross-check C"]);
  assert.equal(crossCheck(26, 27), "cross-check 27");
  assert.deepEqual([1, 2, 3].map(crossChecks), ["the cross-check", "both cross-checks", "all 3 cross-checks"]);
});

test("settleByScouts approves only when at least two scouts read an inert, clean diff", () => {
  const cases: {
    name: string;
    scouts: ReturnType<typeof readingOf>[];
    diffLines: number;
    want?: { read: number; summary: RegExp };
  }[] = [
    { name: "no scouts", scouts: [], diffLines: 4 },
    { name: "one clean scout", scouts: [readingOf("openai/gpt-x", inert)], diffLines: 4 },
    {
      name: "two clean scouts",
      scouts: [readingOf("openai/gpt-x", inert), readingOf("google-vertex/gemini-x", { ...inert, read: 9 })],
      diffLines: 4,
      want: { read: 4, summary: /^Settled by both cross-checks without a review turn: / },
    },
    {
      name: "three clean scouts",
      scouts: [readingOf("a", inert), readingOf("b", inert), readingOf("c", inert)],
      diffLines: 4,
      want: { read: 4, summary: /^Settled by all 3 cross-checks without a review turn: / },
    },
    { name: "one scout failed", scouts: [readingOf("a", inert), readingOf("b", "failed")], diffLines: 4 },
    { name: "one scout reported non-inert", scouts: [readingOf("a", inert), readingOf("b", { ...inert, inert: false })], diffLines: 4 },
    {
      name: "one scout reported a finding",
      scouts: [readingOf("a", inert), readingOf("b", { ...inert, findings: [{ file: "a", line: 1, severity: "low", detail: "x" }] })],
      diffLines: 4,
    },
    { name: "read part of the diff", scouts: [readingOf("a", { ...inert, read: 5 }), readingOf("b", inert)], diffLines: 5 },
    { name: "empty diff", scouts: [readingOf("a", inert), readingOf("b", inert)], diffLines: 0 },
  ];
  for (const c of cases) {
    const got = settleByScouts(c.scouts, c.diffLines);
    if (!c.want) {
      assert.equal(got, undefined, c.name);
      continue;
    }
    assert.equal(got?.decision, "approve", c.name);
    assert.equal(got?.read, c.want.read, c.name);
    assert.match(got!.summary, c.want.summary, c.name);
    assert.doesNotMatch(got!.summary, /gpt|openai|gemini|vertex/, c.name);
  }
});

test("scoutPrompt points at the diff and the submit tool", () => {
  const p = scoutPrompt({ repo: "o/r", pr: 3, diffLines: 10, fileLines: 30 });
  assert.match(p, /o\/r#3/);
  assert.match(p, /pr\.diff in your working directory, 30 lines/);
  assert.match(p, /submit_findings/);
  assert.match(p, /build constraint/);
});

test("scoutPrompt with an earlier reading points at what changed and what it found then", () => {
  const p = scoutPrompt({ repo: "o/r", pr: 3, diffLines: 10, fileLines: 30, since: { lines: 4, fileLines: 12, findings: [{ file: "a.go", line: 5, severity: "high", detail: "x\ny" }] } });
  assert.match(p, /since\.diff in your working directory, 12\s+lines/);
  assert.match(p, /pr\.diff, 30\s+lines/);
  assert.match(p, /^  high a\.go:5 — x y$/m);
  assert.match(scoutPrompt({ repo: "o/r", pr: 3, diffLines: 10, fileLines: 30, since: { lines: 4, fileLines: 12, findings: [] } }), /^  \(nothing\)$/m);
});

test("carriesOn lists every earlier finding or none", () => {
  const f = { file: "a.go", line: 1, severity: "low" as const, detail: "d" };
  assert.equal(carriesOn(Array(25).fill(f)), true);
  assert.equal(carriesOn(Array(26).fill(f)), false);
});
