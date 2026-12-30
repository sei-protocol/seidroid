import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { cacheConfig, cacheTar, resolveCachePaths } from "./cache.ts";
import { all, client, type GitHub } from "./github.ts";
import { goConfig, goEnv, hasCachedModules } from "./go.ts";
import { changedPathsBetween, changedPathsStaged, loadStandards } from "./guides.ts";
import type { PriorThread } from "./history.ts";
import { verifyActionPins, type ActionPinReport } from "./pins.ts";
import { DIFF, formatReconcile, INTENT, MAX_INLINE_STANDARDS, SINCE, STANDARDS, TREE, type Request, type ScoutReading } from "./prompt.ts";
import { MARKER } from "./render.ts";
import { githubIdToken, hasSession, run, sha256, unavailable, writeAtomic } from "./run.ts";
import { bwrapArgs, canSandbox, type Jail } from "./sandbox.ts";
import { parseReplySubmission, QUESTION } from "./reply.ts";
import { carriesOn, crossCheck, DEEP_REVIEW, readingOf, ScoutSubmission, scoutsFor, type ScoutModel, type ScoutRequest, type Tier } from "./scout.ts";
import { scanSecrets } from "./secrets.ts";
import { MAX_SESSION, pack, unpack } from "./session.ts";
import { changedLines, clip, guidelinesPath, lineCount, oneLine } from "./text.ts";
import { TICKET_FORMAT } from "./ticket.ts";

/** Event is the part of a workflow run's trigger the guard reads. */
export interface Event {
  name: string;
  actor: string;
  payload: any;
}

export interface GuardOptions {
  phrase: string;
  skipLabel: string;
  reReviewOnPush: boolean;
  allowedBots: readonly string[];
  /** In shadow, v1 answers comments, so seidroid only reviews. */
  shadow: boolean;
}

/** Gate is the guard's answer: whether to review or to reply, and the pull request and comment it is for. */
export interface Gate {
  run: boolean;
  reply: boolean;
  reason: string;
  pr: number;
  head: string;
  comment: number;
  /** ask is what the comment that asked for this review says beside the command. */
  ask: string;
  /** tier is standard or deep for a review run. */
  tier: Tier;
  /** deepCapped is true when a deep review request was downgraded to standard by the daily cap. */
  deepCapped: boolean;
}

export type Allow = (pr: number, comment?: number, tier?: Tier, ticket?: string) => Promise<{ actor: boolean; author: boolean; tier?: Tier; head?: string; requester?: string; ask?: string; deepCapped?: boolean; deepCap?: number }>;

/** OwnReviews reports whether seidroid has reviewed a pull request, read from its own check runs. */
export type OwnReviews = (pr: number) => Promise<boolean>;

const PUSH_ACTIONS = ["opened", "reopened", "ready_for_review", "synchronize"];

/** commands are a comment's lines, normalised for matching a command: whitespace collapsed, lower case, no leading @. */
const commands = (body: string): string[] => body.split("\n").map((l) => l.trim().split(/\s+/).join(" ").toLowerCase().replace(/^@/, ""));

/** bare is the trigger phrase without its @, which a command may leave out. */
const bare = (phrase: string): string => phrase.toLowerCase().replace(/^@/, "");

/** requestedTier returns the review tier a comment asks for, or undefined when it does not ask for a review. */
export function requestedTier(body: string, phrase: string): Tier | undefined {
  const ls = commands(body);
  const command = `${bare(phrase)} review`;
  if (ls.includes(`${command} deep`)) return "deep";
  if (ls.includes(command)) return "standard";
  return undefined;
}

/** requested reports whether a comment asks for a review: a line holding just the phrase, with or without its @, and "review" (optionally "deep"). */
export const requested = (body: string, phrase: string): boolean => requestedTier(body, phrase) !== undefined;

const MAX_ASK = 4000;

/** besides is a review request's text without its command lines, trimmed and clipped. */
export const besides = (body: string, phrase: string): string => {
  const command = `${bare(phrase)} review`;
  const deep = `${command} deep`;
  const ls = commands(body);
  return clip(body.split("\n").filter((_, i) => ls[i] !== command && ls[i] !== deep).join("\n").trim(), MAX_ASK);
};

/** reserved reports whether a comment holds a review command seidroid v1 handles, such as "review close". */
const reserved = (body: string, phrase: string): boolean => {
  const close = `${bare(phrase)} review close`;
  return commands(body).some((line) => line === close || line.startsWith(`${close} `));
};

const OWN_MARKERS = Object.values(MARKER);
/** ownComment reports whether a comment or review body carries one of seidroid's own markers. */
const ownComment = (body: string): boolean => OWN_MARKERS.some((m) => body.includes(m));

/** commentOf is the pull request a comment event is on, with the comment and its author, or undefined for any other event. */
function commentOf(ev: Event): { pr: number; body: string; id: number; bot: boolean } | undefined {
  const p = ev.payload;
  if (ev.name === "issue_comment" && p.action === "created" && p.issue?.pull_request) {
    return { pr: p.issue.number, body: p.comment.body ?? "", id: p.comment.id, bot: p.comment.user?.type === "Bot" };
  }
  if (ev.name === "pull_request_review_comment" && p.action === "created") {
    return { pr: p.pull_request.number, body: p.comment.body ?? "", id: p.comment.id, bot: p.comment.user?.type === "Bot" };
  }
  if (ev.name === "pull_request_review" && p.action === "submitted") {
    return { pr: p.pull_request.number, body: p.review.body ?? "", id: p.review.id, bot: p.review.user?.type === "Bot" };
  }
  return undefined;
}

/**
 * guard decides whether this event earns a review. A push reviews a ready, same-repository pull request once, and
 * every later push only with re-review on push, and a push to an open pull request only when both its author and
 * whoever pushed are on the team or allowed bots; otherwise each later review, even one to lift a change request,
 * waits for a team member or an allowed bot to ask by comment, as they may at any time. Any other comment from a
 * team member that mentions the phrase earns a reply, outside shadow. In shadow, v1 posts its reviews as the same
 * App, so seidroid's own reviews are read from its check runs instead.
 */
