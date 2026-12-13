import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { App } from "./app.ts";
import { all, type GitHub } from "./github.ts";
import { githubKeys, verifyToken, type Claims } from "./oidc.ts";
import { parseAccepted } from "./accepted.ts";
import { comparer, pending, type CompareConfig } from "./compare.ts";
import { failureReason, metrics, recordRuns, runStats, type Metrics, type RunStats } from "./metrics.ts";
import { publish, recordedHistory, type Outcome, type Report } from "./publish.ts";
import { replyBody, type Unapproved } from "./render.ts";
import type { Tier } from "./scout.ts";
import { scanSecrets } from "./secrets.ts";
import { files, MAX_SESSION } from "./session.ts";
import { clip, guidelinesPath, oneLine } from "./text.ts";
import { blockers, nonBlockers, parseSubmission, preExisting, reportedFindings, verdictOf, type Verdict } from "./verdict.ts";

export interface Config {
  /** Organisations whose repositories may publish. */
  owners: string[];
  /** The reusable workflow a token must come from, as owner/repo/path; its commit must be on trunk. */
  workflow: string;
  trunk: string;
  /** The org/team whose members may trigger a review. */
  team: string;
  /** Bot logins that may ask for a review without being on the team. */
  bots: string[];
  checkName: string;
  /** Maximum deep reviews allowed per repository per UTC day. Defaults to 10. */
  deepDailyCap?: number;
  /** Where to find v1's verdict on a commit reviewed in shadow; without it nothing is compared. */
  compare?: CompareConfig;
  /** The key prefix every review session is kept under, as slash-separated segments. */
  sessionPrefix?: string;
}

export interface Deps {
  verify(token: string): Promise<Claims>;
  github(owner: string, repo: string): Promise<GitHub>;
  bot(): Promise<string>;
  /** repos lists the repositories the App is installed on, which the comparison looks at again after a restart. */
  repos?(): Promise<{ owner: string; repo: string }[]>;
  publish: typeof publish;
  /** schedule runs tick every so often, for the comparison with v1. */
  schedule?(tick: () => Promise<void>): void;
  /** sessions keeps each pull request's review session; without it the service keeps none. */
  sessions?: Sessions;
  /** now returns the current epoch time in milliseconds, for testing daily caps. */
  now?: () => number;
}

/** Sessions is a store of packed review sessions by key. */
export interface Sessions {
  get(key: string): Promise<Buffer | undefined>;
  put(key: string, packed: Buffer): Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  /** Why a caller was refused, as a metric label. */
  readonly reason?: string;
  /** Machine-readable code returned in the error body when callers need to distinguish a status. */
  readonly code?: string;
  constructor(status: number, message: string, opts?: string | { reason?: string; code?: string }) {
    super(message);
    this.status = status;
    if (typeof opts === "string") {
      this.reason = opts;
    } else {
      this.reason = opts?.reason;
      this.code = opts?.code;
    }
  }
}

interface Pull {
  state: string;
  head: { sha: string; repo: { id: number } | null };
  base: { sha: string; repo: { id: number } };
  user: { login: string };
}

interface Asked {
  id: number;
  user: { login: string };
  issue_url?: string;
  pull_request_url?: string;
  in_reply_to_id?: number;
}

/** ASKED is, per event that can ask seidroid something, where its comment is read and where the answer goes. */
const ASKED: Record<string, { read: (base: string, pr: number, id: number) => string; on: (c: Asked, base: string, pr: number) => boolean; answer: (base: string, pr: number, c: Asked) => string; answers: (base: string, pr: number) => string }> = {
  issue_comment: {
    read: (base, _pr, id) => `${base}/issues/comments/${id}`,
    on: (c, base, pr) => c.issue_url?.endsWith(`${base}/issues/${pr}`) === true,
    answer: (base, pr) => `${base}/issues/${pr}/comments`,
    answers: (base, pr) => `${base}/issues/${pr}/comments`,
  },
  pull_request_review_comment: {
    read: (base, _pr, id) => `${base}/pulls/comments/${id}`,
    on: (c, base, pr) => c.pull_request_url?.endsWith(`${base}/pulls/${pr}`) === true,
    answer: (base, pr, c) => `${base}/pulls/${pr}/comments/${c.in_reply_to_id ?? c.id}/replies`,
    answers: (base, pr) => `${base}/pulls/${pr}/comments`,
  },
  pull_request_review: {
    read: (base, pr, id) => `${base}/pulls/${pr}/reviews/${id}`,
    on: () => true,
    answer: (base, pr) => `${base}/issues/${pr}/comments`,
    answers: (base, pr) => `${base}/issues/${pr}/comments`,
  },
};

