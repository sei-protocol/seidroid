import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluatePin, extractActionPins, isFloatingTag, isValidRef, parseLsRemote, runLsRemote, verifyActionPins } from "../src/pins.ts";

const SHA_A = "11d5960a326750d5838078e36cf38b85af677262";
const SHA_B = "df2a88e9fe4098bad09cb42c3dec7187f15861fc";
const SHA_C = "d1527c8f67ef9af357290475d4af4b0fab8f12e0";
const SHA_TAG_OBJ = "2201cc584a476d1b508be977bbe4b7d1c7a52e9c";
const SHA_OTHER = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test("extractActionPins parses workflow and composite action pins and tracks locations", () => {
  const diff = [
    "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
    "index 0000000..1111111 100644",
    "--- a/.github/workflows/ci.yml",
    "+++ b/.github/workflows/ci.yml",
    "@@ -10,4 +10,9 @@ jobs:",
    "     steps:",
    `-      - uses: actions/checkout@${SHA_OTHER} # v3`,
    `+      - uses: actions/checkout@${SHA_A.toUpperCase()} # v4.4.0`,
    `+      - uses: dtolnay/rust-toolchain@${SHA_B} # master (nightly pin)`,
    `+        uses: "actions/cache/restore@${SHA_C}" # v2.9.3\r`,
    `+      - uses: 'sei-protocol/seidroid/.github/workflows/review.yml@${SHA_A}'`,
    `+      # uses: actions/checkout@${SHA_OTHER} # commented-out`,
    "+      - uses: actions/checkout@v4",
    "+      - uses: ./local-action",
    "+      - uses: docker://alpine:3.18",
    `+      - uses: actions/checkout@${SHA_A}f # too-long`,
    "@@ -40,1 +45,2 @@ jobs:",
    `+      - uses: actions/checkout@${SHA_A} # v4.4.0`,
    "diff --git a/.github/actions/setup/action.yaml b/.github/actions/setup/action.yaml",
    "--- /dev/null",
    "+++ b/.github/actions/setup/action.yaml",
    "@@ -0,0 +1,2 @@",
    " runs:",
    `+  - uses: actions/checkout@${SHA_A} #`,
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1,0 +1,1 @@",
    `+uses: actions/checkout@${SHA_OTHER} # v1`,
  ].join("\n");

  assert.deepEqual(extractActionPins(diff), [
    {
      repo: "actions/checkout",
      sha: SHA_A,
      ref: "v4.4.0",
      locations: [
        { file: ".github/workflows/ci.yml", line: 11 },
        { file: ".github/workflows/ci.yml", line: 45 },
      ],
    },
    {
      repo: "dtolnay/rust-toolchain",
      sha: SHA_B,
      ref: "master",
      locations: [{ file: ".github/workflows/ci.yml", line: 12 }],
    },
    {
      repo: "actions/cache",
      sha: SHA_C,
      ref: "v2.9.3",
      locations: [{ file: ".github/workflows/ci.yml", line: 13 }],
    },
    {
      repo: "sei-protocol/seidroid",
      sha: SHA_A,
      locations: [{ file: ".github/workflows/ci.yml", line: 14 }],
    },
    {
      repo: "actions/checkout",
      sha: SHA_A,
      locations: [{ file: ".github/actions/setup/action.yaml", line: 2 }],
    },
  ]);
});

test("isValidRef rejects globs, control chars and invalid git ref syntax", () => {
  for (const ok of ["v4.4.0", "master", "release/v1.2", "refs/tags/v4", "refs/heads/main"]) {
    assert.equal(isValidRef(ok), true, ok);
  }
  for (const bad of ["", "*", "v4.*", "v4?", "a[0]", "https://github.com/a/b", "a..b", "-flag", "/lead", "trail/", "foo.lock", "a//b", "a@{0}", "a\nb"]) {
    assert.equal(isValidRef(bad), false, bad);
  }
});

test("isFloatingTag distinguishes floating major/minor tags from exact release tags", () => {
  for (const floating of ["v4", "v4.4", "4", "4.4", "v0", "v0.4"]) {
    assert.equal(isFloatingTag(floating), true, floating);
  }
  for (const exact of ["v4.4.0", "2.9.3", "v4.4.0-rc.1", "v1.0.0+build", "release-2026", "master"]) {
    assert.equal(isFloatingTag(exact), false, exact);
  }
});