export async function guard(ev: Event, o: GuardOptions, gh: GitHub, allow: Allow, ownReviews: OwnReviews): Promise<Gate> {
  const deny = (pr: number, reason: string): Gate => ({ run: false, reply: false, reason, pr, head: "", comment: 0, ask: "", tier: "standard", deepCapped: false });
  const admit = (reason: string, tier: Tier = "standard", deepCapped = false): Gate => ({ run: true, reply: false, reason, pr, head: p.head.sha, comment: 0, ask: "", tier, deepCapped });
  if (ev.name === "workflow_dispatch") {
    const inputs = ev.payload.inputs ?? {};
    const dispatchPr = Number(inputs.pr);
    if (!Number.isSafeInteger(dispatchPr) || dispatchPr <= 0) return deny(0, "workflow_dispatch requires a positive integer pr input");
    const rawTicket = typeof inputs.ticket === "string" ? inputs.ticket.trim() : "";
    if (!rawTicket) return deny(dispatchPr, "workflow_dispatch requires a signed trigger ticket");
    if (!TICKET_FORMAT.test(rawTicket)) return deny(dispatchPr, "workflow_dispatch ticket is malformed");
    if (process.env.GITHUB_ACTIONS === "true") process.stdout.write(`::add-mask::${rawTicket}\n`);
    let res: Awaited<ReturnType<Allow>>;
    try {
      res = await allow(dispatchPr, undefined, undefined, rawTicket);
    } catch (e) {
      if (e instanceof ServiceError && e.status >= 400 && e.status < 500 && e.status !== 429) {
        return deny(dispatchPr, `workflow_dispatch ticket rejected: ${e.message}`);
      }
      throw e;
    }
    if (!res.actor) return deny(dispatchPr, "workflow_dispatch requester may not ask seidroid");
    const base = `/repos/${ev.payload.repository.full_name}`;
    const pull = await gh.rest<any>("GET", `${base}/pulls/${dispatchPr}`);
    if (pull.status !== 200) throw new Error(`could not read pull request ${dispatchPr}: ${pull.status}`);
    const p = pull.data;
    if (p.state !== "open") return deny(dispatchPr, "the pull request is closed");
    if (p.head.repo?.id !== p.base.repo.id) return deny(dispatchPr, "the pull request comes from a fork");
    if (o.skipLabel && p.labels.some((l: { name: string }) => l.name === o.skipLabel)) return deny(dispatchPr, `the pull request has ${o.skipLabel}`);
    const effectiveTier: Tier = res.tier === "deep" ? "deep" : "standard";
    const deepCapped = res.deepCapped === true;
    const ask = typeof res.ask === "string" ? clip(res.ask.trim(), MAX_ASK) : "";
    const who = res.requester || ev.actor;
    const why = deepCapped
      ? `${who} triggered a deep review via API, but the daily limit was reached; running a standard review instead`
      : `${who} triggered a ${effectiveTier === "deep" ? "deep " : ""}review via API`;
    return { run: true, reply: false, reason: why, pr: dispatchPr, head: res.head || p.head.sha, comment: 0, ask, tier: effectiveTier, deepCapped };
  }
  const asked = commentOf(ev);
  const tier = asked ? requestedTier(asked.body, o.phrase) : undefined;
  const question = asked !== undefined && tier === undefined;
  const react = !o.shadow && ev.name === "issue_comment" && asked ? asked.id : undefined;
  let pr: number;
  if (ev.name === "pull_request") {
    pr = ev.payload.pull_request.number;
    if (!PUSH_ACTIONS.includes(ev.payload.action)) return deny(pr, `${ev.payload.action} does not start a review`);
  } else if (asked) {
    pr = asked.pr;
    if (asked.bot && ownComment(asked.body)) return deny(pr, "seidroid ignores its own comments");
    if (question) {
      if (!asked.body.toLowerCase().includes(o.phrase.toLowerCase()) || reserved(asked.body, o.phrase)) return deny(pr, "the comment does not ask seidroid anything");
      if (o.shadow) return deny(pr, "in shadow, seidroid leaves comments to v1");
      if (asked.bot) return deny(pr, "seidroid does not answer bots");
    }
    if (asked.bot && !o.allowedBots.includes(ev.actor)) return deny(pr, `${ev.actor} may not ask seidroid`);
  } else {
    return deny(0, `${ev.name} does not start a review`);
  }
  const base = `/repos/${ev.payload.repository.full_name}`;
  const pull = await gh.rest<any>("GET", `${base}/pulls/${pr}`);
  if (pull.status !== 200) throw new Error(`could not read pull request ${pr}: ${pull.status}`);
  const p = pull.data;
  if (p.state !== "open") return deny(pr, "the pull request is closed");
  if (p.head.repo?.id !== p.base.repo.id) return deny(pr, "the pull request comes from a fork");
  if (question) {
    if (!(await allow(pr, react)).actor) return deny(pr, `${ev.actor} may not ask seidroid`);
    return { run: false, reply: true, reason: `${ev.actor} asked seidroid`, pr, head: p.head.sha, comment: asked.id, ask: "", tier: "standard", deepCapped: false };
  }
  if (o.skipLabel && p.labels.some((l: { name: string }) => l.name === o.skipLabel)) return deny(pr, `the pull request has ${o.skipLabel}`);
  if (asked) {
    let effectiveTier: Tier = tier!;
    let deepCapped = false;
    if (tier === "deep") {
      const res = await allow(pr, react, "deep");
      if (!res.actor) return deny(pr, `${ev.actor} may not ask seidroid`);
      if (res.deepCapped || res.tier === "standard") {
        effectiveTier = "standard";
        deepCapped = true;
      }
    } else if (!asked.bot) {
      if (!(await allow(pr, react)).actor) return deny(pr, `${ev.actor} may not ask seidroid`);
    }
    const why = deepCapped
      ? `${ev.actor} asked for a deep review, but the daily limit was reached; running a standard review instead`
      : `${ev.actor} asked for a ${effectiveTier === "deep" ? "deep " : ""}review`;
    return { ...admit(why, effectiveTier, deepCapped), comment: asked.id, ask: asked.bot ? "" : besides(asked.body, o.phrase) };
  }
  if (p.draft) return deny(pr, "the pull request is a draft");
  const { actor, author } = await allow(pr);
  if (!author) return deny(pr, `${p.user.login} is not on the team, so a team member must ask for this review`);
  const pushed = pushStarted(ev);
  if (pushed) {
    const unlisted = [p.user.login, ev.actor].find((login: string) => login.endsWith("[bot]") && !o.allowedBots.includes(login));
    if (unlisted) return deny(pr, `${unlisted} is not an allowed bot, so a team member must ask for this review`);
    if (!actor) return deny(pr, `${ev.actor}, who pushed, is not on the team, so a team member must ask for this review`);
    // GitHub may still answer with the head this push replaced; any other head is a newer push's.
    const { before, pull_request: { head } } = ev.payload;
    if (p.head.sha !== head.sha && p.head.sha !== before) return deny(pr, "a newer push replaced this one, and its own run answers for it");
    p.head.sha = head.sha;
  }
  if (!(o.shadow ? await ownReviews(pr) : await reviewed(gh, base, pr))) return admit("the pull request has no review yet");
  if (o.reReviewOnPush && pushed) return admit("a push re-reviews");
  return deny(pr, `the pull request was already reviewed; comment ${o.phrase} review to ask for another`);
}

/** pushStarted reports whether a push to an open pull request started this run. */
const pushStarted = (ev: Pick<Event, "name" | "payload">): boolean => ev.name === "pull_request" && ev.payload.action === "synchronize";

/** reviewed reports whether this App has left a review on the pull request. */
async function reviewed(gh: GitHub, base: string, pr: number): Promise<boolean> {
  const reviews = await all<{ body: string; user: { type: string } }>(gh, `${base}/pulls/${pr}/reviews`);
  return reviews.some((r) => r.user.type === "Bot" && (r.body ?? "").startsWith(MARKER.verdict));
}

/** reviewedOf reports whether seidroid's check runs record a review, as /history answers it. */
export function reviewedOf(history: { conclusion?: unknown }): boolean {
  if (history.conclusion === undefined) throw new Error("the seidroid service does not report its latest review; it predates this workflow");
  return history.conclusion !== null;
}

const THREADS = `query($owner: String!, $repo: String!, $pr: Int!, $after: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $pr) { reviewThreads(first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { id isResolved path line originalLine comments(first: 50) { nodes { body author { __typename } } } }
  } } }
}`;

/** priorThreads reads the finding threads seidroid opened on the pull request, with their replies. */
export async function priorThreads(gh: GitHub, owner: string, repo: string, pr: number): Promise<PriorThread[]> {
  const out: PriorThread[] = [];
  let after: string | null = null;
  for (let page = 0; page < 10; page++) {
    const data: any = await gh.graphql(THREADS, { owner, repo, pr, after });
    const threads = data.repository.pullRequest.reviewThreads;
    for (const t of threads.nodes) {
      const [first, ...replies] = t.comments.nodes as { body: string; author: { __typename: string } | null }[];
      if (first?.author?.__typename !== "Bot" || !first.body.startsWith(MARKER.finding)) continue;
      out.push({
        id: t.id,
        file: t.path,
        line: t.line ?? t.originalLine ?? 0,
        body: first.body.slice(MARKER.finding.length).trim(),
        replies: replies.map((r) => r.body),
        resolved: t.isResolved,
      });
    }
    if (!threads.pageInfo.hasNextPage) break;
    after = threads.pageInfo.endCursor;
  }
  return out;
}

/**
 * earlierFindings reads seidroid's earlier findings on the pull request: its finding threads, or in
 * shadow, where those threads are v1's, what its own check runs recorded. It reads none in shadow
 * when the service cannot answer.
 */
export async function earlierFindings(gh: GitHub, url: string, owner: string, repo: string, pr: number, shadow: boolean): Promise<PriorThread[]> {
  if (!shadow) return priorThreads(gh, owner, repo, pr);
  try {
    const { threads } = await service(url, "/history", { pr });
    return Array.isArray(threads) ? threads : [];
  } catch (e) {
    console.log(`::warning::could not read seidroid's earlier findings: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

/** ServiceError is a non-OK response from the seidroid service, carrying its HTTP status and any machine-readable code. */
export class ServiceError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(route: string, status: number, error: string, code?: string) {
    super(`seidroid ${route} answered ${status}: ${error}`);
    this.status = status;
    this.code = code;
  }
}

/** service calls a seidroid service route under a fresh OIDC token issued for the service's origin, and returns its answer. */
export async function service(url: string, route: string, body: unknown): Promise<any> {
  const res = await fetch(new URL(route, url), {
    method: "POST",
    headers: { Authorization: `Bearer ${await githubIdToken(new URL(url).origin)}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const got = await res.json().catch(() => undefined);
  const obj = typeof got === "object" && got !== null ? (got as Record<string, unknown>) : {};
  if (!res.ok) throw new ServiceError(route, res.status, typeof obj.error === "string" ? obj.error : "", typeof obj.code === "string" ? obj.code : undefined);
  return got;
}

/** send calls /publish or /reply on the seidroid service, returning undefined when the pull request is no longer open. */
export async function send(url: string, route: "/publish" | "/reply", body: unknown): Promise<any | undefined> {
  try {
    return await service(url, route, body);
  } catch (e) {
    if (e instanceof ServiceError && e.status === 409 && e.code === "pr_closed") return undefined;
    throw e;
  }
}

const git = (dir: string, ...args: string[]): string => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 1 << 30 });

/** lay writes what the prompts name into work: the diff, the base-commit standards and agent guides, and the pull request's intent. */
export function lay(work: string, pull: any, guidelines = "REVIEW.md"): { diff: string; diffLines: number; fileLines: number; hasStandards: boolean; standards: string; intent: string; base: string } {
  const tree = path.join(work, TREE);
  const base = git(tree, "merge-base", pull.base.sha, pull.head.sha).trim();
  const diff = git(tree, "diff", "--no-ext-diff", `${base}..${pull.head.sha}`);
  writeFileSync(path.join(work, DIFF), diff);
  const standards = loadStandards(tree, pull.base.sha, changedPathsBetween(tree, base, pull.head.sha), guidelines);
  if (standards) writeFileSync(path.join(work, STANDARDS), standards);
  else rmSync(path.join(work, STANDARDS), { force: true });
  const intent = `# ${pull.title}\n\n${pull.body ?? ""}\n`;
  writeFileSync(path.join(work, INTENT), intent);
  return { diff, diffLines: changedLines(diff), fileLines: lineCount(diff), hasStandards: standards !== "", standards, intent, base };
}

