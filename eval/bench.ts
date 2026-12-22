import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { runGoCheck, touchedGoModules } from "../src/gocheck.ts";
import { lay, readyShell, recordInputs, scout, scoutTimeout } from "../src/job.ts";
import { verifyActionPins, type ActionPinReport } from "../src/pins.ts";
import { formatReconcile, MAX_INLINE_STANDARDS, type Request, type ScoutReading } from "../src/prompt.ts";
import { run, writeAtomic } from "../src/run.ts";
import { scoutsFor } from "../src/scout.ts";

const { values } = parseArgs({
  options: {
    repo: { type: "string", default: "sei-protocol/sei-chain" },
    pr: { type: "string" },
    base: { type: "string" },
    head: { type: "string" },
    work: { type: "string", default: "review" },
    out: { type: "string" },
    home: { type: "string" },
    "go-modcache": { type: "string", default: "" },
    "go-version": { type: "string", default: "" },
    "review-model": { type: "string", default: "anthropic/claude-opus-5-5" },
    "scout-models": { type: "string", default: "openai/gpt-6.2-sol" },
    thinking: { type: "string", default: "high" },
    "timeout-seconds": { type: "string", default: "900" },
    "scout-timeout-minutes": { type: "string", default: "10" },
    arm: { type: "string", default: "baseline" },
    rep: { type: "string", default: "1" },
  },
});

if (!values.pr || !values.base || !values.head || !values.out) {
  console.error("Usage: bench.ts --pr <n> --base <sha> --head <sha> --out <dir> [options]");
  process.exit(1);
}

const repo = values.repo;
const pr = Number(values.pr);
const baseSha = values.base;
const headSha = values.head;
const work = path.resolve(values.work);
const out = path.resolve(values.out);
const home = values.home ? path.resolve(values.home) : "";
const timeoutMs = Number(values["timeout-seconds"]) * 1000;
const scoutMs = scoutTimeout(values["scout-timeout-minutes"], timeoutMs);
const reviewModel = values["review-model"];
const scoutList = values["scout-models"].split(",").map((s) => s.trim()).filter(Boolean);
const scouts = scoutsFor("standard", scoutList, values.thinking);

const started = Date.now();
const phases: Record<string, number> = { startedAt: started };
const writePhases = () => {
  phases.totalMs = Date.now() - started;
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "phases.json"), JSON.stringify(phases, null, 2));
};