test("evaluatePin handles lightweight tags, peeled annotated tags, branches, moved refs, mismatches and commentless pins", () => {
  const remote = parseLsRemote(
    [
      `${SHA_A}\trefs/tags/v4.4.0`,
      `${SHA_A}\trefs/tags/v4`,
      `${SHA_A}\trefs/tags/v4.4`,
      `${SHA_TAG_OBJ}\trefs/tags/v2.9.3`,
      `${SHA_C}\trefs/tags/v2.9.3^{}`,
      `${SHA_B}\trefs/heads/master`,
      `${SHA_A}\trefs/heads/dual`,
      `${SHA_B}\trefs/tags/dual`,
      `${SHA_A}\trefs/heads/v4`,
    ].join("\n"),
  );
  const loc = [{ file: ".github/workflows/ci.yml", line: 1 }];

  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_A, ref: "v4.4.0", locations: loc }, remote).status, "verified");
  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_C, ref: "v2.9.3", locations: loc }, remote).status, "verified");
  const tagObjPin = evaluatePin({ repo: "o/r", sha: SHA_TAG_OBJ, ref: "v2.9.3", locations: loc }, remote);
  assert.equal(tagObjPin.status, "mismatch");
  assert.match(tagObjPin.detail, new RegExp(SHA_C));

  const branchPin = evaluatePin({ repo: "o/r", sha: SHA_B, ref: "master", locations: loc }, remote);
  assert.equal(branchPin.status, "verified");
  assert.match(branchPin.detail, /refs\/heads\/master/);

  // Moving refs (branches and floating major/minor tags) report `moved`, not blocking `mismatch`.
  const movedBranch = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "master", locations: loc }, remote);
  assert.equal(movedBranch.status, "moved");
  assert.match(movedBranch.detail, new RegExp(`refs/heads/master now points to ${SHA_B}`));

  const movedExplicitBranch = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "refs/heads/master", locations: loc }, remote);
  assert.equal(movedExplicitBranch.status, "moved");

  const movedMinor = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "v4.4", locations: loc }, remote);
  assert.equal(movedMinor.status, "moved");
  assert.match(movedMinor.detail, new RegExp(`refs/tags/v4\\.4 now points to ${SHA_A}`));

  const movedMajor = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "refs/tags/v4", locations: loc }, remote);
  assert.equal(movedMajor.status, "moved");

  // Dual tag+branch: floating tag + branch -> moved; exact tag + branch -> mismatch.
  const movedDual = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "v4", locations: loc }, remote);
  assert.equal(movedDual.status, "moved");

  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_A, ref: "refs/tags/v4.4.0", locations: loc }, remote).status, "verified");
  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_B, ref: "refs/heads/master", locations: loc }, remote).status, "verified");

  const exactMismatch = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "v4.4.0", locations: loc }, remote);
  assert.equal(exactMismatch.status, "mismatch");
  const explicitExactMismatch = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "refs/tags/v4.4.0", locations: loc }, remote);
  assert.equal(explicitExactMismatch.status, "mismatch");

  const mismatch = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "dual", locations: loc }, remote);
  assert.equal(mismatch.status, "mismatch");
  assert.match(mismatch.detail, new RegExp(`refs/tags/dual resolves to ${SHA_B} and refs/heads/dual resolves to ${SHA_A}`));

  const missing = evaluatePin({ repo: "o/r", sha: SHA_A, ref: "v9.9.9", locations: loc }, remote);
  assert.equal(missing.status, "missing-ref");
  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_A, ref: "v9", locations: loc }, remote).status, "missing-ref");

  const noCommentTag = evaluatePin({ repo: "o/r", sha: SHA_C, locations: loc }, remote);
  assert.equal(noCommentTag.status, "verified");
  assert.match(noCommentTag.detail, /refs\/tags\/v2\.9\.3/);

  const noCommentMiss = evaluatePin({ repo: "o/r", sha: SHA_OTHER, locations: loc }, remote);
  assert.equal(noCommentMiss.status, "unverified");
});