/** SCOUTED is the file in a review session that records what each scout last read. */
const SCOUTED = "scouts.json";
const Sha = Type.String({ pattern: "^[0-9a-f]{40}([0-9a-f]{24})?$" });
const Scouted = Type.Object({ head: Sha, base: Sha, readings: Type.Record(Type.String(), ScoutSubmission) }, { additionalProperties: false });
export type Scouted = Static<typeof Scouted>;

/** lastScouted is what the scouts read at the last review in a restored session, or undefined when there is none. */
export function lastScouted(sessionDir?: string): Scouted | undefined {
  if (!sessionDir || !hasSession(sessionDir)) return undefined;
  try {
    const s: unknown = JSON.parse(readFileSync(path.join(sessionDir, SCOUTED), "utf8"));
    return Value.Check(Scouted, s) ? s : undefined;
  } catch {
    return undefined;
  }
}

/**
 * changesSince is the pull request's diff from last.head to head, with last.head first rebased
 * onto base so that what the base branch brought in is left out. It is undefined when last.head
 * is not in the tree or does not rebase cleanly, as after a force-push.
 */
export function changesSince(tree: string, last: Scouted, base: string, head: string): string | undefined {
  try {
    const rebased = git(tree, "merge-tree", "--write-tree", `--merge-base=${last.base}`, base, last.head).split("\n")[0];
    return git(tree, "diff", "--no-ext-diff", rebased, head);
  } catch {
    return undefined;
  }
}

/**
 * FULL_READ_ABOVE is the most changed lines a pull request may have for a scout to read only what
 * changed since its last reading; above it, a scout that reads only the change anchors on what it
 * found before and misses what reading the whole diff again finds.
 */
export const FULL_READ_ABOVE = 500;

/** readsSince is whether a scout reads only a change of changed lines rather than all diffLines again: when the diff is at most FULL_READ_ABOVE and the change small next to it. */
export const readsSince = (changed: number, diffLines: number): boolean => diffLines <= FULL_READ_ABOVE && changed <= diffLines / 4;

/**
 * scoutPlan is how a scout that read an earlier head reads this one, given what changed since
 * (undefined when that is unknown) and whether the base is the one it read against: on the same
 * base it keeps its reading when nothing changed and reads the change on its own when readsSince
 * it; otherwise it reads the whole diff.
 */
export function scoutPlan(diff: string | undefined, sameBase: boolean, diffLines: number): "keep" | "since" | "whole" {
  if (diff === undefined || !sameBase) return "whole";
  if (diff === "") return "keep";
  return readsSince(changedLines(diff), diffLines) ? "since" : "whole";
}

/** readAll is whether got is a reading of at least the asked lines, so the next push can build on it. */
export const readAll = (got: ScoutSubmission | string, asked: number): got is ScoutSubmission =>
  Value.Check(ScoutSubmission, got) && got.read > 0 && got.read >= asked;

/**
 * scout gets a reading from each scout model. When sessionDir holds what the scouts read at an
 * earlier head, a scout that read that head keeps its reading or reads only the change (SINCE)
 * along with what it found then, as scoutPlan allows and when carriesOn those findings; every
 * other scout reads the whole diff.
 * Each reading of everything a scout was asked to read is kept in sessionDir for the next push,
 * under its model and thinking level, so a scout at another level reads afresh.
 * A model this job has no credential for is left out, with a notice, as if it were not listed.
 * A scout still reading after timeoutMs is stopped, with a notice, and the others' readings go on.
 */
const SCOUT_GRACE_MS = 15_000;