// Fetch PR title and body read-only from public GitHub API.
let title = `PR #${pr}`;
let body = "";
try {
  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "User-Agent": "seidroid-eval" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${pr}`, { headers, signal: AbortSignal.timeout(15_000) });
  if (res.ok) {
    const data = (await res.json()) as { title?: string; body?: string | null };
    if (data.title) title = data.title;
    if (data.body) body = data.body;
  }
} catch (e) {
  console.log(`::warning::could not fetch PR metadata: ${e instanceof Error ? e.message : String(e)}`);
}

const pull = { number: pr, state: "open", title, body, labels: [], base: { sha: baseSha }, head: { sha: headSha } };

let t = Date.now();
const { diff, diffLines, fileLines, hasStandards, standards, base, changedPaths } = lay(work, pull, "REVIEW.md");
phases.layMs = Date.now() - t;
recordInputs(out, work, pull);

const shellOpts: Record<string, string> = {
  home,
  out,
  prepare: "",
  warm: "",
  "go-modcache": values["go-modcache"],
  "go-version": values["go-version"],
  "go-mod-download": "true",
};
const shell = readyShell(shellOpts, work, { prepare: 5 * 60_000, warm: 10 * 60_000, by: Date.now() + scoutMs });
const shellReadyFile = shell.home !== undefined ? path.join(out, "shell-ready.json") : undefined;
if (shellReadyFile) {
  rmSync(shellReadyFile, { force: true });
  shell.ready.then(
    () => {
      phases.shellReadyMs = Date.now() - started;
      writeAtomic(shellReadyFile, JSON.stringify({ ready: true, goReady: shell.goReady }));
    },
    () => {
      phases.shellReadyMs = Date.now() - started;
      writeAtomic(shellReadyFile, JSON.stringify({ ready: true, goReady: false }));
    },
  );
}
process.chdir(work);

let scoutsPromise: Promise<ScoutReading[]> = Promise.resolve([]);
let checkPromise: Promise<void> = Promise.resolve();
const checkStop = new AbortController();
try {
  const pinsCheck = verifyActionPins(diff).catch((): ActionPinReport => ({ pins: [], omitted: 0 }));
  const scoutFile = scouts.length > 0 ? path.join(out, "scouts-ready.json") : undefined;
  if (scoutFile) rmSync(scoutFile, { force: true });
  const scoutStart = Date.now();
  const scoutDeadlineMs = scouts.length > 0 ? scoutStart + scoutMs : undefined;
  phases.scoutStartMs = scoutStart - started;
  scoutsPromise =
    scouts.length > 0
      ? scout({
          models: scouts,
          request: { repo, pr, diffLines, fileLines, hasStandards },
          work,
          out,
          base,
          head: headSha,
          timeoutMs: scoutMs,
          transcript: false,
        })
          .then((readings) => {
            phases.scoutMs = Date.now() - scoutStart;
            if (scoutFile) writeAtomic(scoutFile, JSON.stringify({ text: formatReconcile(readings, true) }));
            return readings;
          })
          .catch((e) => {
            phases.scoutMs = Date.now() - scoutStart;
            console.log(`::warning::scouts failed: ${e instanceof Error ? e.message : String(e)}`);
            if (scoutFile) writeAtomic(scoutFile, JSON.stringify({ text: "" }));
            return [] as ScoutReading[];
          })
      : Promise.resolve([] as ScoutReading[]);

  const hasGoTargets = Boolean(shell.home && shell.goModCache) && touchedGoModules(path.join(work, "tree"), changedPaths).length > 0;
  const checkFile = hasGoTargets ? path.join(out, "checks-ready.json") : undefined;
  const checkTimeoutMs = Math.min(120_000, scoutMs);
  const checkDeadlineMs = hasGoTargets ? Date.now() + Math.min(180_000, scoutMs) : undefined;
  if (checkFile) {
    rmSync(checkFile, { force: true });
    checkPromise = shell.ready
      .then(async () => {
        if (!shell.goReady || !shell.home || !shell.goModCache) {
          writeAtomic(checkFile, JSON.stringify({ text: "" }));
          return;
        }
        const res = await runGoCheck({
          tree: path.join(work, "tree"),
          home: shell.home,
          goModCache: shell.goModCache,
          changedPaths,
          timeoutMs: checkTimeoutMs,
          signal: checkStop.signal,
        });
        phases.goCheckMs = res.durationMs;
        phases.goCheckFailed = res.outcome === "failed" ? 1 : 0;
        writeAtomic(checkFile, JSON.stringify({ text: res.message }));
      })
      .catch(() => {
        writeAtomic(checkFile, JSON.stringify({ text: "" }));
      });
  }

  t = Date.now();
  const actionPins = await pinsCheck;
  phases.pinsWaitMs = Date.now() - t;

  const request: Request = {
    repo,
    pr,
    diffLines,
    hasTree: true,
    hasStandards,
    hasShell: shell.home !== undefined,
    goVersion: shell.goModCache && values["go-version"] ? values["go-version"] : undefined,
    includeNits: false,
    actionPins,
    inlineStandards: hasStandards && standards.length <= MAX_INLINE_STANDARDS ? standards : undefined,
    scouts: [],
    threads: [],
  };
  const dir = path.join(out, "review");
  t = Date.now();
  phases.reviewStartMs = t - started;
  await run({
    role: "review",
    request,
    outDir: dir,
    model: reviewModel,
    thinking: values.thinking,
    timeoutMs: timeoutMs + (scouts.length > 0 ? scoutMs : hasGoTargets ? checkTimeoutMs : 0),
    home: shell.home,
    goModCache: shell.goModCache,
    scoutFile,
    scoutDeadlineMs,
    checkFile,
    checkDeadlineMs,
    shellReadyFile,
    transcript: false,
  });
  phases.reviewMs = Date.now() - t;
} finally {
  checkStop.abort();
  await Promise.all([scoutsPromise.catch(() => {}), checkPromise.catch(() => {})]);
  shell.stop();
  await shell.ready;
  writePhases();
}

const runJsonPath = path.join(out, "review", "run.json");
const subPath = path.join(out, "review", "submission.json");
const runJson = existsSync(runJsonPath) ? JSON.parse(readFileSync(runJsonPath, "utf8")) : {};
const sub = existsSync(subPath) ? JSON.parse(readFileSync(subPath, "utf8")) : {};
const blockers = (sub.blockers?.length ?? 0) + (sub.inline_comments?.filter((c: any) => c.severity === "blocker").length ?? 0);
console.log(
  `EVAL arm=${values.arm} pr=${pr} rep=${values.rep} totalMs=${phases.totalMs} scoutMs=${phases.scoutMs} shellWaitMs=${phases.shellReadyWaitMs} reviewMs=${phases.reviewMs} modelMs=${runJson.modelMs} toolMs=${runJson.toolMs} turns=${runJson.turns} cmds=${runJson.commands?.length ?? 0} decision=${sub.decision ?? "NONE"} blockers=${blockers}`,
);