test("verifyActionPins batches per repo, reports ls-remote failures as unverified, and enforces cap and total timeout", async () => {
  const diff = [
    "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
    "--- a/.github/workflows/ci.yml",
    "+++ b/.github/workflows/ci.yml",
    "@@ -1,0 +1,5 @@",
    `+      - uses: actions/checkout@${SHA_A} # v4.4.0`,
    `+      - uses: actions/checkout@${SHA_B} # v4`,
    `+      - uses: dtolnay/rust-toolchain@${SHA_B} # master`,
    `+      - uses: private/action@${SHA_C} # v1`,
    `+      - uses: actions/setup-node@${SHA_A} # https://example.com`,
  ].join("\n");

  const calls: { repo: string; patterns: readonly string[] }[] = [];
  const report = await verifyActionPins(diff, {
    lsRemote: async (repo, patterns) => {
      calls.push({ repo, patterns });
      if (repo === "actions/checkout") return `${SHA_A}\trefs/tags/v4.4.0\n${SHA_A}\trefs/tags/v4\n`;
      if (repo === "dtolnay/rust-toolchain") return `${SHA_B}\trefs/heads/master\n`;
      throw new Error("authentication failed");
    },
  });

  assert.equal(report.omitted, 0);
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.find((c) => c.repo === "actions/checkout")?.patterns,
    ["refs/tags/v4.4.0", "refs/tags/v4.4.0^{}", "refs/heads/v4.4.0", "refs/tags/v4", "refs/tags/v4^{}", "refs/heads/v4"],
  );
  assert.deepEqual(
    report.pins.map((p) => [p.repo, p.ref ?? null, p.status]),
    [
      ["actions/checkout", "v4.4.0", "verified"],
      ["actions/checkout", "v4", "moved"],
      ["dtolnay/rust-toolchain", "master", "verified"],
      ["private/action", "v1", "unverified"],
      ["actions/setup-node", "https://example.com", "unverified"],
    ],
  );

  // Cap on distinct pins.
  const capped = await verifyActionPins(diff, {
    maxPins: 2,
    lsRemote: async () => `${SHA_A}\trefs/tags/v4.4.0\n${SHA_B}\trefs/tags/v4\n`,
  });
  assert.equal(capped.pins.length, 2);
  assert.equal(capped.omitted, 3);

  // Commentless pin queries --heads --tags (empty patterns).
  const noCommentDiff = [
    "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
    "--- a/.github/workflows/ci.yml",
    "+++ b/.github/workflows/ci.yml",
    "@@ -1,0 +1,1 @@",
    `+      - uses: actions/checkout@${SHA_A}`,
  ].join("\n");
  let gotPatterns: readonly string[] | undefined;
  const noComment = await verifyActionPins(noCommentDiff, {
    lsRemote: async (_, patterns) => {
      gotPatterns = patterns;
      return `${SHA_A}\trefs/tags/v4.4.0\n`;
    },
  });
  assert.deepEqual(gotPatterns, []);
  assert.equal(noComment.pins[0]?.status, "verified");

  // Total timeout marks remaining repos unverified without calling lsRemote for them.
  let invoked = 0;
  const timedOut = await verifyActionPins(diff, {
    concurrency: 1,
    totalTimeoutMs: 25,
    lsRemote: async () => {
      invoked++;
      await new Promise((r) => setTimeout(r, 40));
      return `${SHA_A}\trefs/tags/v4.4.0\n`;
    },
  });
  assert.equal(invoked, 1);
  assert.equal(timedOut.pins[2]?.status, "unverified");
  assert.match(timedOut.pins[2]?.detail ?? "", /timed out/);
});

test("runLsRemote ignores repo-local git config when called from inside a checkout", async () => {
  const target = mkdtempSync(path.join(tmpdir(), "seidroid-pins-target-"));
  const checkout = mkdtempSync(path.join(tmpdir(), "seidroid-pins-checkout-"));
  const prevCwd = process.cwd();
  try {
    const gitIn = (dir: string, ...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      }).trim();
    gitIn(target, "init", "-b", "main");
    writeFileSync(path.join(target, "a.txt"), "hello\n");
    gitIn(target, "add", "a.txt");
    gitIn(target, "commit", "-m", "init");
    const commitSha = gitIn(target, "rev-parse", "HEAD");
    gitIn(target, "tag", "v1.0.0");
    gitIn(target, "tag", "-a", "v1.1.0", "-m", "annotated release");

    // Poison a separate checkout's local .git/config to redirect target's URL to a broken path,
    // simulating actions/checkout writing http.<url>.extraheader into the workspace repo config.
    gitIn(checkout, "init", "-b", "main");
    gitIn(checkout, "config", `url./nonexistent-redirect/.insteadOf`, target);
    assert.throws(() => execFileSync("git", ["ls-remote", "--", target], { cwd: checkout, stdio: "pipe" }));

    process.chdir(checkout);
    const stdout = await runLsRemote(target, ["refs/tags/v1.0.0", "refs/tags/v1.0.0^{}", "refs/tags/v1.1.0", "refs/tags/v1.1.0^{}", "refs/heads/main"], 5_000);
    const remote = parseLsRemote(stdout);
    const loc = [{ file: ".github/workflows/ci.yml", line: 1 }];
    assert.equal(evaluatePin({ repo: "o/r", sha: commitSha, ref: "v1.0.0", locations: loc }, remote).status, "verified");
    assert.equal(evaluatePin({ repo: "o/r", sha: commitSha, ref: "v1.1.0", locations: loc }, remote).status, "verified");
    assert.equal(evaluatePin({ repo: "o/r", sha: commitSha, ref: "main", locations: loc }, remote).status, "verified");
  } finally {
    process.chdir(prevCwd);
    rmSync(target, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});