export async function scout(o: { models: ScoutModel[]; request: ScoutRequest; work: string; out: string; sessionDir?: string; base: string; head: string; timeoutMs: number; deadlineMs?: number; onReady?: (readings: ScoutReading[]) => void; transcript: boolean; cli?: string }): Promise<ScoutReading[]> {
  const models = o.models.filter(({ model }) => {
    const missing = unavailable(model);
    if (missing) console.log(`::notice::scout ${model} is skipped: ${missing}`);
    return !missing;
  });
  // Contract checks must neither inherit nor replace a general reading of the same head.
  const sessionDir = o.request.deep ? undefined : o.sessionDir;
  const last = lastScouted(sessionDir);
  const diff = last && changesSince(path.join(o.work, TREE), last, o.base, o.head);
  const plan = last ? scoutPlan(diff, last.base === o.base, o.request.diffLines) : "whole";
  if (plan === "since") writeFileSync(path.join(o.work, SINCE), diff!);
  const cutoff = o.deadlineMs ?? Date.now() + o.timeoutMs;
  const completed: (ScoutReading | undefined)[] = models.map(() => undefined);
  let published = false;
  const publish = (readings: ScoutReading[]) => {
    if (published) return;
    published = true;
    o.onReady?.(readings);
  };
  const cutoffTimer = o.onReady
    ? setTimeout(() => {
        try {
          publish(
            models.map(
              (_, i) => completed[i] ?? readingOf(crossCheck(i, models.length), `timed out after ${o.timeoutMs / 1000}s`),
            ),
          );
        } catch (e) {
          console.log(`::warning::scout cutoff publish failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }, Math.max(0, cutoff - Date.now()))
    : undefined;
  cutoffTimer?.unref();
  try {
    const runs = await Promise.all(
      models.map(async ({ model, thinking }, i): Promise<{ got: ScoutSubmission | string; asked: number }> => {
        const earlier = plan === "whole" ? undefined : last!.readings[`${model}:${thinking}`];
        if (earlier && plan === "keep") {
          completed[i] = readingOf(crossCheck(i, models.length), earlier);
          return { got: earlier, asked: earlier.read };
        }
        const sinceLines = earlier && carriesOn(earlier.findings) ? Math.max(1, changedLines(diff!)) : undefined;
        const request = sinceLines === undefined ? o.request : { ...o.request, since: { lines: sinceLines, fileLines: lineCount(diff!), findings: earlier!.findings } };
        const dir = path.join(o.out, `scout-${i}`);
        await run({ role: "scout", request, outDir: dir, model, thinking, timeoutMs: o.deadlineMs !== undefined ? Math.max(1, cutoff - Date.now()) : o.timeoutMs, transcript: o.transcript, cli: o.cli });
        const got = (submitted(dir) as ScoutSubmission | undefined) ?? failed(dir);
        if (typeof got === "string" && got.startsWith("timed out")) console.log(`::notice::scout ${model} is cut off after ${o.timeoutMs / 1000}s; the review goes on without it`);
        completed[i] = readingOf(crossCheck(i, models.length), got);
        return { got, asked: sinceLines ?? o.request.diffLines };
      }),
    );
    if (sessionDir) {
      const readings = Object.fromEntries(models.flatMap(({ model, thinking }, i) => (readAll(runs[i].got, runs[i].asked) ? [[`${model}:${thinking}`, runs[i].got]] : [])));
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(path.join(sessionDir, SCOUTED), JSON.stringify({ head: o.head, base: o.base, readings }));
    }
    const finalReadings = models.map((_, i) => readingOf(crossCheck(i, models.length), runs[i].got));
    publish(finalReadings);
    return finalReadings;
  } finally {
    if (cutoffTimer) clearTimeout(cutoffTimer);
  }
}

/** scoutTimeout is how long each scout may read: scout-timeout-minutes, never more than the review's timeoutMs, which it is when unset. */
export function scoutTimeout(minutes: string | undefined, timeoutMs: number): number {
  if (!minutes) return timeoutMs;
  const n = Number(minutes);
  if (!(n > 0)) throw new Error(`scout-timeout-minutes must be a positive number of minutes, not ${minutes}`);
  return Math.min(n * 60_000, timeoutMs);
}

/** keepsTranscripts is whether the runs keep their transcripts: only for a repository known to be private, since anyone can read a public one's artifacts. */
export const keepsTranscripts = (o: Record<string, string>): boolean => o.private === "true";

/** recordInputs writes inputs.json to out: the commits reviewed and the SHA-256 of each file laid in work for the model to read. */
export function recordInputs(out: string, work: string, pull: any): void {
  const files = [DIFF, STANDARDS, INTENT, QUESTION].filter((f) => existsSync(path.join(work, f)));
  const sha = Object.fromEntries(files.map((f) => [f, sha256(readFileSync(path.join(work, f)))]));
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "inputs.json"), JSON.stringify({ base: pull.base.sha, head: pull.head.sha, sha256: sha }));
}

const MAX_SAID = 8_000;
const MAX_THREAD = 20;
const MAX_EARLIER = 30;
const MAX_EARLIER_SAID = 2_000;

interface Said {
  id: number;
  in_reply_to_id?: number;
  user: { login: string } | null;
  body?: string | null;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  diff_hunk?: string;
  created_at?: string;
  submitted_at?: string;
}

const who = (c: Said): string => c.user?.login ?? "ghost";
const said = (c: Said, max = MAX_SAID): string => `**${who(c)}:**\n\n${clip(c.body ?? "", max)}\n`;

/**
 * earlier is the pull request's conversation before at, oldest first and only the latest
 * MAX_EARLIER of it: comments, review bodies and comments on the code, less those skip names.
 */
async function earlier(gh: GitHub, base: string, pr: number, at: string, code: Said[], skip: (c: Said) => boolean): Promise<string[]> {
  const [comments, reviews] = await Promise.all([all<Said>(gh, `${base}/issues/${pr}/comments`), all<Said>(gh, `${base}/pulls/${pr}/reviews`)]);
  const talk = [
    ...comments.map((c) => ({ at: c.created_at, text: said(c, MAX_EARLIER_SAID), c })),
    ...reviews.filter((r) => r.body).map((r) => ({ at: r.submitted_at, text: said(r, MAX_EARLIER_SAID), c: r })),
    ...code.map((c) => ({ at: c.created_at, text: `**${who(c)}** on ${c.path}, line ${c.line ?? c.original_line}:\n\n${clip(c.body ?? "", MAX_EARLIER_SAID)}\n`, c })),
  ].filter((t) => t.at !== undefined && t.at < at && !skip(t.c));
  talk.sort((a, b) => a.at!.localeCompare(b.at!));
  const shown = talk.slice(-MAX_EARLIER).map((t) => t.text);
  if (shown.length === 0) return [];
  const dropped = talk.length - shown.length;
  return ["# The conversation so far", "", ...(dropped > 0 ? [`(${dropped} earlier comments are not shown.)`, ""] : []), ...shown, ""];
}

/**
 * conversation is what the reply needs to read: the pull request's conversation so far, then
 * the comment to answer, with the review thread it ends when it was left on the code.
 */
export async function conversation(gh: GitHub, base: string, pr: number, event: string, id: number): Promise<string> {
  const code = await all<Said>(gh, `${base}/pulls/${pr}/comments`);
  if (event === "pull_request_review_comment") {
    const root = code.find((c) => c.id === id)?.in_reply_to_id ?? id;
    const whole = new Set(code.filter((c) => c.id === root || c.in_reply_to_id === root));
    const thread = [...whole].filter((c) => c.id <= id);
    const top = thread[0];
    const asked = thread.at(-1);
    if (top?.id !== root || asked?.id !== id) throw new Error(`comment ${id} is not on pull request ${pr}`);
    const where = `${top.path}, line ${top.line ?? top.original_line}`;
    return [
      ...(await earlier(gh, base, pr, asked.created_at ?? "", code, (c) => whole.has(c))),
      `# A review thread on ${where}`, "", "````diff", clip(top.diff_hunk ?? "", MAX_SAID), "````", "", ...thread.slice(-MAX_THREAD).map((c) => said(c)),
    ].join("\n");
  }
  const review = event !== "issue_comment";
  const got = await gh.rest<Said>("GET", review ? `${base}/pulls/${pr}/reviews/${id}` : `${base}/issues/comments/${id}`);
  if (got.status !== 200) throw new Error(`could not read comment ${id}: ${got.status}`);
  const at = (review ? got.data.submitted_at : got.data.created_at) ?? "";
  return [...(await earlier(gh, base, pr, at, code, () => false)), "# The comment to answer", "", said(got.data)].join("\n");
}

const lines = (s: string): string[] => s.split(/[\s,]+/).filter((x) => x !== "");
const submitted = (dir: string): unknown => (existsSync(path.join(dir, "submission.json")) ? JSON.parse(readFileSync(path.join(dir, "submission.json"), "utf8")) : undefined);
const failed = (dir: string): string => JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8")).error || "it did not submit";

/** runsIn reports the model runs under out for the service's metrics: their run.json, with the commands counted rather than listed. */
export function runsIn(out: string): object[] {
  return readdirSync(out, { withFileTypes: true }).flatMap((d) => {
    const file = path.join(out, d.name, "run.json");
    if (!d.isDirectory() || !existsSync(file)) return [];
    const { commands = [], ...r } = JSON.parse(readFileSync(file, "utf8"));
    return [{ ...r, commands: commands.length, failedCommands: commands.filter((c: { failed?: boolean }) => c.failed).length }];
  });
}

const held = (): string[] => ["GITHUB_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_RUNTIME_TOKEN", "OPENAI_API_KEY"].map((k) => process.env[k] ?? "");

/** pullAt reads the pull request with its head pinned to the commit the guard saw. */
async function pullAt(gh: GitHub, base: string, pr: number, head: string): Promise<any> {
  const got = await gh.rest<any>("GET", `${base}/pulls/${pr}`);
  if (got.status !== 200) throw new Error(`could not read pull request ${pr}: ${got.status}`);
  return { ...got.data, head: { ...got.data.head, sha: head } };
}

/** pullLabels reads the pull request's current label names from GitHub. */
export async function pullLabels(gh: GitHub, base: string, pr: number): Promise<string[]> {
  const got = await gh.rest<{ labels?: { name: string }[] }>("GET", `${base}/pulls/${pr}`);
  if (got.status !== 200) throw new Error(`could not read pull request ${pr}: ${got.status}`);
  return (got.data.labels ?? []).map((l) => l.name);
}

const PREPARE_MS = 15 * 60_000;
/** WARM_MS bounds warm as PREPARE_MS bounds prepare; a review also ends warm when its scouts must have ended, so waiting for warm never takes the review's own time. */
const WARM_MS = 15 * 60_000;

/** Step is how a command that readies the shell went, as shell.json keeps it. */
interface Step {
  outcome: "ok" | "failed" | "timed out" | "stopped" | "skipped";
  detail?: string;
  durationMs: number;
}

/** inSandbox runs command in jail with its output written to log, killing it after ms or once stop aborts. */
function inSandbox(command: string, jail: Jail, ms: number, log: number, stop: AbortSignal): Promise<Step> {
  const started = Date.now();
  if (stop.aborted) return Promise.resolve({ outcome: "stopped", durationMs: 0 });
  return new Promise((resolve) => {
    const child = spawn("bwrap", [...bwrapArgs(jail), "bash", "-c", command], { stdio: ["ignore", log, log], env: { PATH: jail.path } });
    let killed: "timed out" | "stopped" | undefined;
    const kill = (why: "timed out" | "stopped") => {
      killed ??= why;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => kill("timed out"), ms);
    const onStop = () => kill("stopped");
    stop.addEventListener("abort", onStop, { once: true });
    let done = false;
    const finish = (step: Omit<Step, "durationMs">) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop.removeEventListener("abort", onStop);
      resolve({ ...step, durationMs: Date.now() - started });
    };
    child.on("error", (e) => {
      if (child.pid === undefined) finish({ outcome: "failed", detail: e.message });
    });
    child.on("close", (code) =>
      finish(killed === "timed out" ? { outcome: killed, detail: `after ${ms / 1000}s` } : killed ? { outcome: killed } : code === 0 ? { outcome: "ok" } : { outcome: "failed", detail: `exit ${code}` }),
    );
  });
}

/** show prints file, the output of commands seidroid does not trust, with workflow commands stopped. */
function show(file: string): void {
  const stop = randomUUID();
  console.log(`::stop-commands::${stop}`);
  const fd = openSync(file, "r");
  const chunk = Buffer.alloc(1 << 16);
  for (let n; (n = readSync(fd, chunk)) > 0; ) process.stdout.write(Buffer.from(chunk.subarray(0, n)));
  closeSync(fd);
  console.log(`\n::${stop}::`);
}

const told = (name: string, s: Step): string => `${name} ${s.outcome}${s.detail ? ` (${s.detail})` : ""}`;

/** Shell is the sandboxed shell of a review or reply: its home, once ready, and a way to stop readying it. */
export interface Shell {
  home?: string;
  goModCache?: string;
  goReady?: boolean;
  ready: Promise<void>;
  stop: () => void;
}

const GO_SUM_RO_ERROR = /go:\s+updating go\.sum:.*(?:permission denied|read-only file system)/i;

function isReadOnlyGoSumError(file: string, offset: number): boolean {
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      if (size <= offset) return false;
      const start = Math.max(offset, size - 64 * 1024);
      const len = size - start;
      const buf = Buffer.alloc(len);
      const n = readSync(fd, buf, 0, len, start);
      return GO_SUM_RO_ERROR.test(buf.subarray(0, n).toString("utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * readyShell starts readying the sandboxed shell of a review or reply in the background: the
 * caller's prepare command in the tree with the network, optional Go module download on a
 * read-only tree (after prepare so `go env -w` settings like GOPRIVATE apply), then its warm
 * command offline in the sandbox the shell runs in, so warm only builds what prepare fetched. Their
 * output is held in out until all end, then shown with workflow commands stopped, so it cannot
 * interleave with seidroid's own. Warm ends by ms.by at the latest. Neither failing fails the run.
 * The home is undefined when no shell is asked for or the runner cannot sandbox one.
 */
export function readyShell(o: Record<string, string>, work: string, ms: { prepare: number; warm: number; by?: number } = { prepare: PREPARE_MS, warm: WARM_MS }): Shell {
  const none: Shell = { ready: Promise.resolve(), stop: () => {} };
  if (!o.home) return none;
  if (!canSandbox()) {
    console.log("::warning::bubblewrap cannot sandbox a shell here, so the model only reads");
    return none;
  }
  const goModCache = o["go-modcache"] || undefined;
  const goDownload = Boolean(goModCache) && o["go-mod-download"] !== "false";
  mkdirSync(o.home, { recursive: true });
  if (goModCache) mkdirSync(goModCache, { recursive: true });
  if (!o.prepare && !o.warm && !goDownload) return { ...none, home: o.home, ...(goModCache ? { goModCache, goReady: true } : {}) };
  const stopping = new AbortController();
  const shell: Shell = {
    home: o.home,
    ...(goModCache ? { goModCache, goReady: !goDownload } : {}),
    ready: Promise.resolve(),
    stop: () => stopping.abort(),
  };
  const jail = { work: path.join(work, TREE), home: o.home, path: process.env.PATH ?? "/usr/bin:/bin" };
  shell.ready = (async () => {
    mkdirSync(o.out, { recursive: true });
    const file = path.join(o.out, "shell.log");
    const log = openSync(file, "w");
    let goModDownload: Step | undefined, prepare: Step | undefined, warm: Step | undefined;
    let goSumReadOnly = false;
    try {
      if (o.prepare) {
        const prepareGo = goModCache ? { rwBinds: [goModCache], env: goEnv(o.home, goModCache, "download") } : {};
        prepare = await inSandbox(o.prepare, { ...jail, ...prepareGo, net: true }, ms.prepare, log, stopping.signal);
      }
      if (goModCache && goDownload) {
        if (prepare && prepare.outcome !== "ok") {
          goModDownload = { outcome: "skipped", durationMs: 0 };
        } else {
          const dlLogStart = fstatSync(log).size;
          goModDownload = await inSandbox(
            "go mod download",
            { ...jail, readOnlyWork: true, net: true, rwBinds: [goModCache], env: goEnv(o.home, goModCache, "download") },
            ms.prepare,
            log,
            stopping.signal,
          );
          if (goModDownload.outcome === "ok") {
            shell.goReady = true;
          } else {
            goSumReadOnly = goModDownload.outcome === "failed" && isReadOnlyGoSumError(file, dlLogStart);
            if (goSumReadOnly && hasCachedModules(goModCache)) {
              shell.goReady = true;
            }
          }
        }
      }
      const roGo = goModCache ? { roBinds: [goModCache], env: goEnv(o.home, goModCache, "offline") } : {};
      const left = Math.min(ms.warm, (ms.by ?? Infinity) - Date.now());
      if (o.warm) {
        const goFailed = goModDownload?.outcome === "failed" || goModDownload?.outcome === "timed out";
        const blocked =
          prepare?.outcome === "failed" ||
          prepare?.outcome === "timed out" ||
          (goFailed && !shell.goReady && prepare?.outcome !== "ok") ||
          left <= 0;
        warm = blocked ? { outcome: "skipped", durationMs: 0 } : await inSandbox(o.warm, { ...jail, readOnly: work, ...roGo }, left, log, stopping.signal);
      }
    } finally {
      closeSync(log);
      show(file);
    }
    if (goModDownload && goModDownload.outcome !== "ok" && goModDownload.outcome !== "stopped" && goModDownload.outcome !== "skipped") {
      if (goSumReadOnly && shell.goReady) console.log("::notice::go mod download could not update go.sum on the read-only tree; using cached Go modules");
      else console.log(`::warning::${told("go mod download", goModDownload)}, so the shell may lack Go modules`);
    }
    if (prepare && prepare.outcome !== "ok" && prepare.outcome !== "stopped") console.log(`::warning::${told("prepare", prepare)}, so the shell may lack what the tree needs`);
    if (warm && warm.outcome !== "ok" && warm.outcome !== "stopped") console.log(`::notice::${told("warm", warm)}, so the shell starts its builds cold`);
    writeFileSync(path.join(o.out, "shell.json"), JSON.stringify({ ...(goModDownload ? { goModDownload } : {}), prepare, warm }));
  })().catch((e) => console.log(`::warning::could not ready the shell: ${e instanceof Error ? e.message : String(e)}`));
  return shell;
}

/** SessionState is how a run got the pull request's session: restored, none kept yet, off when the service keeps none, or unavailable. */
export type SessionState = "restored" | "none" | "off" | "unavailable";

/** SessionOf names the pull request's session to the service: a comment's run names its comment, a workflow_dispatch run carries its signed ticket, and shadow and live sessions are kept apart. */
export interface SessionOf {
  pr: number;
  comment: number;
  shadow: boolean;
  ticket?: string;
}

/** Refused is the service turning a run away, which no session failure may hide. */
class Refused extends Error {}

async function sessionCall(url: string, method: "GET" | "PUT", of: SessionOf, body?: Buffer): Promise<Response> {
  const at = new URL("/session", url);
  at.search = new URLSearchParams({ pr: String(of.pr), comment: String(of.comment), shadow: String(of.shadow) }).toString();
  const headers: Record<string, string> = { Authorization: `Bearer ${await githubIdToken(new URL(url).origin)}` };
  if (of.ticket) headers["X-Seidroid-Ticket"] = of.ticket;
  const res = await fetch(at, { method, headers, body: body && new Uint8Array(body), signal: AbortSignal.timeout(60_000) });
  if (res.status === 401 || res.status === 403) throw new Refused(`seidroid /session answered ${res.status}: ${((await res.json().catch(() => ({}))) as any).error ?? ""}`);
  return res;
}

/**
 * loadSession unpacks the pull request's kept session into dir and says how it went. The session
 * only carries a review on, so when it cannot be had the run starts cold in an empty dir; only the
 * service refusing the run fails it.
 */
export async function loadSession(url: string, of: SessionOf, dir: string): Promise<SessionState> {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  try {
    const res = await sessionCall(url, "GET", of);
    if (res.status === 404) return "none";
    if (res.status === 501) return "off";
    if (!res.ok) throw new Error(`seidroid /session answered ${res.status}`);
    unpack(Buffer.from(await res.arrayBuffer()), dir);
    return "restored";
  } catch (e) {
    if (e instanceof Refused) throw e;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    console.log(`::warning::could not restore pull request ${of.pr}'s session, so this run starts cold: ${e instanceof Error ? e.message : String(e)}`);
    return "unavailable";
  }
}

/** saveSession keeps dir as the pull request's session for its next run, and only warns when it cannot. */
export async function saveSession(url: string, of: SessionOf, dir: string): Promise<void> {
  try {
    const packed = pack(dir);
    if (packed.length > MAX_SESSION) throw new Error(`it packs to ${packed.length} bytes, over ${MAX_SESSION}`);
    const res = await sessionCall(url, "PUT", of, packed);
    if (!res.ok) throw new Error(`seidroid answered ${res.status}: ${((await res.json().catch(() => ({}))) as any).error ?? ""}`);
  } catch (e) {
    console.log(`::warning::could not keep pull request ${of.pr}'s session: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** review runs the scouts while the shell is readied, then the review unless the scouts settle it, and publishes the outcome through the service. */
async function review(o: Record<string, string>): Promise<void> {
  const [owner, repo] = process.env.GITHUB_REPOSITORY!.split("/");
  const gh = client(process.env.GITHUB_TOKEN!);
  const started = Date.now();
  const phases: Record<string, number> = { startedAt: started };
  const writePhases = () => {
    phases.totalMs = Date.now() - started;
    mkdirSync(o.out, { recursive: true });
    writeFileSync(path.join(o.out, "phases.json"), JSON.stringify(phases));
  };
  const pr = Number(o.pr);
  const skipped = (reason: string) => {
    console.log(`::notice::skipping review: ${reason}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "conclusion=skipped\n");
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `seidroid: skipped (${reason})\n`);
  };
  let t = Date.now();
  const pull = await pullAt(gh, `/repos/${owner}/${repo}`, pr, o.head);
  phases.pullAtMs = Date.now() - t;
  if (pull.state !== "open") return skipped(`pull request ${pr} is ${pull.state}`);
  const work = path.resolve(o.work);
  const guidelines = guidelinesPath(o["guidelines-file"]);
  if (o["guidelines-file"] && guidelines !== o["guidelines-file"]) console.log(`::warning::guidelines-file ${o["guidelines-file"]} is not a plain repository path; reading REVIEW.md instead`);
  t = Date.now();
  const { diff, diffLines, fileLines, hasStandards, standards, base } = lay(work, pull, guidelines);
  phases.layMs = Date.now() - t;
  recordInputs(o.out, work, pull);
  const tier: Tier = o.tier === "deep" ? "deep" : "standard";
  const timeoutMs = Number(o["timeout-seconds"]) * 1000;
  const scouts = scoutsFor(tier, lines(o["scout-models"]), o.thinking);
  const reviewModel = tier === "deep" ? DEEP_REVIEW.model : o["review-model"];
  const reviewThinking = tier === "deep" ? DEEP_REVIEW.thinking : o.thinking;
  const scoutMs = scoutTimeout(o["scout-timeout-minutes"], timeoutMs);
  // The review starts immediately; bash waits on shell.ready lazily inside the tool.
  const shell = readyShell(o, work, { prepare: PREPARE_MS, warm: WARM_MS, by: Date.now() + scoutMs });
  const shellReadyFile = shell.home !== undefined ? path.join(o.out, "shell-ready.json") : undefined;
  if (shellReadyFile) {
    rmSync(shellReadyFile, { force: true });
    const markShellReady = (goReady: boolean | undefined) => {
      phases.shellReadyMs = Date.now() - started;
      try {
        writeAtomic(shellReadyFile, JSON.stringify({ ready: true, goReady }));
      } catch (e) {
        console.log(`::warning::could not write shell readiness marker: ${e instanceof Error ? e.message : String(e)}`);
        try {
          if (!existsSync(shellReadyFile)) writeAtomic(shellReadyFile, JSON.stringify({ ready: true, goReady }));
        } catch {}
      }
    };
    shell.ready.then(
      () => markShellReady(shell.goReady),
      () => markShellReady(false),
    );
  }
  process.chdir(work);
  const transcript = keepsTranscripts(o);

  const ticket = readTicket(o);
  const sessionDir = o["session-dir"] || undefined;
  const of = { pr, comment: Number(o.comment) || 0, shadow: o.shadow !== "false", ...(ticket ? { ticket } : {}) };
  t = Date.now();
  const session = sessionDir ? await loadSession(o.service, of, sessionDir) : "off";
  phases.sessionLoadMs = Date.now() - t;
  const includeNits = pull.labels.some((l: { name: string }) => l.name === o["nitpick-label"]);
  let outcome: unknown;
  let scoutsPromise: Promise<ScoutReading[]> = Promise.resolve([]);
  // The session is kept even when the review fails, so readings already made carry on.
  try {
    const pinsCheck = verifyActionPins(diff).catch((e): ActionPinReport => {
      console.log(`::warning::could not check GitHub Actions pins: ${e instanceof Error ? e.message : String(e)}`);
      return { pins: [], omitted: 0 };
    });
    const threadsCheck = earlierFindings(gh, o.service, owner, repo, pr, o.shadow !== "false");
    const scoutFile = scouts.length > 0 ? path.join(o.out, "scouts-ready.json") : undefined;
    if (scoutFile) rmSync(scoutFile, { force: true });
    const scoutStart = Date.now();
    const scoutCutoff = scoutStart + scoutMs;
    const scoutDeadlineMs = scouts.length > 0 ? scoutCutoff + SCOUT_GRACE_MS : undefined;
    phases.scoutStartMs = scoutStart - started;
    const publishScouts = (readings: ScoutReading[]) => {
      phases.scoutMs = Date.now() - scoutStart;
      if (!scoutFile) return;
      try {
        writeAtomic(scoutFile, JSON.stringify({ text: formatReconcile(readings, true, tier === "deep") }));
      } catch (e) {
        console.log(`::warning::could not publish scout readings: ${e instanceof Error ? e.message : String(e)}`);
        try {
          if (!existsSync(scoutFile)) writeAtomic(scoutFile, JSON.stringify({ text: "" }));
        } catch {}
      }
    };
    scoutsPromise =
      scouts.length > 0
        ? scout({ models: scouts, request: { repo: `${owner}/${repo}`, pr, diffLines, fileLines, hasStandards, deep: tier === "deep" }, work, out: o.out, sessionDir, base, head: pull.head.sha, timeoutMs: scoutMs, deadlineMs: scoutCutoff, onReady: publishScouts, transcript })
            .catch((e) => {
              phases.scoutMs = Date.now() - scoutStart;
              console.log(`::warning::scouts failed: ${e instanceof Error ? e.message : String(e)}`);
              if (scoutFile && !existsSync(scoutFile)) writeAtomic(scoutFile, JSON.stringify({ text: "" }));
              return [] as ScoutReading[];
            })
        : Promise.resolve([] as ScoutReading[]);
    t = Date.now();
    const [actionPins, threads] = await Promise.all([pinsCheck, threadsCheck]);
    phases.pinsWaitMs = Date.now() - t;
    const request: Request = {
      repo: `${owner}/${repo}`,
      pr,
      diffLines,
      fileLines,
      hasTree: true,
      hasStandards,
      hasShell: shell.home !== undefined,
      deep: tier === "deep",
      goVersion: shell.goModCache && o["go-version"] ? o["go-version"] : undefined,
      includeNits,
      extraInstructions: o["extra-instructions"] || undefined,
      ask: o.ask || undefined,
      actionPins,
      inlineStandards: hasStandards && standards.length <= MAX_INLINE_STANDARDS ? standards : undefined,
      scouts: [],
      threads,
    };
    const dir = path.join(o.out, "review");
    t = Date.now();
    phases.reviewStartMs = t - started;
    const reviewTimeoutMs = timeoutMs + (scouts.length > 0 ? scoutMs + SCOUT_GRACE_MS : 0);
    const readyBudget = shell.home !== undefined ? { ready: shell.ready, timeoutMs } : undefined;
    const shellReadyDeadlineMs = shellReadyFile ? started + 2 * PREPARE_MS + WARM_MS + 60_000 : undefined;
    await run({ role: "review", request, outDir: dir, model: reviewModel, thinking: reviewThinking, timeoutMs: reviewTimeoutMs, readyBudget, sessionDir, home: shell.home, goModCache: shell.goModCache, scoutFile, scoutDeadlineMs, shellReadyFile, shellReadyDeadlineMs, transcript });
    phases.reviewMs = Date.now() - t;
    const s = submitted(dir);
    outcome = s ? { submission: s } : { failure: `the review did not finish: ${failed(dir)}` };
    if (scanSecrets(JSON.stringify(outcome), held())) outcome = { failure: "the review's answer carried a credential, so it was withheld" };
  } finally {
    await scoutsPromise.catch(() => {});
    shell.stop();
    await shell.ready;
    t = Date.now();
    if (sessionDir && session !== "off") await saveSession(o.service, of, sessionDir);
    phases.sessionSaveMs = Date.now() - t;
    writePhases();
  }
  const deepCapped = tier === "standard" && o["deep-capped"] === "true";
  t = Date.now();
  const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8"));
  const start = { pushed: pushStarted({ name: process.env.GITHUB_EVENT_NAME!, payload }), startedAt: payload.pull_request?.updated_at, allowedBots: lines(o["allowed-bots"]) };
  let refused = "";
  const report = await send(o.service, "/publish", { pr, head: pull.head.sha, ...start, outcome, includeNits, shadow: o.shadow !== "false", aiReviewCheck: o["ai-review-check"] === "true", approve: o["approve-on-success"] === "true", requireVerifiedCommits: o["require-verified-commits"] === "true", guidelines, runs: runsIn(o.out), durationMs: Date.now() - started, session, tier, ...(deepCapped ? { deepCapped: true } : {}), ...(ticket ? { ticket } : {}) }).catch((e) => {
    if (!(e instanceof ServiceError && e.status === 403 && e.code === "pusher")) throw e;
    refused = e.message;
  });
  phases.publishMs = Date.now() - t;
  writePhases();
  if (refused) return skipped(refused);
  if (report === undefined) return skipped(`pull request ${pr} closed before publishing`);
  console.log(JSON.stringify(report));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `conclusion=${report.conclusion}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `seidroid: ${report.conclusion}\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`);
}

export interface ReplyDecision {
  body: string;
  run: boolean;
  tier: Tier;
  deepCapped: boolean;
  ask: string;
}

function deepCapNote(cap?: number): string {
  if (cap === 0) return "Deep reviews are disabled here; starting a standard review instead.";
  if (typeof cap === "number" && Number.isSafeInteger(cap) && cap > 0) {
    return `Daily limit of ${cap} deep ${cap === 1 ? "review" : "reviews"} reached; starting a standard review instead.`;
  }
  return "Daily limit for deep reviews reached; starting a standard review instead.";
}

/**
 * decideReply turns the reply model's submission into the comment body to post and whether to
 * start a review in the same workflow run, re-reading the pull request's labels before starting
 * a review and enforcing team membership and the deep daily cap through allow.
 */
export async function decideReply(
  raw: unknown,
  failure: string,
  opts: {
    pr: number;
    commentBody: string;
    phrase: string;
    readLabels: () => Promise<readonly string[]>;
    skipLabel: string;
    allow: Allow;
    secrets: readonly string[];
  },
): Promise<ReplyDecision> {
  const plain = (body: string): ReplyDecision => ({ body, run: false, tier: "standard", deepCapped: false, ask: "" });
  const s = parseReplySubmission(raw);
  if (!s) {
    let body = `I could not answer this: ${failure}.`;
    if (scanSecrets(body, opts.secrets)) body = "My answer carried a credential, so I withheld it.";
    return plain(body);
  }
  if (s.action === "answer") {
    return plain(scanSecrets(s.body, opts.secrets) ? "My answer carried a credential, so I withheld it." : s.body);
  }
  if (opts.skipLabel && (await opts.readLabels()).includes(opts.skipLabel)) {
    return plain(`This pull request has the \`${opts.skipLabel}\` label, so I did not start a review.`);
  }
  const want: Tier = s.action === "deep_review" ? "deep" : "standard";
  const res = await opts.allow(opts.pr, undefined, want);
  if (!res.actor) return plain("You are not permitted to start a review on this repository.");
  const deepCapped = want === "deep" && (res.deepCapped === true || res.tier === "standard");
  const tier: Tier = deepCapped ? "standard" : want;
  const fallback = tier === "deep" ? "Starting a deep review." : "Starting a review.";
  const body = deepCapped ? deepCapNote(res.deepCap) : scanSecrets(s.body, opts.secrets) ? fallback : s.body;
  const hint = (s.ask ?? "").trim();
  const rawAsk = hint && opts.commentBody.includes(hint) ? clip(hint, MAX_ASK) : besides(opts.commentBody, opts.phrase);
  const ask = rawAsk && !scanSecrets(rawAsk, opts.secrets) ? rawAsk : "";
  return { body, run: true, tier, deepCapped, ask };
}

/**
 * finishReply posts the reply acknowledgement and writes the workflow outputs for the review job.
 * Once a review is admitted (decision.run), outputs are written before posting and a failed
 * acknowledgement is logged rather than fatal, while 409 pr_closed still skips starting a review.
 */
export async function finishReply(
  decision: ReplyDecision,
  post: () => Promise<{ url?: string } | undefined>,
  writeOutput: (chunk: string) => void,
  onSkip: () => void,
  onWarn: (message: string) => void,
): Promise<{ url?: string; started: boolean }> {
  const formatOutputs = (run: boolean): string => {
    const eof = randomUUID();
    return `run=${run}\ntier=${decision.tier}\ndeep_capped=${decision.deepCapped}\nask<<${eof}\n${decision.ask}\n${eof}\n`;
  };
  if (decision.run) writeOutput(formatOutputs(true));
  let posted: { url?: string } | undefined;
  try {
    posted = await post();
  } catch (e) {
    if (!decision.run) throw e;
    onWarn(`could not post reply acknowledgement: ${e instanceof Error ? e.message : String(e)}`);
    return { started: true };
  }
  if (posted === undefined) {
    if (decision.run) writeOutput("run=false\n");
    onSkip();
    return { started: false };
  }
  if (!decision.run) writeOutput(formatOutputs(false));
  return { url: posted.url, started: decision.run };
}

/** reply answers the comment that asked seidroid, in its thread, through the service, or starts a review in the same run. */
async function reply(o: Record<string, string>): Promise<void> {
  const [owner, repo] = process.env.GITHUB_REPOSITORY!.split("/");
  const gh = client(process.env.GITHUB_TOKEN!);
  const base = `/repos/${owner}/${repo}`;
  const pr = Number(o.pr);
  const comment = Number(o.comment);
  const work = path.resolve(o.work);
  const skipped = (reason: string) => {
    console.log(`::notice::skipping reply: ${reason}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `seidroid: skipped (${reason})\n`);
  };
  const pull = await pullAt(gh, base, pr, o.head);
  if (pull.state !== "open") return skipped(`pull request ${pr} is ${pull.state}`);
  const { diffLines } = lay(work, pull);
  writeFileSync(path.join(work, QUESTION), await conversation(gh, base, pr, process.env.GITHUB_EVENT_NAME!, comment));
  recordInputs(o.out, work, pull);
  // A reply starts its model as soon as the shell is ready, so there is nothing for warm to run beside.
  const shell = readyShell({ ...o, warm: "" }, work);
  await shell.ready;
  const home = shell.home;
  process.chdir(work);
  const dir = path.join(o.out, "reply");
  const request = { repo: `${owner}/${repo}`, pr, diffLines, hasShell: home !== undefined, goVersion: shell.goReady && o["go-version"] ? o["go-version"] : undefined, extraInstructions: o["extra-instructions"] || undefined };
  const sessionDir = o["session-dir"] || undefined;
  if (sessionDir) await loadSession(o.service, { pr, comment, shadow: o.shadow !== "false" }, sessionDir);
  await run({ role: "reply", request, outDir: dir, model: o["review-model"], thinking: o.thinking, timeoutMs: Number(o["timeout-seconds"]) * 1000, sessionDir, home, goModCache: shell.goModCache, transcript: keepsTranscripts(o) });
  const commentBody = process.env.GITHUB_EVENT_PATH
    ? commentOf({ name: process.env.GITHUB_EVENT_NAME!, actor: process.env.GITHUB_ACTOR ?? "", payload: JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) })?.body ?? ""
    : "";
  const decision = await decideReply(submitted(dir), failed(dir), {
    pr,
    commentBody,
    phrase: o["trigger-phrase"] || "@seidroid",
    readLabels: () => pullLabels(gh, base, pr),
    skipLabel: o["skip-review-label"],
    allow: (p, c, t) => service(o.service, "/allow", { pr: p, ...(c !== undefined ? { comment: c } : {}), ...(t === "deep" ? { tier: t } : {}) }),
    secrets: held(),
  });
  writeFileSync(path.join(dir, "reply.md"), decision.body);
  const result = await finishReply(
    decision,
    () => send(o.service, "/reply", { pr, comment, body: decision.body, runs: runsIn(o.out) }),
    (chunk) => {
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, chunk);
    },
    () => skipped(`pull request ${pr} closed before replying`),
    (msg) => console.log(`::warning::${msg}`),
  );
  if (result.url) console.log(result.url);
}

/** react sets the App's reaction on the comment that started the run, and only warns when it cannot; a conclusion other than success or failure clears it. */
async function react(o: Record<string, string>): Promise<void> {
  const state = ["working", "success", "failure"].includes(o.state) ? o.state : "none";
  try {
    await service(o.service, "/react", { pr: Number(o.pr), comment: Number(o.comment), state });
  } catch (e) {
    console.log(`::warning::could not react to comment ${o.comment}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** cache resolves or validates the workflow's optional cache inputs and writes outputs to GITHUB_OUTPUT. */
function cache(o: Record<string, string>): void {
  const tree = path.join(o.work, TREE);
  if (o.check === "true") {
    if (!canSandbox()) return;
    const paths = resolveCachePaths(process.env.CACHE_PATH ?? "", tree, o.home);
    if (paths.length > 0) appendFileSync(process.env.GITHUB_OUTPUT!, "ok=true\n");
    return;
  }
  if (process.env.SEIDROID_CACHE_MARKER) rmSync(process.env.SEIDROID_CACHE_MARKER, { force: true });
  const eof = randomUUID();
  if (!canSandbox()) {
    console.log("::warning::bubblewrap cannot sandbox here, so the build cache is skipped");
    appendFileSync(
      process.env.GITHUB_OUTPUT!,
      `path<<${eof}\n\n${eof}\nkey<<${eof}\n\n${eof}\nrestore-keys<<${eof}\n\n${eof}\nbin-dir=\n`,
    );
    return;
  }
  const resolved = cacheConfig({
    rawPaths: process.env.CACHE_PATH ?? "",
    rawKey: process.env.CACHE_KEY ?? "",
    rawRestoreKeys: process.env.CACHE_RESTORE_KEYS ?? "",
    rawHashFiles: process.env.CACHE_HASH_FILES ?? "",
    tree,
    home: o.home,
    os: process.env.CACHE_OS ?? "",
    arch: process.env.CACHE_ARCH ?? "",
    head: process.env.CACHE_HEAD ?? "",
  });
  let binDir = "";
  if (resolved.path) {
    binDir = path.join(path.dirname(path.resolve(o.home)), "seidroid-cache-bin");
    mkdirSync(binDir, { recursive: true });
    const shim = path.join(binDir, "tar");
    writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fileURLToPath(import.meta.url))} cache-tar "$@"\n`, { mode: 0o755 });
  }
  appendFileSync(
    process.env.GITHUB_OUTPUT!,
    `path<<${eof}\n${resolved.path}\n${eof}\nkey<<${eof}\n${resolved.key}\n${eof}\nrestore-keys<<${eof}\n${resolved.restoreKeys}\n${eof}\nbin-dir=${binDir}\n`,
  );
}

/** goConfigCmd detects a root go.mod and emits Go toolchain and module-cache outputs to GITHUB_OUTPUT. */
function goConfigCmd(o: Record<string, string>): void {
  const tree = path.join(o.work, TREE);
  if (process.env.SEIDROID_CACHE_MARKER) rmSync(process.env.SEIDROID_CACHE_MARKER, { force: true });
  const eof = randomUUID();
  const empty = () => {
    appendFileSync(
      process.env.GITHUB_OUTPUT!,
      `enabled=false\nversion=\npath<<${eof}\n\n${eof}\nkey<<${eof}\n\n${eof}\nrestore-keys<<${eof}\n\n${eof}\nbin-dir=\n`,
    );
  };
  if (!canSandbox()) {
    console.log("::warning::bubblewrap cannot sandbox here, so Go toolchain provisioning is skipped");
    return empty();
  }
  const resolved = goConfig({
    mode: process.env.GO_TOOLCHAIN ?? "auto",
    prepare: process.env.PREPARE ?? "",
    isPrivate: process.env.PRIVATE === "true",
    tree,
    home: o.home,
    os: process.env.CACHE_OS ?? "",
    arch: process.env.CACHE_ARCH ?? "",
  });
  if (!resolved.enabled) return empty();
  const binDir = path.join(path.dirname(path.resolve(o.home)), "seidroid-go-cache-bin");
  mkdirSync(binDir, { recursive: true });
  const shim = path.join(binDir, "tar");
  writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fileURLToPath(import.meta.url))} cache-tar "$@"\n`, { mode: 0o755 });
  appendFileSync(
    process.env.GITHUB_OUTPUT!,
    `enabled=true\nversion=${resolved.version}\npath<<${eof}\n${resolved.path}\n${eof}\nkey<<${eof}\n${resolved.key}\n${eof}\nrestore-keys<<${eof}\n${resolved.restoreKeys}\n${eof}\nbin-dir=${binDir}\n`,
  );
}

/** readTicket reads a signed ticket from CLI flags, env, or the workflow_dispatch event payload and masks it in Actions logs. */
function readTicket(o: Record<string, string>): string | undefined {
  let ticket = o.ticket || process.env.SEIDROID_TICKET || undefined;
  if (!ticket && process.env.GITHUB_EVENT_NAME === "workflow_dispatch" && process.env.GITHUB_EVENT_PATH) {
    try {
      const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
      if (typeof ev?.inputs?.ticket === "string" && ev.inputs.ticket.trim()) ticket = ev.inputs.ticket.trim();
    } catch {
      // ignore malformed event payload
    }
  }
  if (ticket && !TICKET_FORMAT.test(ticket)) return undefined;
  if (ticket && process.env.GITHUB_ACTIONS === "true") process.stdout.write(`::add-mask::${ticket}\n`);
  return ticket;
}

/** localFetch fetches the signed local review patch and read-only checkout token from the service and verifies the patch hash. */
async function localFetch(o: Record<string, string>): Promise<void> {
  const ticket = readTicket(o);
  if (!ticket) throw new Error("signed local review ticket is required");
  const out = path.resolve(o.out);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const got = await service(o.service, "/local/patch", { ticket }) as {
    id: string;
    repo: string;
    base: string;
    tier: Tier;
    deepCapped: boolean;
    ask?: string;
    patchSha256: string;
    patch: string;
    checkoutToken: string;
  };
  if (got.checkoutToken) console.log(`::add-mask::${got.checkoutToken}`);
  const patchBytes = Buffer.from(got.patch, "base64");
  const actualHash = createHash("sha256").update(patchBytes).digest("hex");
  if (actualHash !== got.patchSha256) {
    throw new Error("fetched patch SHA-256 does not match signed ticket");
  }
  const patchPath = path.join(out, "patch.bin");
  const metaPath = path.join(out, "meta.json");
  writeFileSync(patchPath, patchBytes, { mode: 0o600 });
  writeFileSync(metaPath, JSON.stringify({ id: got.id, repo: got.repo, base: got.base, tier: got.tier, deepCapped: got.deepCapped, ask: got.ask ?? "" }), { mode: 0o600 });
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `id=${got.id}\nrepo=${got.repo}\nbase=${got.base}\ntier=${got.tier}\ncheckout_token=${got.checkoutToken}\n`);
  }
  console.log(`fetched local review ${got.id} (${got.repo} @ ${got.base.slice(0, 12)}, tier: ${got.tier})`);
}