/** REACTION is the App's reaction on the comment that started a run: eyes while it works, then the review's conclusion, as v1 leaves it. */
const REACTION: Record<string, string | null> = { working: "eyes", success: "+1", failure: "-1", none: null };
const REACTED_AT: Record<string, string> = { issue_comment: "issues", pull_request_review_comment: "pulls" };

const MAX_REQUEST = 1 << 20;
const COMPARE_EVERY_MS = 2 * 60_000;
const SHA = /^[0-9a-f]{40}$/;
const CALLER = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const COMMITS_MS = 30_000;
const DAY_MS = 86_400_000;

export const DEFAULT_DEEP_DAILY_CAP = 10;

/** parseDeepDailyCap parses SEIDROID_DEEP_DAILY_CAP as a non-negative integer. */
export function parseDeepDailyCap(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`SEIDROID_DEEP_DAILY_CAP must be a non-negative integer, not ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) throw new Error(`SEIDROID_DEEP_DAILY_CAP must be a non-negative integer, not ${JSON.stringify(raw)}`);
  return n;
}

function parseTier(raw: unknown): Tier {
  if (raw === undefined || raw === "standard") return "standard";
  if (raw === "deep") return "deep";
  throw new HttpError(400, "tier must be standard or deep");
}

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

interface Signed {
  sha: string;
  commit: { verification?: { verified: boolean } };
  committer: { login: string } | null;
}

/** handler serves the seidroid service: the runner proves which workflow run it is with its OIDC token, and the service acts as the App. */
export function handler(cfg: Config, deps: Deps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const prefix = sessionPrefix(cfg.sessionPrefix ?? "");
  const now = deps.now ?? Date.now;
  const deepCap = cfg.deepDailyCap ?? DEFAULT_DEEP_DAILY_CAP;
  if (!Number.isSafeInteger(deepCap) || deepCap < 0) throw new Error(`deepDailyCap must be a non-negative integer, not ${deepCap}`);
  const deepRuns = new Map<string, Map<string, Set<string>>>();
  const used = new Map<string, number>();
  const m = metrics();
  const cmp = cfg.compare && comparer(m, { ...cfg.compare, checkName: cfg.checkName }, deps);
  if (cmp) deps.schedule?.(() => cmp.tick());

  /** admitDeep enforces that a deep review comes from a comment and reports whether it fits within the repository's UTC daily cap. */
  const admitDeep = (claims: Claims): boolean => {
    if (!Object.hasOwn(ASKED, claims.event_name)) throw new HttpError(403, "only a comment may ask for a deep review", "deep_event");
    const t = now();
    const today = utcDay(t);
    const yesterday = utcDay(t - DAY_MS);
    for (const day of deepRuns.keys()) if (day !== today && day !== yesterday) deepRuns.delete(day);
    const runKey = `${claims.run_id}:${claims.run_attempt}`;
    if (deepRuns.get(today)?.get(claims.repository)?.has(runKey) || deepRuns.get(yesterday)?.get(claims.repository)?.has(runKey)) return true;
    if ((deepRuns.get(today)?.get(claims.repository)?.size ?? 0) >= deepCap) return false;
    const repos = deepRuns.get(today) ?? (deepRuns.set(today, new Map()), deepRuns.get(today)!);
    const runs = repos.get(claims.repository) ?? (repos.set(claims.repository, new Set()), repos.get(claims.repository)!);
    runs.add(runKey);
    return true;
  };

  const authorize = async (req: IncomingMessage): Promise<{ claims: Claims; gh: GitHub; owner: string; repo: string }> => {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) throw new HttpError(401, "no token", "token");
    const claims = await deps.verify(token).catch((e: Error) => {
      throw new HttpError(401, e.message, "token");
    });
    if (!cfg.owners.includes(claims.repository_owner)) throw new HttpError(403, `${claims.repository_owner} may not use this service`, "owner");
    if (!claims.job_workflow_ref.startsWith(`${cfg.workflow}@`)) throw new HttpError(403, `${claims.job_workflow_ref} is not ${cfg.workflow}`, "workflow");
    const now = Date.now() / 1000;
    for (const [jti, exp] of used) if (exp < now - 120) used.delete(jti);
    if (used.has(claims.jti)) throw new HttpError(401, "token already used", "replay");
    used.set(claims.jti, claims.exp);
    const [owner, repo] = claims.repository.split("/") as [string, string];
    const gh = await deps.github(owner, repo);
    const [wOwner, wRepo] = cfg.workflow.split("/");
    const onTrunk = await gh.rest<{ status: string }>("GET", `/repos/${wOwner}/${wRepo}/compare/${claims.job_workflow_sha}...${cfg.trunk}`);
    if (onTrunk.status !== 200 || !["identical", "ahead"].includes(onTrunk.data.status)) {
      throw new HttpError(403, `${claims.job_workflow_sha} is not on ${wOwner}/${wRepo}@${cfg.trunk}`, "trunk");
    }
    return { claims, gh, owner, repo };
  };

  const member = async (gh: GitHub, login: string): Promise<boolean> => {
    const [org, slug] = cfg.team.split("/");
    return (await gh.rest<{ state: string }>("GET", `/orgs/${org}/teams/${slug}/memberships/${encodeURIComponent(login)}`)).data?.state === "active";
  };

  /** admits says whether login may ask for a review: an allowed bot or an active member of the team. */
  const admits = async (gh: GitHub, login: string): Promise<boolean> => cfg.bots.includes(login) || (await member(gh, login));

  /** mergeParents is the parents of the merge a pull_request run runs on: its base, then the pull request's head it was started for. */
  const mergeParents = async (gh: GitHub, claims: Claims): Promise<string[]> => {
    const merge = SHA.test(claims.sha) ? await gh.rest<{ parents?: { sha: string }[] }>("GET", `/repos/${claims.repository}/commits/${claims.sha}`) : undefined;
    return merge?.status === 200 ? (merge.data.parents ?? []).map((p) => p.sha) : [];
  };

  /**
   * withholds says why a clean review may not approve, or undefined when it may. A pull_request run's pull request
   * must be a team member's, whoever pushed to it, and any other run must be a team member's request, not an allowed
   * bot's. With verified commits required, every commit on the pull request since this App's last approval there
   * must also carry a signature GitHub verified, committed by a team member; reads that fail or take too long count
   * against it.
   */
  const withholds = async (gh: GitHub, claims: Claims, base: string, pr: number, pull: Pull, head: string, verified: boolean): Promise<Unapproved | undefined> => {
    if (!(await member(gh, claims.event_name === "pull_request" ? pull.user.login : claims.actor))) return "requester";
    if (!verified) return undefined;
    const signed = await within(COMMITS_MS, signedByTeam(gh, base, pr, pull, head)).catch((e: Error) => {
      console.warn(`could not read the commits on pull request ${pr}: ${e.message}`);
      return false;
    });
    return signed ? undefined : "commits";
  };

  /**
   * signedByTeam says whether every commit head has and the base it was read against lacks, less those this App's
   * latest approval on the pull request already had, was committed by a team member with a signature GitHub verified.
   * Both sets come from comparisons against head, so commits a merge brought in from the base do not count.
   */
  const signedByTeam = async (gh: GitHub, base: string, pr: number, pull: Pull, head: string): Promise<boolean> => {
    const until = Date.now() + COMMITS_MS;
    const ahead = async (from: string): Promise<Signed[]> => {
      const cmp = await must(gh.rest<{ total_commits: number; commits: Signed[] }>("GET", `${base}/compare/${from}...${head}`), `compare ${from} with ${head}`);
      if (cmp.commits.length < cmp.total_commits) throw new Error(`${cmp.total_commits} commits since ${from}, more than GitHub compares at once`);
      return cmp.commits;
    };
    const [bot, reviews, own] = await Promise.all([deps.bot(), all<{ state: string; commit_id: string; user: { login: string } | null }>(gh, `${base}/pulls/${pr}/reviews`), ahead(pull.base.sha)]);
    const since = reviews.findLast((r) => r.state === "APPROVED" && r.user?.login === bot)?.commit_id;
    const fresh = since ? new Set((await ahead(since)).map((c) => c.sha)) : undefined;
    const members = new Map<string, boolean>();
    for (const c of own.filter((c) => fresh?.has(c.sha) ?? true)) {
      const login = c.committer?.login;
      if (!c.commit.verification?.verified || !login || Date.now() > until) return false;
      if (!members.has(login)) members.set(login, await member(gh, login));
      if (!members.get(login)) return false;
    }
    return true;
  };

  /** callerOnBase says whether a pull_request run's calling workflow is the same file as on the base of the merge it runs on. */
  const callerOnBase = async (gh: GitHub, claims: Claims, caller: string): Promise<boolean> => {
    const base = `/repos/${claims.repository}`;
    const [parent] = await mergeParents(gh, claims);
    if (!parent) return false;
    const blob = async (ref: string) => {
      const r = await gh.rest<{ sha?: string }>("GET", `${base}/contents/${caller.split("/").map(encodeURIComponent).join("/")}?ref=${ref}`);
      return r.status === 200 ? r.data.sha : undefined;
    };
    const [ran, onBase] = await Promise.all([blob(claims.sha), blob(parent)]);
    return ran !== undefined && ran === onBase;
  };

  /** admitted holds a run to the guard's rules: no forks, a push run only on its own pull request, from its base's workflow and on a team member's pull request, and a request only from the team or an allowed bot. */
  const admitted = async (gh: GitHub, claims: Claims, pr: number, pull: Pull): Promise<void> => {
    if (pull.head.repo?.id !== pull.base.repo.id) throw new HttpError(403, `pull request ${pr} comes from a fork`, "fork");
    if (claims.event_name === "pull_request") {
      if (claims.ref !== `refs/pull/${pr}/merge`) throw new HttpError(403, `this run is for ${claims.ref}, not pull request ${pr}`, "ref");
      const caller = claims.workflow_ref.startsWith(`${claims.repository}/`) ? claims.workflow_ref.slice(claims.repository.length + 1).replace(/@[^@]*$/, "") : "";
      if (!CALLER.test(caller) || !(await callerOnBase(gh, claims, caller))) {
        throw new HttpError(403, `pull request ${pr} changes ${caller || claims.workflow_ref}, the workflow it runs; a team member can ask for its review in a comment`, "workflow_changed");
      }
      if (!(await admits(gh, pull.user.login))) {
        throw new HttpError(403, `${pull.user.login} is not an active member of ${cfg.team}; a team member can ask for its review in a comment`, "team");
      }
    } else if (!(await admits(gh, claims.actor))) {
      throw new HttpError(403, `${claims.actor} is not an active member of ${cfg.team}`, "team");
    }
  };

  /**
   * sessionAt is where the pull request a run asks about keeps its review session, once the run is
   * admitted on it as /publish admits one; a comment's run must also name a comment its actor left on
   * that pull request. The key comes only from the token's repository and the admitted pull request.
   */
  const sessionAt = async (req: IncomingMessage): Promise<{ sessions: Sessions; key: string }> => {
    const sessions = deps.sessions;
    if (!sessions) throw new HttpError(501, "this service keeps no sessions");
    const { claims, gh, owner, repo } = await authorize(req);
    const q = new URL(req.url ?? "", "http://seidroid").searchParams;
    const pr = positive(Number(q.get("pr")), "pr");
    const base = `/repos/${owner}/${repo}`;
    const pull = await must(gh.rest<Pull>("GET", `${base}/pulls/${pr}`), "read the pull request");
    await admitted(gh, claims, pr, pull);
    if (claims.event_name !== "pull_request") {
      const asked = Object.hasOwn(ASKED, claims.event_name) ? ASKED[claims.event_name]! : undefined;
      if (!asked) throw new HttpError(403, `a ${claims.event_name} run has no pull request`, "event");
      const id = positive(Number(q.get("comment")), "comment");
      const c = await must(gh.rest<Asked>("GET", asked.read(base, pr, id)), "read the comment");
      if (c.user.login !== claims.actor || !asked.on(c, base, pr)) throw new HttpError(403, `comment ${id} is not ${claims.actor}'s on pull request ${pr}`, "asker");
    }
    return { sessions, key: `${prefix}${owner}/${repo}/${pr}/${q.get("shadow") === "false" ? "live" : "shadow"}/session.tar.zst` };
  };

  const routes: Record<string, (req: IncomingMessage) => Promise<unknown>> = {
    "GET /healthz": async () => ({ ok: true }),

    "POST /allow": async (req) => {
      const { claims, gh, owner, repo } = await authorize(req);
      const body = await json(req);
      const pr = positive(body.pr, "pr");
      const tier = parseTier(body.tier);
      const commentId = body.comment !== undefined ? positive(body.comment, "comment") : undefined;
      const author = (await must(gh.rest<{ user: { login: string } }>("GET", `/repos/${owner}/${repo}/pulls/${pr}`), "read the pull request")).user.login;
      const actor = await admits(gh, claims.actor);
      const comment = actor && commentId !== undefined
        ? await must(gh.rest<{ user: { login: string } }>("GET", `/repos/${owner}/${repo}/issues/comments/${commentId}`), "read the comment")
        : undefined;
      let effectiveTier: Tier = tier;
      let deepCapped = false;
      if (actor && tier === "deep" && !admitDeep(claims)) {
        effectiveTier = "standard";
        deepCapped = true;
        m.refusals.inc({ route: "POST /allow", reason: "deep_cap" });
      }
      if (comment && comment.user.login === claims.actor) {
        await gh.rest("POST", `/repos/${owner}/${repo}/issues/comments/${commentId}/reactions`, { content: "eyes" });
      }
      return { actor, author: await admits(gh, author), tier: effectiveTier, ...(deepCapped ? { deepCapped: true, deepCap } : {}) };
    },

    "POST /history": async (req) => {
      const { gh, owner, repo } = await authorize(req);
      const pr = positive((await json(req)).pr, "pr");
      return await recordedHistory(gh, `/repos/${owner}/${repo}`, pr, cfg.checkName, await deps.bot());
    },

    "POST /reply": async (req) => {
      const { claims, gh, owner, repo } = await authorize(req);
      const body = await json(req);
      const pr = positive(body.pr, "pr");
      const id = positive(body.comment, "comment");
      if (typeof body.body !== "string" || body.body.trim() === "") throw new HttpError(400, "body must be the reply");
      const asked = Object.hasOwn(ASKED, claims.event_name) ? ASKED[claims.event_name]! : undefined;
      if (!asked || cfg.bots.includes(claims.actor)) throw new HttpError(403, "only a person's comment is answered", "bot");
      const base = `/repos/${owner}/${repo}`;
      const pull = await must(gh.rest<Pull>("GET", `${base}/pulls/${pr}`), "read the pull request");
      await admitted(gh, claims, pr, pull);
      const c = await must(gh.rest<Asked>("GET", asked.read(base, pr, id)), "read the comment");
      if (c.user.login !== claims.actor || !asked.on(c, base, pr)) throw new HttpError(403, `comment ${id} is not ${claims.actor}'s on pull request ${pr}`, "asker");
      if (pull.state !== "open") throw new HttpError(409, `pull request ${pr} is ${pull.state}`, { code: "pr_closed" });
      const runUrl = `https://github.com/${claims.repository}/actions/runs/${claims.run_id}/attempts/${claims.run_attempt}`;
      const text = replyBody(body.body, runUrl);
      if (scanSecrets(text)) throw new HttpError(422, "the reply carries a credential");
      const post = () => gh.rest<{ html_url: string }>("POST", asked.answer(base, pr, c), { body: text });
      const answer = async () => {
        const posted = await post();
        if (posted.status !== 0 && posted.status < 500) return posted;
        // A failed post may still have landed; the run link makes text unique to this run.
        await new Promise((r) => setTimeout(r, 1000));
        const bot = await deps.bot();
        const landed = (await all<{ body?: string; html_url: string; user: { login: string } | null }>(gh, asked.answers(base, pr))).find((a) => a.user?.login === bot && a.body === text);
        return landed ? { status: 201, data: landed } : post();
      };
      const url = (await must(answer(), "post the reply")).html_url;
      const runs = runStats(body.runs);
      recordRuns(m, claims.repository, runs);
      const answered = runs.find((r) => r.role === "reply")?.submitted;
      m.replies.inc({ repo: claims.repository, answered: answered === undefined ? "unknown" : String(answered) });
      return { url };
    },

    "POST /react": async (req) => {
      const { claims, gh, owner, repo } = await authorize(req);
      const body = await json(req);
      const pr = positive(body.pr, "pr");
      const id = positive(body.comment, "comment");
      if (typeof body.state !== "string" || !Object.hasOwn(REACTION, body.state)) throw new HttpError(400, `state must be one of ${Object.keys(REACTION).join(", ")}`);
      const at = REACTED_AT[claims.event_name];
      if (!at) throw new HttpError(409, `a ${claims.event_name} run has no comment to react to`);
      if (!(await admits(gh, claims.actor))) throw new HttpError(403, `${claims.actor} is not an active member of ${cfg.team}`, "team");
      const base = `/repos/${owner}/${repo}`;
      const asked = ASKED[claims.event_name]!;
      const c = await must(gh.rest<Asked>("GET", asked.read(base, pr, id)), "read the comment");
      if (c.user.login !== claims.actor || !asked.on(c, base, pr)) throw new HttpError(403, `comment ${id} is not ${claims.actor}'s on pull request ${pr}`, "asker");
      const path = `${base}/${at}/comments/${id}/reactions`;
      const want = REACTION[body.state]!;
      const bot = await deps.bot();
      const stale = (await all<{ id: number; content: string; user: { login: string } | null }>(gh, path)).filter(
        (r) => r.user?.login === bot && r.content !== want && Object.values(REACTION).includes(r.content),
      );
      if (want) await must(gh.rest("POST", path, { content: want }), "react to the comment");
      for (const r of stale) await gh.rest("DELETE", `${path}/${r.id}`);
      return { reaction: want };
    },

    "GET /session": async (req) => {
      const { sessions, key } = await sessionAt(req);
      const packed = await sessions.get(key);
      if (!packed) throw new HttpError(404, "no session is kept for this pull request");
      return packed;
    },

    "PUT /session": async (req) => {
      const { sessions, key } = await sessionAt(req);
      const packed = await read(req, MAX_SESSION);
      try {
        files(packed);
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
      await sessions.put(key, packed);
      return { bytes: packed.length };
    },

    "POST /publish": async (req) => {
      const { claims, gh, owner, repo } = await authorize(req);
      const body = await json(req);
      const pr = positive(body.pr, "pr");
      const tier = parseTier(body.tier);
      if (typeof body.head !== "string" || !SHA.test(body.head)) throw new HttpError(400, "head must be a commit sha");
      const base = `/repos/${owner}/${repo}`;
      const pull = await must(gh.rest<Pull>("GET", `${base}/pulls/${pr}`), "read the pull request");
      await admitted(gh, claims, pr, pull);
      if (pull.state !== "open") throw new HttpError(409, `pull request ${pr} is ${pull.state}`, { code: "pr_closed" });
      if (pull.head.sha !== body.head) {
        const cmp = await gh.rest<{ status: string }>("GET", `${base}/compare/${body.head}...${pull.head.sha}`);
        if (cmp.data?.status !== "ahead") throw new HttpError(409, `${body.head} is not on pull request ${pr}`);
      }
      if (tier === "deep" && !admitDeep(claims)) {
        throw new HttpError(429, `${claims.repository} has reached its daily limit of ${deepCap} deep reviews`, { reason: "deep_cap", code: "deep_cap" });
      }
      const deepCapped = tier === "standard" && body.deepCapped === true && Object.hasOwn(ASKED, claims.event_name) ? deepCap : undefined;
      const runUrl = `https://github.com/${claims.repository}/actions/runs/${claims.run_id}/attempts/${claims.run_attempt}`;
      const shadow = body.shadow !== false;
      const compared = cmp && shadow && tier === "standard";
      // A push run approves only the head it was started for, which a re-run or a later push may have moved past.
      const asked = body.approve === true && (claims.event_name !== "pull_request" || (await mergeParents(gh, claims))[1] === body.head);
      const unapproved = asked ? await withholds(gh, claims, base, pr, pull, body.head, body.requireVerifiedCommits === true) : undefined;
      const approve = asked && !unapproved;
      const durationSeconds = seconds(body.durationMs);
      const runs = runStats(body.runs);
      const cost = runs.length > 0 ? runs.reduce((sum, r) => sum + r.cost, 0) : undefined;
      const target = { owner, repo, pr, head: body.head, bot: await deps.bot(), runUrl, checkName: cfg.checkName, includeNits: body.includeNits === true, shadow, aiReviewCheck: !shadow && body.aiReviewCheck === true, approve, unapproved, externalId: compared ? pending(durationSeconds) : undefined, tier, durationSeconds, cost, deepCapped };
      const outcome = await outcomeOf(gh, base, pull.base.sha, body.outcome, guidelinesPath(body.guidelines));
      const report = await deps.publish(gh, target, outcome);
      observe(m, claims, target.shadow, target.includeNits, tier, outcome, report, body, durationSeconds, runs);
      if (compared) {
        cmp.add(owner, repo, body.head);
      }
      return report;
    },
  };

  return async (req, res) => {
    const route = `${req.method} ${(req.url ?? "").split("?")[0]}`;
    if (route === "GET /metrics") {
      res.writeHead(200, { "Content-Type": m.registry.contentType });
      res.end(await m.registry.metrics());
      return;
    }
    const started = Date.now();
    let status = 200;
    let out: unknown;
    try {
      const serve = routes[route];
      if (!serve) throw new HttpError(404, "not found");
      out = await serve(req);
    } catch (e) {
      status = e instanceof HttpError ? e.status : 502;
      out = { error: e instanceof Error ? e.message : String(e), ...(e instanceof HttpError && e.code ? { code: e.code } : {}) };
      if (e instanceof HttpError && e.reason) m.refusals.inc({ route, reason: e.reason });
    }
    const known = routes[route] ? route : "other";
    m.requests.inc({ route: known, code: String(status) });
    m.requestSeconds.observe({ route: known }, (Date.now() - started) / 1000);
    if (route !== "GET /healthz") console.log(JSON.stringify({ route, status, ms: Date.now() - started, ...(status >= 400 ? out as object : {}) }));
    if (Buffer.isBuffer(out)) {
      res.writeHead(status, { "Content-Type": "application/zstd" });
      res.end(out);
      return;
    }
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(out));
  };
}

