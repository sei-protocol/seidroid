import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluatePin, extractActionPins, isFloatingTag, isValidRef, parseCommentRef, parseLsRemote, runLsRemote, verifyActionPins } from "../src/pins.ts";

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
    `+      - uses: dtolnay/rust-toolchain@${SHA_B} # master`,
    `+        uses: "actions/cache/restore@${SHA_C}" # v2.9.3 (pinned)\r`,
    `+      - uses: 'sei-protocol/seidroid/.github/workflows/review.yml@${SHA_A}'`,
    `+      - uses: actions/checkout@${SHA_A} # required for checkout`,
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
      hasComment: true,
      locations: [
        { file: ".github/workflows/ci.yml", line: 11 },
        { file: ".github/workflows/ci.yml", line: 45 },
      ],
    },
    {
      repo: "dtolnay/rust-toolchain",
      sha: SHA_B,
      ref: "master",
      hasComment: true,
      locations: [{ file: ".github/workflows/ci.yml", line: 12 }],
    },
    {
      repo: "actions/cache",
      sha: SHA_C,
      ref: "v2.9.3",
      hasComment: true,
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
      hasComment: true,
      locations: [{ file: ".github/workflows/ci.yml", line: 15 }],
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

test("parseCommentRef accepts version tags, explicit refs and single-token names, and rejects prose", () => {
  assert.equal(parseCommentRef("v4"), "v4");
  assert.equal(parseCommentRef("v4.4.0"), "v4.4.0");
  assert.equal(parseCommentRef("4.1.2 (latest)"), "4.1.2");
  assert.equal(parseCommentRef("v2.9.3-rc.1 pinned"), "v2.9.3-rc.1");
  assert.equal(parseCommentRef("refs/tags/v4.4.0 pinned"), "refs/tags/v4.4.0");
  assert.equal(parseCommentRef("refs/heads/main nightly"), "refs/heads/main");
  assert.equal(parseCommentRef("master"), "master");
  assert.equal(parseCommentRef("main"), "main");
  assert.equal(parseCommentRef("release/v1.2"), "release/v1.2");
  for (const prose of ["", "required for checkout", "pinned for reproducibility", "master (nightly pin)", "2024-01-15 snapshot", "v4-beta extra", "https://example.com", "v4.*"]) {
    assert.equal(parseCommentRef(prose), undefined, prose);
  }
});

test("evaluatePin handles lightweight tags, peeled annotated tags, branches, moved refs, tag precedence, mismatches and prose/commentless pins", () => {
  const remote = parseLsRemote(
    [
      `${SHA_A}\trefs/tags/v4.4.0`,
      `${SHA_A}\trefs/tags/v4`,
      `${SHA_A}\trefs/tags/v4.4`,
      `${SHA_C}\trefs/tags/v4.3.0`,
      `${SHA_C}\trefs/tags/v4.4.1`,
      `${SHA_OTHER}\trefs/tags/v3.0.0`,
      `${SHA_B}\trefs/tags/v4.experimental`,
      `${SHA_TAG_OBJ}\trefs/tags/ci-test`,
      `${SHA_TAG_OBJ}\trefs/tags/v2.9.3`,
      `${SHA_C}\trefs/tags/v2.9.3^{}`,
      `${SHA_B}\trefs/heads/master`,
      `${SHA_A}\trefs/heads/dual`,
      `${SHA_B}\trefs/tags/dual`,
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

  // Moving refs report `moved` only with positive evidence (SHA matches another advertised tag,
  // in the same series for floating tags); otherwise they report `unverified`.
  const movedMajor = evaluatePin({ repo: "o/r", sha: SHA_C, ref: "v4", locations: loc }, remote);
  assert.equal(movedMajor.status, "moved");
  assert.match(movedMajor.detail, /refs\/tags\/v4 now points to .*matches refs\/tags\/v4\./);

  const movedExplicitMajor = evaluatePin({ repo: "o/r", sha: SHA_C, ref: "refs/tags/v4", locations: loc }, remote);
  assert.equal(movedExplicitMajor.status, "moved");

  const movedMinor = evaluatePin({ repo: "o/r", sha: SHA_C, ref: "v4.4", locations: loc }, remote);
  assert.equal(movedMinor.status, "moved");
  assert.match(movedMinor.detail, /matches refs\/tags\/v4\.4\.1/);

  // Floating tag whose SHA only matches a different series (v3.0.0), a non-release tag (v4.experimental), or no tag -> unverified.
  const wrongSeries = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "v4", locations: loc }, remote);
  assert.equal(wrongSeries.status, "unverified");
  assert.match(wrongSeries.detail, /history was not checked/);

  const nonReleaseSeries = evaluatePin({ repo: "o/r", sha: SHA_B, ref: "v4", locations: loc }, remote);
  assert.equal(nonReleaseSeries.status, "unverified");
  assert.match(nonReleaseSeries.detail, /history was not checked/);

  const unknownFloating = evaluatePin({ repo: "o/r", sha: SHA_B, ref: "v4.4", locations: loc }, remote);
  assert.equal(unknownFloating.status, "unverified");
  assert.match(unknownFloating.detail, /history was not checked/);

  // Branch moved: SHA matching an advertised release tag -> moved; SHA matching only a non-release tag (ci-test) -> unverified.
  const movedBranchWithTag = evaluatePin({ repo: "o/r", sha: SHA_C, ref: "master", locations: loc }, remote);
  assert.equal(movedBranchWithTag.status, "moved");
  assert.match(movedBranchWithTag.detail, new RegExp(`refs/heads/master now points to ${SHA_B}; pinned SHA matches refs/tags/`));

  const movedExplicitBranchWithTag = evaluatePin({ repo: "o/r", sha: SHA_C, ref: "refs/heads/master", locations: loc }, remote);
  assert.equal(movedExplicitBranchWithTag.status, "moved");

  const movedBranchNoEvidence = evaluatePin({ repo: "o/r", sha: SHA_TAG_OBJ, ref: "master", locations: loc }, remote);
  assert.equal(movedBranchNoEvidence.status, "unverified");
  assert.match(movedBranchNoEvidence.detail, /history was not checked/);

  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_A, ref: "refs/tags/v4.4.0", locations: loc }, remote).status, "verified");
  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_B, ref: "refs/heads/master", locations: loc }, remote).status, "verified");

  const exactMismatch = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "v4.4.0", locations: loc }, remote);
  assert.equal(exactMismatch.status, "mismatch");
  const explicitExactMismatch = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "refs/tags/v4.4.0", locations: loc }, remote);
  assert.equal(explicitExactMismatch.status, "mismatch");

  // Tag takes precedence over a branch of the same name.
  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_B, ref: "dual", locations: loc }, remote).status, "verified");
  const dualBranchSha = evaluatePin({ repo: "o/r", sha: SHA_A, ref: "dual", locations: loc }, remote);
  assert.equal(dualBranchSha.status, "mismatch");
  assert.match(dualBranchSha.detail, new RegExp(`refs/tags/dual resolves to ${SHA_B}`));
  const dualOther = evaluatePin({ repo: "o/r", sha: SHA_OTHER, ref: "dual", locations: loc }, remote);
  assert.equal(dualOther.status, "mismatch");
  assert.match(dualOther.detail, new RegExp(`refs/tags/dual resolves to ${SHA_B}`));

  const missing = evaluatePin({ repo: "o/r", sha: SHA_A, ref: "v9.9.9", locations: loc }, remote);
  assert.equal(missing.status, "missing-ref");
  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_A, ref: "v9", locations: loc }, remote).status, "missing-ref");
  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_A, ref: "refs/tags/v9.9.9", locations: loc }, remote).status, "missing-ref");
  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_A, ref: "refs/heads/missing", locations: loc }, remote).status, "missing-ref");

  // Unresolved bare single-word tokens (e.g. `# pinned`, `# nonexistent`) stay `unverified`, not `missing-ref`.
  const pinnedWord = evaluatePin({ repo: "o/r", sha: SHA_A, ref: "pinned", hasComment: true, locations: loc }, remote);
  assert.equal(pinnedWord.status, "unverified");
  assert.match(pinnedWord.detail, /did not match any tag or branch/);
  assert.equal(evaluatePin({ repo: "o/r", sha: SHA_A, ref: "nonexistent", hasComment: true, locations: loc }, remote).status, "unverified");

  const prose = evaluatePin({ repo: "o/r", sha: SHA_A, hasComment: true, locations: loc }, remote);
  assert.equal(prose.status, "unverified");
  assert.equal(prose.detail, "comment is not a ref");

  const noCommentTag = evaluatePin({ repo: "o/r", sha: SHA_C, locations: loc }, remote);
  assert.equal(noCommentTag.status, "verified");
  assert.match(noCommentTag.detail, /refs\/tags\//);

  const noCommentMiss = evaluatePin({ repo: "o/r", sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", locations: loc }, remote);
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
    `+      - uses: actions/setup-node@${SHA_A} # required for node`,
  ].join("\n");

  const calls: { repo: string; patterns: readonly string[] }[] = [];
  const report = await verifyActionPins(diff, {
    lsRemote: async (repo, patterns) => {
      calls.push({ repo, patterns });
      if (repo === "actions/checkout") return `${SHA_A}\trefs/tags/v4.4.0\n${SHA_A}\trefs/tags/v4\n${SHA_B}\trefs/tags/v4.3.0\n`;
      if (repo === "dtolnay/rust-toolchain") return `${SHA_B}\trefs/heads/master\n`;
      throw new Error("authentication failed");
    },
  });

  assert.equal(report.omitted, 0);
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.find((c) => c.repo === "actions/checkout")?.patterns,
    ["refs/tags/v4.4.0", "refs/tags/v4.4.0^{}", "refs/heads/v4.4.0", "refs/tags/v4", "refs/tags/v4^{}", "refs/heads/v4", "refs/tags/v4.*"],
  );
  assert.deepEqual(
    calls.find((c) => c.repo === "dtolnay/rust-toolchain")?.patterns,
    ["refs/tags/master", "refs/tags/master^{}", "refs/heads/master", "refs/tags/*"],
  );
  assert.deepEqual(
    report.pins.map((p) => [p.repo, p.ref ?? null, p.status]),
    [
      ["actions/checkout", "v4.4.0", "verified"],
      ["actions/checkout", "v4", "moved"],
      ["dtolnay/rust-toolchain", "master", "verified"],
      ["private/action", "v1", "unverified"],
      ["actions/setup-node", null, "unverified"],
    ],
  );
  assert.equal(report.pins[4]?.detail, "comment is not a ref");

  // Single-word non-ref (`# pinned`) and date-like comment (`# 2024-01-15 snapshot`) never become `missing-ref`.
  const nonRefDiff = [
    "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
    "--- a/.github/workflows/ci.yml",
    "+++ b/.github/workflows/ci.yml",
    "@@ -1,0 +1,2 @@",
    `+      - uses: actions/checkout@${SHA_A} # pinned`,
    `+      - uses: actions/checkout@${SHA_A} # 2024-01-15 snapshot`,
  ].join("\n");
  const nonRefReport = await verifyActionPins(nonRefDiff, {
    lsRemote: async () => `${SHA_A}\trefs/tags/v4.1.0\n`,
  });
  assert.deepEqual(
    nonRefReport.pins.map((p) => [p.ref ?? null, p.status]),
    [
      ["pinned", "unverified"],
      [null, "unverified"],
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

test("every workflow uses: reference is pinned to a 40-char commit SHA with an exact semver comment", () => {
  const dir = ".github/workflows";
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
  assert.ok(files.length > 0);
  const pinned = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]+(?:\/[^\s@'"#]+)?@[0-9a-f]{40} # v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
  let checked = 0;
  for (const file of files) {
    const lines = readFileSync(path.join(dir, file), "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (/^\s*#/.test(line)) continue;
      const m = /^\s*(?:-\s+)?uses:[ \t]+(.*)$/.exec(line);
      if (!m) continue;
      const ref = m[1]!.trim();
      if (ref.startsWith("./") || ref.startsWith("docker://")) continue;
      checked++;
      assert.match(ref, pinned, `${dir}/${file}:${i + 1}: unpinned or inconsistent uses: ${ref}`);
    }
  }
  assert.ok(checked > 0);
});