/** localReview applies the fetched patch, runs scouts and Opus inside bwrap, and reports only the verdict to POST /local/result. */
async function localReview(o: Record<string, string>): Promise<void> {
  const started = Date.now();
  const ticket = readTicket(o);
  if (!ticket) throw new Error("signed local review ticket is required");
  const meta = JSON.parse(readFileSync(path.resolve(o.meta), "utf8")) as {
    id: string;
    repo: string;
    base: string;
    tier: Tier;
    deepCapped: boolean;
    ask: string;
  };
  const work = path.resolve(o.work);
  const tree = path.join(work, TREE);
  const out = path.resolve(o.out);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const guidelines = guidelinesPath(o["guidelines-file"]);

  const report = async (outcome: unknown) => {
    const res = await service(o.service, "/local/result", {
      ticket,
      outcome,
      guidelines,
      runs: runsIn(out),
      durationMs: Date.now() - started,
    });
    console.log(`local review ${meta.id}: ${res?.status ?? "reported"}`);
  };

  let shell: Shell = { ready: Promise.resolve(), stop: () => {} };
  let reported = false;
  try {
    const patchPath = path.resolve(o.patch);
    try {
      execFileSync("git", ["-C", tree, "apply", "--binary", "--index", "-p1", patchPath], { stdio: ["ignore", "ignore", "pipe"] });
    } catch {
      await report({ failure: "could not apply local patch cleanly onto the base commit" });
      reported = true;
      return;
    } finally {
      rmSync(patchPath, { force: true });
    }

    const diff = git(tree, "diff", "--cached", "-U3", "--submodule=short", "--no-ext-diff", "--no-color", "--no-textconv", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/");
    writeFileSync(path.join(work, DIFF), diff);
    const standards = loadStandards(tree, meta.base, changedPathsStaged(tree), guidelines);
    if (standards) writeFileSync(path.join(work, STANDARDS), standards);
    else rmSync(path.join(work, STANDARDS), { force: true });
    writeFileSync(path.join(work, INTENT), `# Local review\n\nUnpushed local changes on ${meta.repo} against ${meta.base}.\n`);

    const diffLines = changedLines(diff);
    const fileLines = lineCount(diff);
    const hasStandards = standards !== "";
    const tier: Tier = meta.tier === "deep" ? "deep" : "standard";
    const timeoutMs = Number(o["timeout-seconds"]) * 1000;
    const scouts = scoutsFor(tier, lines(o["scout-models"]), o.thinking);
    const reviewModel = tier === "deep" ? DEEP_REVIEW.model : o["review-model"];
    const reviewThinking = tier === "deep" ? DEEP_REVIEW.thinking : o.thinking;
    const scoutMs = scoutTimeout(o["scout-timeout-minutes"], timeoutMs);

    shell = readyShell({ ...o, prepare: "", warm: "" }, work, { prepare: PREPARE_MS, warm: WARM_MS, by: Date.now() + scoutMs });
    process.chdir(work);

    const pinsCheck = verifyActionPins(diff).catch((): ActionPinReport => ({ pins: [], omitted: 0 }));
    const readings = await scout({
      models: scouts,
      request: { repo: meta.repo, pr: 0, diffLines, fileLines, hasStandards, deep: tier === "deep" },
      work,
      out,
      base: meta.base,
      head: meta.base,
      timeoutMs: scoutMs,
      transcript: false,
    });
    const actionPins = await pinsCheck;
    await shell.ready;
    const request: Request = {
      repo: meta.repo,
      pr: 0,
      diffLines,
      hasTree: true,
      hasStandards,
      hasShell: shell.home !== undefined,
      deep: tier === "deep",
      includeNits: false,
      extraInstructions: o["extra-instructions"] || undefined,
      ask: meta.ask || undefined,
      actionPins,
      scouts: readings,
      threads: [],
    };
    const dir = path.join(out, "review");
    await run({ role: "review", request, outDir: dir, model: reviewModel, thinking: reviewThinking, timeoutMs, home: shell.home, transcript: false });
    const s = submitted(dir);
    let outcome: unknown = s ? { submission: s } : { failure: `the review did not finish: ${failed(dir)}` };
    if (scanSecrets(JSON.stringify(outcome), held())) outcome = { failure: "the review's answer carried a credential, so it was withheld" };
    reported = true;
    await report(outcome);
  } catch (e) {
    if (!reported) {
      const msg = e instanceof Error ? e.message : String(e);
      await report({ failure: `local review failed: ${clip(oneLine(msg), 400)}` }).catch(() => {});
    }
    throw e;
  } finally {
    shell.stop();
    await shell.ready;
  }
}

const OPTIONS = [
  "service", "trigger-phrase", "skip-review-label", "re-review-on-push", "allowed-bots",
  "pr", "head", "work", "out", "session-dir", "review-model", "scout-models", "thinking", "timeout-seconds", "scout-timeout-minutes", "nitpick-label", "extra-instructions", "shadow", "comment", "ai-review-check", "state", "home", "prepare", "warm", "go-modcache", "go-version", "go-mod-download", "approve-on-success", "require-verified-commits", "guidelines-file", "ask", "private", "check", "tier", "deep-capped", "ticket", "meta", "patch",
];

async function main(): Promise<void> {
  if (process.argv[2] === "cache-tar") {
    process.exitCode = cacheTar(process.argv.slice(3), process.env);
    return;
  }
  const { positionals, values: o } = parseArgs({ allowPositionals: true, options: Object.fromEntries(OPTIONS.map((k) => [k, { type: "string" as const, default: "" }])) });
  if (positionals[0] === "review") return review(o);
  if (positionals[0] === "reply") return reply(o);
  if (positionals[0] === "react") return react(o);
  if (positionals[0] === "cache") return cache(o);
  if (positionals[0] === "go-config") return goConfigCmd(o);
  if (positionals[0] === "local-fetch") return localFetch(o);
  if (positionals[0] === "local-review") return localReview(o);
  if (positionals[0] === "local-fail") {
    const ticket = readTicket(o);
    if (!ticket) throw new Error("signed local review ticket is required");
    await service(o.service, "/local/result", { ticket, outcome: { failure: o.state || "runner failed before review" }, runs: [], durationMs: 0 });
    return;
  }
  if (positionals[0] !== "guard") throw new Error("usage: job.ts guard|review|reply|react|cache|go-config|local-fetch|local-review [--option value ...]");
  const ev: Event = { name: process.env.GITHUB_EVENT_NAME!, actor: process.env.GITHUB_ACTOR!, payload: JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8")) };
  const opts = { phrase: o["trigger-phrase"], skipLabel: o["skip-review-label"], reReviewOnPush: o["re-review-on-push"] === "true", allowedBots: lines(o["allowed-bots"]), shadow: o.shadow !== "false" };
  const gate = await guard(ev, opts, client(process.env.GITHUB_TOKEN!), (pr, comment, tier, ticket) => service(o.service, "/allow", { pr, comment, ...(tier === "deep" ? { tier } : {}), ...(ticket ? { ticket } : {}) }), async (pr) => reviewedOf(await service(o.service, "/history", { pr })));
  console.log(gate.reason);
  const eof = randomUUID();
  appendFileSync(process.env.GITHUB_OUTPUT!, `run=${gate.run}\nreply=${gate.reply}\npr=${gate.pr}\nhead=${gate.head}\ncomment=${gate.comment}\ntier=${gate.tier}\ndeep_capped=${gate.deepCapped}\nask<<${eof}\n${gate.ask}\n${eof}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