/** within is p, or a rejection once ms pass without it settling. */
async function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000}s`)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

const seconds = (ms: unknown): number | undefined => (typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.min(ms, 6 * 3600_000) / 1000 : undefined);

const SESSION_STATES = ["restored", "none", "off", "unavailable"];

/** observe records a published review in m: its verdict, its findings and the model runs the job reports. */
function observe(m: Metrics, claims: Claims, shadow: boolean, includeNits: boolean, tier: Tier, outcome: Outcome, report: Report, body: any, took: number | undefined, runs: readonly RunStats[]): void {
  const repo = claims.repository;
  const mode = shadow ? "shadow" : "live";
  const v: Verdict | undefined = "verdict" in outcome ? outcome.verdict : undefined;
  m.reviews.inc({ repo, mode, trigger: claims.event_name === "pull_request" ? "push" : "comment", tier, conclusion: report.conclusion, settled: !v ? "none" : v.settledBy ? "scouts" : "review" });
  if ("failure" in outcome) m.reviewFailures.inc({ repo, tier, reason: failureReason(outcome.failure) });
  if (took !== undefined) m.reviewSeconds.observe({ repo, mode, tier }, took);
  if (v) {
    const severity = { blocker: blockers(v).length, suggestion: nonBlockers(v).length, nit: 0, pre_existing: preExisting(v).length };
    for (const f of reportedFindings(v)) if (f.severity !== "nit" || includeNits) severity[f.severity]++;
    for (const [s, n] of Object.entries(severity)) m.findings.inc({ repo, mode, tier, severity: s }, n);
  }
  for (const [placement, n] of [["inline", report.inline], ["file", report.file], ["reply", report.replied], ["unplaced", report.unplaced]] as const) m.placed.inc({ repo, placement }, n);
  recordRuns(m, repo, runs, tier);
  m.sessions.inc({ repo, mode, session: SESSION_STATES.includes(body.session) ? body.session : "unknown" });
}

/** sessionPrefix is a key prefix with its segments joined by single slashes and a trailing one, refusing . and .. segments. */
export function sessionPrefix(raw: string): string {
  const segments = raw.split("/").filter((s) => s !== "");
  if (segments.some((s) => s === "." || s === "..")) throw new Error(`the session prefix must have no . or .. segments, not ${JSON.stringify(raw)}`);
  return segments.map((s) => `${s}/`).join("");
}

/** sessionStore is the session store SEIDROID_SESSION_STORE names in vars, or none when it is empty and no store setting is given. */
export function sessionStore(vars: Record<string, string | undefined>): Sessions | undefined {
  const store = vars.SEIDROID_SESSION_STORE ?? "";
  if (store === "") {
    if (vars.SEIDROID_SESSION_BUCKET) throw new Error("SEIDROID_SESSION_BUCKET is set but SEIDROID_SESSION_STORE is empty; set config.sessions.store to s3 to keep sessions");
    return undefined;
  }
  if (store === "s3") {
    if (!vars.SEIDROID_SESSION_BUCKET) throw new Error("SEIDROID_SESSION_BUCKET is not set");
    return s3Sessions(vars.SEIDROID_SESSION_BUCKET);
  }
  throw new Error(`SEIDROID_SESSION_STORE must be s3 or empty, not ${JSON.stringify(store)}`);
}

/** s3Sessions keeps sessions in an S3 bucket, with whatever credentials the pod is given. */
export function s3Sessions(bucket: string, s3: Pick<S3Client, "send"> = new S3Client({ requestHandler: { connectionTimeout: 5_000, requestTimeout: 30_000 } })): Sessions {
  return {
    get: async (key) => {
      try {
        const got = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return Buffer.from(await got.Body!.transformToByteArray());
      } catch (e) {
        if (e instanceof NoSuchKey) return undefined;
        // S3 answers a read of a missing key with 404 only to a caller that may list it, and a
        // ListBucket grant scoped by s3:prefix may not count, so a denied read is checked by listing.
        if (e instanceof Error && e.name === "AccessDenied") {
          const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 1 }));
          if (listed.Contents?.[0]?.Key !== key) return undefined;
        }
        throw e;
      }
    },
    put: async (key, packed) => {
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: packed, ContentType: "application/zstd" }));
    },
  };
}

/** outcomeOf rebuilds the verdict on the service's side: the contract is checked again and Accepted conditions come from the guidelines file at the base commit. */
async function outcomeOf(gh: GitHub, base: string, baseSha: string, raw: any, guidelines: string): Promise<Outcome> {
  if (typeof raw?.failure === "string") return { failure: clip(oneLine(raw.failure), 500) || "the run gave no reason" };
  const parsed = parseSubmission(raw?.submission);
  if (!parsed.ok) return { failure: `the review's submission broke the contract: ${parsed.reason}` };
  const md = await gh.rest<{ content: string }>("GET", `${base}/contents/${guidelines}?ref=${baseSha}`);
  if (md.status !== 200 && md.status !== 404) throw new Error(`could not read ${guidelines}: ${md.status}`);
  const accepted = md.status === 200 ? parseAccepted(Buffer.from(md.data.content, "base64").toString("utf8")) : [];
  const v = verdictOf(parsed.submission, accepted, accepted.length ? `${guidelines}@${baseSha.slice(0, 12)}` : "");
  v.settledBy = typeof raw.settledBy === "string" ? clip(oneLine(raw.settledBy), 80) : "";
  return { verdict: v };
}

