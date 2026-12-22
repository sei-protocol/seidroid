import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { lay, readyShell, recordInputs, scout, scoutTimeout } from "../src/job.ts";
import { verifyActionPins, type ActionPinReport } from "../src/pins.ts";
import type { Request } from "../src/prompt.ts";
import { run } from "../src/run.ts";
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

const repo = values.repo;
const pr = Number(values.pr);
const baseSha = values.base!;
const headSha = values.head!;
const work = path.resolve(values.work);
const out = path.resolve(values.out!);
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
const { diff, diffLines, fileLines, hasStandards, base } = lay(work, pull, "REVIEW.md");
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
process.chdir(work);

try {
  const pinsCheck = verifyActionPins(diff).catch((): ActionPinReport => ({ pins: [], omitted: 0 }));
  t = Date.now();
  phases.scoutStartMs = t - started;
  const readings = await scout({
    models: scouts,
    request: { repo, pr, diffLines, fileLines, hasStandards },
    work,
    out,
    base,
    head: headSha,
    timeoutMs: scoutMs,
    transcript: false,
  });
  phases.scoutMs = Date.now() - t;

  t = Date.now();
  const actionPins = await pinsCheck;
  phases.pinsWaitMs = Date.now() - t;

  t = Date.now();
  await shell.ready;
  phases.shellReadyWaitMs = Date.now() - t;

  const request: Request = {
    repo,
    pr,
    diffLines,
    hasTree: true,
    hasStandards,
    hasShell: shell.home !== undefined,
    goVersion: shell.goReady && values["go-version"] ? values["go-version"] : undefined,
    includeNits: false,
    actionPins,
    scouts: readings,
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
    timeoutMs,
    home: shell.home,
    goModCache: shell.goModCache,
    transcript: false,
  });
  phases.reviewMs = Date.now() - t;
} finally {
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