async function must<T>(p: Promise<{ status: number; data: T }>, what: string): Promise<T> {
  const { status, data } = await p;
  if (status === 404) throw new HttpError(404, `could not ${what}: not found`);
  if (status < 200 || status > 299) throw new Error(`could not ${what}: ${status}`);
  return data;
}

function positive(n: unknown, name: string): number {
  if (!Number.isSafeInteger(n) || (n as number) <= 0) throw new HttpError(400, `${name} must be a positive integer`);
  return n as number;
}

async function read(req: IncomingMessage, max: number): Promise<Buffer> {
  if (Number(req.headers["content-length"]) > max) throw new HttpError(413, "request too large");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, "request too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function json(req: IncomingMessage): Promise<any> {
  const raw = await read(req, MAX_REQUEST);
  try {
    const body = JSON.parse(raw.toString("utf8"));
    if (typeof body !== "object" || body === null) throw new Error();
    return body;
  } catch {
    throw new HttpError(400, "body must be a JSON object");
  }
}

if (import.meta.main) {
  const env = (k: string, d?: string) => {
    const v = process.env[k] ?? d;
    if (v === undefined) throw new Error(`${k} is not set`);
    return v;
  };
  const app = new App(env("GITHUB_APP_ID"), readFileSync(env("GITHUB_APP_PRIVATE_KEY_FILE"), "utf8"));
  const keys = githubKeys();
  const cfg: Config = {
    owners: env("SEIDROID_OWNERS", "sei-protocol").split(","),
    workflow: env("SEIDROID_WORKFLOW", "sei-protocol/seidroid/.github/workflows/review.yml"),
    trunk: env("SEIDROID_TRUNK", "main"),
    team: env("SEIDROID_TEAM"),
    bots: env("SEIDROID_BOTS", "").split(",").filter((b) => b !== ""),
    checkName: env("SEIDROID_CHECK_NAME", "Seidroid Review"),
    deepDailyCap: parseDeepDailyCap(env("SEIDROID_DEEP_DAILY_CAP", String(DEFAULT_DEEP_DAILY_CAP))),
    sessionPrefix: env("SEIDROID_SESSION_PREFIX", ""),
  };
  const v1Check = env("SEIDROID_COMPARE_CHECK", "review");
  if (v1Check) cfg.compare = { check: v1Check, job: env("SEIDROID_COMPARE_JOB", "seidroid-review / Review"), guard: env("SEIDROID_COMPARE_GUARD", "seidroid-review / Guard"), waitMs: Number(env("SEIDROID_COMPARE_WAIT_MINUTES", "180")) * 60_000 };
  const audience = env("SEIDROID_AUDIENCE");
  if (!URL.canParse(audience) || new URL(audience).origin !== audience) throw new Error(`SEIDROID_AUDIENCE must be the service's own origin, such as https://seidroid.example, not ${JSON.stringify(audience)}`);
  const serve = handler(cfg, { verify: (t) => verifyToken(t, audience, keys), github: (o, r) => app.forRepo(o, r), bot: () => app.bot(), repos: () => app.repos(cfg.owners), publish, schedule: (tick) => setInterval(() => void tick(), COMPARE_EVERY_MS), sessions: sessionStore(process.env) });
  createServer((req, res) => void serve(req, res)).listen(Number(env("PORT", "8080")));
}
