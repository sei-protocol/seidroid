import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { App } from "./app.ts";
import { all, client, type GitHub } from "./github.ts";
import { githubKeys, verifyToken, type Claims } from "./oidc.ts";
import { parseAccepted } from "./accepted.ts";
import { comparer, pending, type CompareConfig } from "./compare.ts";
import { LOCAL_STUCK_JOB_MS, MAX_LOCAL_PATCH, s3LocalStore, type LocalJob, type LocalReviewResult, type LocalStore } from "./local-store.ts";
import { failureReason, metrics, recordRuns, runStats, type Metrics, type RunStats } from "./metrics.ts";
import { publish, recordedHistory, type Outcome, type Report } from "./publish.ts";
import { MARKER, replyBody, type Unapproved } from "./render.ts";
import type { Tier } from "./scout.ts";
import { scanSecrets } from "./secrets.ts";
import { files, MAX_SESSION } from "./session.ts";
import { clip, guidelinesPath, oneLine } from "./text.ts";
import { clipUtf8, DEFAULT_TICKET_TTL_SECONDS, MAX_TICKET_ASK_BYTES, type LocalTicket, type TicketSigner, type TriggerTicket } from "./ticket.ts";
import { blockers, nonBlockers, parseSubmission, preExisting, reportedFindings, standing, verdictOf, type Verdict } from "./verdict.ts";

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
  /** Label that skips automated and programmatic reviews on a pull request. Defaults to "ai: skip-review". */
  skipLabel?: string;
  /** Caller workflow filename dispatched by POST /trigger. Defaults to "seidroid.yml". */
  callerWorkflow?: string;
  /** Private runner repository for CI-run local reviews (e.g. "sei-protocol/platform"). */
  localRunnerRepo?: string;
  /** Caller workflow filename dispatched in localRunnerRepo. Defaults to "seidroid-local.yml". */
  localRunnerWorkflow?: string;
  /** Reusable workflow a local-review runner's OIDC token must come from. */
  localWorkflow?: string;
  /** Lifetime of a signed workflow_dispatch trigger ticket in seconds. Defaults to 3600. */
  ticketTtlSeconds?: number;
  /** Where to find v1's verdict on a commit reviewed in shadow; without it nothing is compared. */
  compare?: CompareConfig;
  /** The key prefix every review session is kept under, as slash-separated segments. */
  sessionPrefix?: string;
}

export interface Deps {
  verify(token: string): Promise<Claims>;
  github(owner: string, repo: string): Promise<GitHub>;
  /** readOnlyToken mints a contents:read installation token scoped to owner/repo for local review checkouts. */
  readOnlyToken?(owner: string, repo: string): Promise<string>;
  bot(): Promise<string>;
  /** userClient builds a GitHub client authenticated with a caller's user token for POST /trigger and /local. */
  userClient?(token: string): GitHub;
  /** tickets signs and verifies short-lived workflow_dispatch trigger and local tickets. */
  tickets?: TicketSigner;
  /** localStore keeps local review patches and job state (private S3 under review/<env>/local/). */
  localStore?: LocalStore;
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
  head: { sha: string; ref: string; repo: { id: number } | null };
  base: { sha: string; repo: { id: number } };
  user: { login: string };
  labels?: { name: string }[];
}

/** Activity is one change of a branch's tip, as GitHub's repository activity lists it. */
interface Activity {
  after: string;
  timestamp: string;
  actor: { login: string } | null;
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
const MAX_LOCAL_REQUEST = 6 << 20;
const COMPARE_EVERY_MS = 2 * 60_000;
const SHA = /^[0-9a-f]{40}$/;
const LOCAL_ID = /^[0-9a-f-]{8,64}$/;
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CALLER = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const COMMITS_MS = 30_000;
/** START_SLACK_MS is how far a push's time in GitHub's activity may be from its event's, which carries whole seconds from another clock. */
const START_SLACK_MS = 60_000;
const DAY_MS = 86_400_000;
const IN_FLIGHT_GRACE_MS = 60_000;
const ACTIVE_RUN_STATUSES = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);
const MAX_ASK_CHARS = 4000;

export const DEFAULT_DEEP_DAILY_CAP = 10;
export const DEFAULT_SKIP_LABEL = "ai: skip-review";
export const DEFAULT_CALLER_WORKFLOW = "seidroid.yml";
export const DEFAULT_LOCAL_RUNNER_WORKFLOW = "seidroid-local.yml";
export const DEFAULT_LOCAL_WORKFLOW = "sei-protocol/seidroid/.github/workflows/local-review.yml";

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
  const skipLabel = cfg.skipLabel ?? DEFAULT_SKIP_LABEL;
  const callerWorkflow = cfg.callerWorkflow ?? DEFAULT_CALLER_WORKFLOW;
  const userClient = deps.userClient ?? client;
  const deepRuns = new Map<string, Map<string, Set<string>>>();
  const inFlight = new Map<string, { runId?: number; runUrl?: string; tier: Tier; at: number; ticketId?: string; exp?: number }>();
  const used = new Map<string, number>();
  const claimedTickets = new Map<string, { run: string; exp: number }>();
  const memberCache = new Map<string, { ok: boolean; exp: number }>();
  const runStatusCache = new Map<string, { checkedAt: number; status?: string; conclusion?: string | null }>();
  const MEMBER_CACHE_TTL_MS = 5 * 60_000;
  const LOCAL_RECONCILE_INTERVAL_MS = 60_000;
  const m = metrics();
  const cmp = cfg.compare && comparer(m, { ...cfg.compare, checkName: cfg.checkName }, deps);
  if (cmp) deps.schedule?.(() => cmp.tick());

  /** admitDeepKey reserves a slot in repository's UTC daily deep-review cap under key, or returns false if full. */
  const admitDeepKey = (repository: string, key: string): boolean => {
    const t = now();
    const today = utcDay(t);
    const yesterday = utcDay(t - DAY_MS);
    for (const day of deepRuns.keys()) if (day !== today && day !== yesterday) deepRuns.delete(day);
    if (deepRuns.get(today)?.get(repository)?.has(key) || deepRuns.get(yesterday)?.get(repository)?.has(key)) return true;
    if ((deepRuns.get(today)?.get(repository)?.size ?? 0) >= deepCap) return false;
    const repos = deepRuns.get(today) ?? (deepRuns.set(today, new Map()), deepRuns.get(today)!);
    const runs = repos.get(repository) ?? (repos.set(repository, new Set()), repos.get(repository)!);
    runs.add(key);
    return true;
  };

  const releaseDeepKey = (repository: string, key: string): void => {
    for (const repos of deepRuns.values()) repos.get(repository)?.delete(key);
  };

  /** admitDeep enforces that a deep review comes from a comment or a signed dispatch ticket and fits within the repository's UTC daily cap, charged once per run_id. */
  const admitDeep = (claims: Claims, ticket?: TriggerTicket): boolean => {
    const runKey = String(claims.run_id);
    if (claims.event_name === "workflow_dispatch") {
      if (!ticket || ticket.tier !== "deep") throw new HttpError(403, "workflow_dispatch requires a signed deep ticket", "deep_event");
      const reservation = `ticket:${ticket.id}`;
      for (const repos of deepRuns.values()) {
        const runs = repos.get(claims.repository);
        if (runs?.has(reservation)) {
          runs.delete(reservation);
          runs.add(runKey);
          return true;
        }
      }
      return admitDeepKey(claims.repository, runKey);
    }
    if (!Object.hasOwn(ASKED, claims.event_name)) throw new HttpError(403, "only a comment may ask for a deep review", "deep_event");
    return admitDeepKey(claims.repository, runKey);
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

  /** claimTicket binds a ticket id to the first run_id that presents it at /allow, persisting to deps.sessions when configured. */
  const claimTicket = async (ticketId: string, exp: number, runKey: string, bind: boolean): Promise<void> => {
    const nowSec = Math.floor(now() / 1000);
    for (const [id, c] of claimedTickets) if (c.exp < nowSec - 120) claimedTickets.delete(id);
    const key = `${prefix}tickets/${ticketId}`;
    let existing = claimedTickets.get(ticketId);
    if (!existing && deps.sessions) {
      const raw = await deps.sessions.get(key);
      existing = claimedTickets.get(ticketId);
      if (!existing && raw) {
        try {
          const parsed = JSON.parse(raw.toString("utf8")) as { run?: string; exp?: number };
          if (typeof parsed.run === "string" && typeof parsed.exp === "number") {
            existing = { run: parsed.run, exp: parsed.exp };
            claimedTickets.set(ticketId, existing);
          }
        } catch {
          // ignore malformed persisted claim
        }
      }
    }
    if (existing) {
      if (existing.run !== runKey) {
        throw new HttpError(403, "ticket is already bound to another workflow run", "ticket_replay");
      }
      return;
    }
    if (!bind) {
      throw new HttpError(403, "ticket has not been admitted at /allow", "ticket_unbound");
    }
    const claim = { run: runKey, exp };
    claimedTickets.set(ticketId, claim);
    if (deps.sessions) {
      await deps.sessions.put(key, Buffer.from(JSON.stringify(claim)));
    }
  };

  /** verifyDispatchTicket verifies a signed trigger ticket on a workflow_dispatch run against the default branch, repo, PR, head, tier, team, and single-use run binding. */
  const verifyDispatchTicket = async (
    gh: GitHub,
    claims: Claims,
    rawTicket: unknown,
    pr: number,
    opts?: { head?: string; tier?: Tier; bind?: boolean },
  ): Promise<TriggerTicket> => {
    if (!deps.tickets) throw new HttpError(403, "workflow_dispatch trigger tickets are not enabled", "ticket");
    const repoInfo = await must(gh.rest<{ default_branch: string }>("GET", `/repos/${claims.repository}`), "read the repository");
    if (claims.ref !== `refs/heads/${repoInfo.default_branch}`) {
      throw new HttpError(403, `workflow_dispatch must run on refs/heads/${repoInfo.default_branch}, not ${claims.ref}`, "ref");
    }
    if (typeof rawTicket !== "string" || rawTicket === "") {
      throw new HttpError(403, "workflow_dispatch requires a signed trigger ticket", "ticket");
    }
    let ticket: TriggerTicket;
    try {
      ticket = deps.tickets.verify(rawTicket, Math.floor(now() / 1000));
    } catch (e) {
      throw new HttpError(403, `invalid trigger ticket: ${e instanceof Error ? e.message : String(e)}`, "ticket");
    }
    if (ticket.repo !== claims.repository) throw new HttpError(403, `ticket is for ${ticket.repo}, not ${claims.repository}`, "ticket");
    if (ticket.pr !== pr) throw new HttpError(403, `ticket is for pull request ${ticket.pr}, not ${pr}`, "ticket");
    if (opts?.head && ticket.head !== opts.head) throw new HttpError(403, `ticket is for ${ticket.head}, not ${opts.head}`, "ticket");
    if (opts?.tier === "deep" && ticket.tier !== "deep") throw new HttpError(403, "ticket does not authorize a deep review", "ticket");
    if (!(await member(gh, ticket.requester))) throw new HttpError(403, `${ticket.requester} is not an active member of ${cfg.team}`, "team");
    await claimTicket(ticket.id, ticket.exp, String(claims.run_id), opts?.bind === true);
    for (const v of inFlight.values()) {
      if (v.ticketId === ticket.id && v.runId === undefined) {
        v.runId = Number(claims.run_id);
        v.runUrl = `https://github.com/${claims.repository}/actions/runs/${claims.run_id}`;
      }
    }
    return ticket;
  };

  /**
   * withholds says why a clean review may not approve, or undefined when it may. A pull_request run's pull request
   * must be a team member's, whoever pushed to it, and any other run must be a team member's request, not an allowed
   * bot's. With verified commits required, every commit on the pull request since this App's last approval there
   * must also carry a signature GitHub verified, committed by a team member; reads that fail or take too long count
   * against it.
   */
  const withholds = async (gh: GitHub, claims: Claims, base: string, pr: number, pull: Pull, head: string, verified: boolean, ticket?: TriggerTicket): Promise<Unapproved | undefined> => {
    const requester = claims.event_name === "pull_request" ? pull.user.login : ticket ? ticket.requester : claims.actor;
    if (!(await member(gh, requester))) return "requester";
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

  /** admitted holds a run to the guard's rules: no forks, a push run only on its own pull request, from its base's workflow and on a team member's pull request, a workflow_dispatch run only with a verified ticket, and a comment request only from the team or an allowed bot. */
  const admitted = async (gh: GitHub, claims: Claims, pr: number, pull: Pull, ticket?: TriggerTicket): Promise<void> => {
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
    } else if (claims.event_name === "workflow_dispatch") {
      if (!ticket) throw new HttpError(403, "workflow_dispatch requires a signed trigger ticket", "ticket");
    } else if (!(await admits(gh, claims.actor))) {
      throw new HttpError(403, `${claims.actor} is not an active member of ${cfg.team}`, "team");
    }
  };

  /**
   * admittedPushes holds a pull_request run to who pushed: its own actor, when a push started it, and everyone who
   * pushed to the branch since. Pushes GitHub's activity does not account for count against it, as does a bot the
   * caller does not allow, when it says which it does.
   */
  const admittedPushes = async (gh: GitHub, claims: Claims, base: string, pr: number, start: { pushed?: unknown; startedAt?: unknown; allowedBots?: unknown }): Promise<void> => {
    const refuse = (why: string): never => {
      throw new HttpError(403, `${why}; a team member can ask for its review in a comment`, { reason: "pusher", code: "pusher" });
    };
    const [, started] = await mergeParents(gh, claims);
    const { head } = await must(gh.rest<Pull>("GET", `${base}/pulls/${pr}`), "read the pull request");
    const log = await must(gh.rest<Activity[]>("GET", `${base}/activity?ref=${encodeURIComponent(`refs/heads/${head.ref}`)}&per_page=100`), "read the branch's activity");
    // A branch reset to an earlier commit lists it more than once. The run started at the oldest listing close to
    // startedAt, else the newest before it; without startedAt, at the oldest of all.
    const at = Date.parse(String(start.startedAt));
    const listings = log.flatMap((a, i) => (a.after === started ? [{ i, late: Date.parse(a.timestamp) - at }] : []));
    const own = Number.isNaN(at) ? listings.at(-1) : (listings.findLast((l) => Math.abs(l.late) <= START_SLACK_MS) ?? listings.find((l) => l.late < 0));
    const since = log.slice(0, own?.i ?? 0);
    if ((listings.length > 0 && !own) || (head.sha !== started && !since.some((a) => a.after === head.sha))) {
      refuse(`GitHub does not say who pushed to pull request ${pr} since this run started`);
    }
    const listed = (login: string) => !Array.isArray(start.allowedBots) || !login.endsWith("[bot]") || start.allowedBots.includes(login);
    for (const login of new Set([...(start.pushed === true ? [claims.actor] : []), ...since.map((a) => a.actor?.login ?? "")])) {
      if (login === "") refuse(`a deleted account pushed to pull request ${pr}`);
      if (!listed(login) || !(await admits(gh, login))) refuse(`${login} pushed to pull request ${pr} and is neither an active member of ${cfg.team} nor an allowed bot`);
    }
  };

  /**
   * sessionAt is where the pull request a run asks about keeps its review session, once the run is
   * admitted on it as /publish admits one; a comment's run must also name a comment its actor left on
   * that pull request, and a workflow_dispatch run must carry a signed trigger ticket.
   */
  const sessionAt = async (req: IncomingMessage): Promise<{ sessions: Sessions; key: string }> => {
    const sessions = deps.sessions;
    if (!sessions) throw new HttpError(501, "this service keeps no sessions");
    const { claims, gh, owner, repo } = await authorize(req);
    const q = new URL(req.url ?? "", "http://seidroid").searchParams;
    const pr = positive(Number(q.get("pr")), "pr");
    const base = `/repos/${owner}/${repo}`;
    const pull = await must(gh.rest<Pull>("GET", `${base}/pulls/${pr}`), "read the pull request");
    if (claims.event_name === "workflow_dispatch") {
      const rawTicket = typeof req.headers["x-seidroid-ticket"] === "string" ? req.headers["x-seidroid-ticket"] : undefined;
      if (!rawTicket) throw new HttpError(403, `a ${claims.event_name} run has no pull request`, "event");
      const ticket = await verifyDispatchTicket(gh, claims, rawTicket, pr);
      await admitted(gh, claims, pr, pull, ticket);
    } else {
      await admitted(gh, claims, pr, pull);
      if (claims.event_name !== "pull_request") {
        const asked = Object.hasOwn(ASKED, claims.event_name) ? ASKED[claims.event_name]! : undefined;
        if (!asked) throw new HttpError(403, `a ${claims.event_name} run has no pull request`, "event");
        const id = positive(Number(q.get("comment")), "comment");
        const c = await must(gh.rest<Asked>("GET", asked.read(base, pr, id)), "read the comment");
        if (c.user.login !== claims.actor || !asked.on(c, base, pr)) throw new HttpError(403, `comment ${id} is not ${claims.actor}'s on pull request ${pr}`, "asker");
      }
    }
    return { sessions, key: `${prefix}${owner}/${repo}/${pr}/${q.get("shadow") === "false" ? "live" : "shadow"}/session.tar.zst` };
  };

  /** authenticateUser verifies a human GitHub user token via GET /user, rejecting bots and installation tokens. */
  const authenticateUser = async (req: IncomingMessage): Promise<{ login: string; callerGh: GitHub }> => {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) throw new HttpError(401, "no token", "token");
    const callerGh = userClient(token);
    const who = await callerGh.rest<{ login?: string; type?: string }>("GET", "/user");
    if (who.status === 0 || who.status === 429 || who.status >= 500) {
      throw new HttpError(503, `GitHub temporarily unavailable when verifying user token (HTTP ${who.status})`, "github_unavailable");
    }
    if (who.status !== 200) throw new HttpError(401, "invalid GitHub user token", "token");
    const login = who.data?.login;
    if (who.data?.type !== "User" || typeof login !== "string" || login === "" || login.endsWith("[bot]")) {
      throw new HttpError(403, "only a human GitHub user token may trigger reviews", "bot");
    }
    return { login, callerGh };
  };

  /** authorizeLocalRunner verifies that a local-review runner OIDC token comes from localRunnerRepo calling localWorkflow on trunk. */
  const authorizeLocalRunner = async (req: IncomingMessage, rawTicket: unknown): Promise<{ claims: Claims; ticket: LocalTicket; targetGh: GitHub; targetOwner: string; targetRepo: string }> => {
    if (!cfg.localRunnerRepo || !deps.tickets || !deps.localStore) {
      throw new HttpError(501, "local review runner is not configured");
    }
    const localWorkflow = cfg.localWorkflow ?? DEFAULT_LOCAL_WORKFLOW;
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) throw new HttpError(401, "no token", "token");
    const claims = await deps.verify(token).catch((e: Error) => {
      throw new HttpError(401, e.message, "token");
    });
    if (claims.repository !== cfg.localRunnerRepo) {
      throw new HttpError(403, `${claims.repository} is not the configured local runner ${cfg.localRunnerRepo}`, "runner");
    }
    if (claims.event_name !== "workflow_dispatch") {
      throw new HttpError(403, `local review runner must run on workflow_dispatch, not ${claims.event_name}`, "event");
    }
    if (!claims.job_workflow_ref.startsWith(`${localWorkflow}@`)) {
      throw new HttpError(403, `${claims.job_workflow_ref} is not ${localWorkflow}`, "workflow");
    }
    const nowSec = now() / 1000;
    for (const [jti, exp] of used) if (exp < nowSec - 120) used.delete(jti);
    if (used.has(claims.jti)) throw new HttpError(401, "token already used", "replay");
    used.set(claims.jti, claims.exp);

    const [rOwner, rRepo] = cfg.localRunnerRepo.split("/") as [string, string];
    const runnerGh = await deps.github(rOwner, rRepo);
    const [wOwner, wRepo] = localWorkflow.split("/");
    const onTrunk = await runnerGh.rest<{ status: string }>("GET", `/repos/${wOwner}/${wRepo}/compare/${claims.job_workflow_sha}...${cfg.trunk}`);
    if (onTrunk.status !== 200 || !["identical", "ahead"].includes(onTrunk.data.status)) {
      throw new HttpError(403, `${claims.job_workflow_sha} is not on ${wOwner}/${wRepo}@${cfg.trunk}`, "trunk");
    }
    const runnerInfo = await must(runnerGh.rest<{ default_branch: string }>("GET", `/repos/${cfg.localRunnerRepo}`), "read the local runner repository");
    if (claims.ref !== `refs/heads/${runnerInfo.default_branch}`) {
      throw new HttpError(403, `local review runner must run on refs/heads/${runnerInfo.default_branch}, not ${claims.ref}`, "ref");
    }

    if (typeof rawTicket !== "string" || rawTicket === "") {
      throw new HttpError(403, "local review runner requires a signed local ticket", "ticket");
    }
    let ticket: LocalTicket;
    try {
      ticket = deps.tickets.verifyLocal(rawTicket, Math.floor(now() / 1000));
    } catch (e) {
      throw new HttpError(403, `invalid local ticket: ${e instanceof Error ? e.message : String(e)}`, "ticket");
    }
    const [targetOwner, targetRepo] = ticket.repo.split("/") as [string, string];
    if (!cfg.owners.includes(targetOwner)) throw new HttpError(403, `${targetOwner} may not use this service`, "owner");
    const targetGh = await deps.github(targetOwner, targetRepo);
    if (!(await member(targetGh, ticket.requester))) {
      throw new HttpError(403, `${ticket.requester} is not an active member of ${cfg.team}`, "team");
    }
    return { claims, ticket, targetGh, targetOwner, targetRepo };
  };

  const routes: Record<string, (req: IncomingMessage) => Promise<unknown>> = {
    "GET /healthz": async () => ({ ok: true }),

    "POST /trigger": async (req) => {
      if (!deps.tickets) throw new HttpError(501, "programmatic trigger is not configured");
      const { login, callerGh } = await authenticateUser(req);
      const body = await json(req);
      if (typeof body.repo !== "string" || !REPO_NAME.test(body.repo)) throw new HttpError(400, "repo must be owner/repo");
      const [owner, repo] = body.repo.split("/") as [string, string];
      if (!cfg.owners.includes(owner)) throw new HttpError(403, `${owner} may not use this service`, "owner");
      const pr = positive(body.pr, "pr");
      const tier = parseTier(body.tier);
      if (body.ask !== undefined && typeof body.ask !== "string") throw new HttpError(400, "ask must be a string");
      const ask = typeof body.ask === "string" ? clipUtf8(clip(body.ask.trim(), MAX_ASK_CHARS), MAX_TICKET_ASK_BYTES) : "";
      if (body.head !== undefined && (typeof body.head !== "string" || !SHA.test(body.head))) throw new HttpError(400, "head must be a commit sha");

      const base = `/repos/${owner}/${repo}`;
      // Verify the caller's own token can read the target repository and pull request before acting as the App.
      const callerRepo = await callerGh.rest<{ full_name?: string }>("GET", base);
      if (callerRepo.status !== 200) {
        throw new HttpError(403, `caller token cannot read ${owner}/${repo} (GitHub answered ${callerRepo.status}); grant repository and pull-request read access`, "repo_access");
      }
      const callerPull = await callerGh.rest<{ number?: number }>("GET", `${base}/pulls/${pr}`);
      if (callerPull.status !== 200) {
        throw new HttpError(403, `caller token cannot read pull request ${owner}/${repo}#${pr} (GitHub answered ${callerPull.status}); grant pull-request read access`, "pr_access");
      }

      const gh = await deps.github(owner, repo);
      if (!(await member(gh, login))) throw new HttpError(403, `${login} is not an active member of ${cfg.team}`, "team");

      const pull = await must(gh.rest<Pull>("GET", `${base}/pulls/${pr}`), "read the pull request");
      if (pull.head.repo?.id !== pull.base.repo.id) throw new HttpError(403, `pull request ${pr} comes from a fork`, { reason: "fork", code: "fork" });
      if (pull.state !== "open") throw new HttpError(409, `pull request ${pr} is ${pull.state}`, { code: "pr_closed" });
      if (body.head && pull.head.sha !== body.head) throw new HttpError(409, `pull request ${pr} head is ${pull.head.sha}, not ${body.head}`, { code: "head_mismatch" });
      if (skipLabel && pull.labels?.some((l) => l.name === skipLabel)) {
        throw new HttpError(409, `pull request ${pr} has the ${skipLabel} label`, { code: "skip_label" });
      }

      const repoInfo = await must(gh.rest<{ default_branch: string; full_name?: string }>("GET", base), "read the repository");
      const canonicalRepo = repoInfo.full_name || body.repo;
      const ref = repoInfo.default_branch;

      const head = pull.head.sha;
      const flightKey = `${canonicalRepo}#${pr}@${head}`;
      const nowSec = Math.floor(now() / 1000);
      const cutoff = now() - 6 * 3600_000;
      for (const [k, v] of inFlight) {
        if (v.at < cutoff || (v.runId === undefined && v.exp !== undefined && nowSec >= v.exp)) inFlight.delete(k);
      }
      const tracked = inFlight.get(flightKey);
      if (tracked) {
        const boundRun = tracked.runId ?? (tracked.ticketId ? Number(claimedTickets.get(tracked.ticketId)?.run) || undefined : undefined);
        if (boundRun !== undefined) {
          const r = await gh.rest<{ status?: string; html_url?: string }>("GET", `${base}/actions/runs/${boundRun}`);
          if (r.status === 200 && r.data?.status && ACTIVE_RUN_STATUSES.has(r.data.status)) {
            return { dispatched: false, skipped: true, reason: "in_flight", repo: canonicalRepo, pr, head, tier: tracked.tier, runId: boundRun, runUrl: r.data.html_url ?? tracked.runUrl };
          }
          if (inFlight.get(flightKey) === tracked) inFlight.delete(flightKey);
          const raced = inFlight.get(flightKey);
          if (raced) {
            return { dispatched: false, skipped: true, reason: "in_flight", repo: canonicalRepo, pr, head, tier: raced.tier, ...(raced.runId !== undefined ? { runId: raced.runId } : {}), ...(raced.runUrl ? { runUrl: raced.runUrl } : {}) };
          }
        } else if (tracked.exp !== undefined ? nowSec < tracked.exp : now() - tracked.at < IN_FLIGHT_GRACE_MS) {
          return { dispatched: false, skipped: true, reason: "in_flight", repo: canonicalRepo, pr, head, tier: tracked.tier, ...(tracked.runUrl ? { runUrl: tracked.runUrl } : {}) };
        } else {
          inFlight.delete(flightKey);
        }
      }

      // Reserve synchronously before any further awaits so overlapping requests for the same PR/head dedupe.
      inFlight.set(flightKey, { tier, at: now() });
      try {
        const bot = await deps.bot();
        const botSlug = bot.replace(/\[bot\]$/, "");
        const checks = await gh.rest<{
          check_runs?: {
            name?: string;
            status?: string;
            conclusion?: string | null;
            details_url?: string;
            html_url?: string;
            app?: { slug?: string };
            output?: { summary?: string };
            pull_requests?: { number?: number; base?: { sha?: string }; head?: { sha?: string } }[];
          }[];
        }>("GET", `${base}/commits/${head}/check-runs?check_name=${encodeURIComponent(cfg.checkName)}&per_page=100`);
        const ownChecks = checks.status === 200
          ? (checks.data?.check_runs ?? []).filter((c) => c.name === cfg.checkName && (!c.app?.slug || c.app.slug === botSlug))
          : [];
        const checkMatchesPr = (c: (typeof ownChecks)[number]): boolean =>
          Array.isArray(c.pull_requests) && c.pull_requests.some((p) => p.number === pr && (!p.base?.sha || p.base.sha === pull.base.sha));
        const activeCheck = ownChecks.find(
          (c) => (c.status === "queued" || c.status === "in_progress") && (!c.pull_requests || c.pull_requests.length === 0 || checkMatchesPr(c)),
        );
        if (activeCheck) {
          inFlight.delete(flightKey);
          const activeTier: Tier = (activeCheck.output?.summary ?? "").startsWith("**Deep review**") ? "deep" : "standard";
          return { dispatched: false, skipped: true, reason: "in_flight", repo: canonicalRepo, pr, head, tier: activeTier, runUrl: activeCheck.details_url ?? activeCheck.html_url };
        }
        const prReviews = await all<{ user?: { login?: string } | null; commit_id?: string; body?: string; html_url?: string }>(
          gh,
          `${base}/pulls/${pr}/reviews`,
          3,
        ).catch(() => []);
        const ownPrReviews = prReviews.filter((r) => r.user?.login === bot && r.commit_id === head && (r.body ?? "").includes(MARKER.verdict));
        const findCompleted = (wantTier: Tier): { tier: Tier; runUrl?: string } | undefined => {
          const rev = ownPrReviews.find((r) => wantTier === "standard" || (r.body ?? "").includes("**Deep review**"));
          if (rev) {
            return { tier: (rev.body ?? "").includes("**Deep review**") ? "deep" : "standard", runUrl: rev.html_url };
          }
          const chk = ownChecks.find(
            (c) =>
              c.status === "completed" &&
              (c.conclusion === "success" || c.conclusion === "failure") &&
              checkMatchesPr(c) &&
              (wantTier === "standard" || (c.output?.summary ?? "").startsWith("**Deep review**")),
          );
          if (chk) {
            return { tier: (chk.output?.summary ?? "").startsWith("**Deep review**") ? "deep" : "standard", runUrl: chk.details_url ?? chk.html_url };
          }
          return undefined;
        };
        const reviewed = findCompleted(tier);
        if (reviewed) {
          inFlight.delete(flightKey);
          return { dispatched: false, skipped: true, reason: "already_reviewed", repo: canonicalRepo, pr, head, tier: reviewed.tier, ...(reviewed.runUrl ? { runUrl: reviewed.runUrl } : {}) };
        }

        // GitHub's workflow runs API omits workflow_dispatch inputs and sets head_sha to the default branch on
        // dispatch runs, so this check detects in-progress pull_request runs while dispatch runs are deduplicated
        // via inFlight and check-runs above.
        const runs = await gh.rest<{ workflow_runs?: { id: number; status?: string; head_sha?: string; html_url?: string }[] }>(
          "GET",
          `${base}/actions/workflows/${encodeURIComponent(callerWorkflow)}/runs?event=pull_request&per_page=20`,
        );
        if (runs.status === 200) {
          const activeRun = (runs.data?.workflow_runs ?? []).find((r) => r.status && ACTIVE_RUN_STATUSES.has(r.status) && r.head_sha === head);
          if (activeRun) {
            inFlight.delete(flightKey);
            return { dispatched: false, skipped: true, reason: "in_flight", repo: canonicalRepo, pr, head, tier: "standard", runId: activeRun.id, runUrl: activeRun.html_url };
          }
        }

        const ticketId = randomUUID();
        const deepKey = `ticket:${ticketId}`;
        let effectiveTier: Tier = tier;
        let deepCapped = false;
        if (tier === "deep" && !admitDeepKey(canonicalRepo, deepKey)) {
          effectiveTier = "standard";
          deepCapped = true;
          m.refusals.inc({ route: "POST /trigger", reason: "deep_cap" });
          const downgraded = findCompleted("standard");
          if (downgraded) {
            inFlight.delete(flightKey);
            return {
              dispatched: false,
              skipped: true,
              reason: "already_reviewed",
              repo: canonicalRepo,
              pr,
              head,
              tier: downgraded.tier,
              deepCapped: true,
              deepCap,
              ...(downgraded.runUrl ? { runUrl: downgraded.runUrl } : {}),
            };
          }
        }

        const ttlSeconds = cfg.ticketTtlSeconds ?? DEFAULT_TICKET_TTL_SECONDS;
        const ticketIat = Math.floor(now() / 1000);
        const ticket = deps.tickets.sign(
          { id: ticketId, repo: canonicalRepo, pr, head, tier: effectiveTier, deepCapped, requester: login, ...(ask ? { ask } : {}) },
          { ttlSeconds, nowSeconds: ticketIat },
        );

        const dispatched = await gh.rest<{ workflow_run_id?: number; html_url?: string }>(
          "POST",
          `${base}/actions/workflows/${encodeURIComponent(callerWorkflow)}/dispatches`,
          { ref, inputs: { pr: String(pr), tier: effectiveTier, ask, ticket }, return_run_details: true },
        );
        if (dispatched.status !== 200 && dispatched.status !== 204) {
          if (effectiveTier === "deep") releaseDeepKey(canonicalRepo, deepKey);
          if (dispatched.status === 403) {
            throw new HttpError(502, `the seidroid App lacks actions: write permission to dispatch ${callerWorkflow} on ${canonicalRepo}`);
          }
          throw new HttpError(502, `could not dispatch ${callerWorkflow} on ${canonicalRepo}@${ref}: ${dispatched.status}`);
        }

        // Only report runId/runUrl when GitHub returns run details for this dispatch; never guess from uncorrelated runs.
        const runId = dispatched.data?.workflow_run_id;
        const runUrl = dispatched.data?.html_url ?? (runId !== undefined ? `https://github.com/${canonicalRepo}/actions/runs/${runId}` : undefined);

        inFlight.set(flightKey, { runId, runUrl, tier: effectiveTier, at: now(), ticketId, exp: ticketIat + ttlSeconds });
        return {
          dispatched: true,
          skipped: false,
          repo: canonicalRepo,
          pr,
          head,
          tier: effectiveTier,
          requester: login,
          ...(runId !== undefined ? { runId } : {}),
          ...(runUrl ? { runUrl } : {}),
          ...(deepCapped ? { deepCapped: true, deepCap } : {}),
        };
      } catch (err) {
        inFlight.delete(flightKey);
        throw err;
      }
    },

    "POST /local": async (req) => {
      if (!deps.tickets || !deps.localStore || !cfg.localRunnerRepo) {
        throw new HttpError(501, "local review is not configured");
      }
      const { login, callerGh } = await authenticateUser(req);
      const body = await json(req, MAX_LOCAL_REQUEST);
      if (typeof body.repo !== "string" || !REPO_NAME.test(body.repo)) throw new HttpError(400, "repo must be owner/repo");
      const [owner, repo] = body.repo.split("/") as [string, string];
      if (!cfg.owners.includes(owner)) throw new HttpError(403, `${owner} may not use this service`, "owner");
      if (typeof body.base !== "string" || !SHA.test(body.base)) throw new HttpError(400, "base must be a commit sha");
      const tier = parseTier(body.tier);
      if (body.ask !== undefined && typeof body.ask !== "string") throw new HttpError(400, "ask must be a string");
      const ask = typeof body.ask === "string" ? clip(body.ask.trim(), MAX_ASK_CHARS) : "";
      if (typeof body.patch !== "string" || body.patch.length === 0) throw new HttpError(400, "patch must be a non-empty base64 string");
      const patchBytes = Buffer.from(body.patch, "base64");
      if (patchBytes.length === 0) throw new HttpError(400, "patch must not be empty");
      if (patchBytes.length > MAX_LOCAL_PATCH) {
        throw new HttpError(413, `patch is ${patchBytes.length} bytes, exceeding the ${MAX_LOCAL_PATCH} byte limit`, { code: "patch_too_large" });
      }

      // Verify the caller's own token can read the target repository before acting as the App.
      const callerRepo = await callerGh.rest<{ full_name?: string }>("GET", `/repos/${owner}/${repo}`);
      if (callerRepo.status !== 200) {
        throw new HttpError(403, `caller token cannot read ${owner}/${repo} (GitHub answered ${callerRepo.status}); grant repository read access`, "repo_access");
      }

      const gh = await deps.github(owner, repo);
      if (!(await member(gh, login))) throw new HttpError(403, `${login} is not an active member of ${cfg.team}`, "team");
      const targetInfo = await gh.rest<{ full_name?: string }>("GET", `/repos/${owner}/${repo}`);
      const canonicalRepo = (targetInfo.status === 200 && targetInfo.data?.full_name) ? targetInfo.data.full_name : body.repo;
      const baseCommit = await gh.rest<{ sha: string }>("GET", `/repos/${owner}/${repo}/commits/${body.base}`);
      if (baseCommit.status === 404) throw new HttpError(400, `base commit ${body.base} does not exist on ${canonicalRepo}`);
      if (baseCommit.status !== 200) throw new Error(`could not verify base commit ${body.base} on ${canonicalRepo}: ${baseCommit.status}`);

      const [rOwner, rRepo] = cfg.localRunnerRepo.split("/") as [string, string];
      const runnerGh = await deps.github(rOwner, rRepo);
      const runnerInfo = await must(runnerGh.rest<{ default_branch: string }>("GET", `/repos/${cfg.localRunnerRepo}`), "read the local runner repository");
      const runnerWorkflow = cfg.localRunnerWorkflow ?? DEFAULT_LOCAL_RUNNER_WORKFLOW;

      const id = randomUUID();
      const patchSha256 = createHash("sha256").update(patchBytes).digest("hex");
      const deepKey = `local:${id}`;
      let effectiveTier: Tier = tier;
      let deepCapped = false;
      if (tier === "deep" && !admitDeepKey(canonicalRepo, deepKey)) {
        effectiveTier = "standard";
        deepCapped = true;
        m.refusals.inc({ route: "POST /local", reason: "deep_cap" });
      }

      const createdAt = now();
      const job: LocalJob = {
        id,
        repo: canonicalRepo,
        base: body.base,
        patchSha256,
        tier: effectiveTier,
        deepCapped,
        requester: login,
        ...(ask ? { ask } : {}),
        status: "queued",
        createdAt,
        updatedAt: createdAt,
      };
      let patchStored = false;
      let jobStored = false;
      const rollback = async (reason: string) => {
        if (effectiveTier === "deep") releaseDeepKey(canonicalRepo, deepKey);
        if (patchStored) await deps.localStore!.deletePatch(id).catch(() => {});
        if (jobStored) {
          await deps.localStore!.updateJob(id, { status: "failed", error: reason, updatedAt: now() }).catch(() => {});
        }
      };

      let dispatched: { status: number; data?: { workflow_run_id?: number; html_url?: string } };
      try {
        await deps.localStore.putPatch(id, patchBytes);
        patchStored = true;
        await deps.localStore.putJob(job);
        jobStored = true;

        const ticket = deps.tickets.signLocal(
          { id, repo: canonicalRepo, base: body.base, patchSha256, tier: effectiveTier, deepCapped, requester: login },
          { ttlSeconds: cfg.ticketTtlSeconds, nowSeconds: Math.floor(createdAt / 1000) },
        );
        dispatched = await runnerGh.rest<{ workflow_run_id?: number; html_url?: string }>(
          "POST",
          `/repos/${cfg.localRunnerRepo}/actions/workflows/${encodeURIComponent(runnerWorkflow)}/dispatches`,
          { ref: runnerInfo.default_branch, inputs: { id, ticket }, return_run_details: true },
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await rollback(`dispatch error: ${clip(oneLine(msg), 200)}`);
        throw e;
      }
      if (dispatched.status !== 200 && dispatched.status !== 204) {
        await rollback(`dispatch failed (${dispatched.status})`);
        if (dispatched.status === 403) {
          throw new HttpError(502, `the seidroid App lacks actions: write permission to dispatch ${runnerWorkflow} on ${cfg.localRunnerRepo}`);
        }
        throw new HttpError(502, `could not dispatch ${runnerWorkflow} on ${cfg.localRunnerRepo}@${runnerInfo.default_branch}: ${dispatched.status}`);
      }

      const runId = dispatched.data?.workflow_run_id;
      const runUrl = dispatched.data?.html_url ?? (runId !== undefined ? `https://github.com/${cfg.localRunnerRepo}/actions/runs/${runId}` : undefined);
      if (runId !== undefined || runUrl) {
        await deps.localStore.updateJob(id, {
          ...(runId !== undefined ? { dispatchedRunId: String(runId) } : {}),
          ...(runUrl ? { runUrl } : {}),
          updatedAt: now(),
        }).catch((e: unknown) => {
          console.error(JSON.stringify({ route: "POST /local", id, warn: "updateJob after dispatch failed", error: e instanceof Error ? e.message : String(e) }));
        });
      }
      return {
        id,
        status: "queued",
        repo: canonicalRepo,
        base: body.base,
        tier: effectiveTier,
        requester: login,
        ...(deepCapped ? { deepCapped: true, deepCap } : {}),
        ...(runUrl ? { runUrl } : {}),
      };
    },

    "GET /local": async (req) => {
      if (!deps.localStore) throw new HttpError(501, "local review is not configured");
      const { login } = await authenticateUser(req);
      const id = new URL(req.url ?? "", "http://local").searchParams.get("id") ?? "";
      if (!LOCAL_ID.test(id)) throw new HttpError(400, "id must be a local review id");
      let job = await deps.localStore.getJob(id);
      if (!job) throw new HttpError(404, `local review ${id} not found`);
      if (job.requester !== login) throw new HttpError(403, "local review belongs to another requester", "requester");
      const t = now();
      const memberKey = login.toLowerCase();
      const cachedMember = memberCache.get(memberKey);
      if (!cachedMember || !cachedMember.ok || cachedMember.exp <= t) {
        const [owner, repo] = job.repo.split("/") as [string, string];
        const gh = await deps.github(owner, repo);
        const ok = await member(gh, login);
        if (!ok) {
          memberCache.delete(memberKey);
          throw new HttpError(403, `${login} is not an active member of ${cfg.team}`, "team");
        }
        if (memberCache.size > 1000) memberCache.clear();
        memberCache.set(memberKey, { ok: true, exp: t + MEMBER_CACHE_TTL_MS });
      }

      // Reconcile stuck or externally terminated runner jobs so polling clients do not hang forever.
      if (job.status === "queued" || job.status === "running") {
        let terminalError: string | undefined;
        let runActive = false;
        const trackRunId = job.claimedRun ?? job.dispatchedRunId;
        if (cfg.localRunnerRepo && trackRunId) {
          let cached = runStatusCache.get(id);
          if (!cached || t - cached.checkedAt >= LOCAL_RECONCILE_INTERVAL_MS) {
            const [rOwner, rRepo] = cfg.localRunnerRepo.split("/") as [string, string];
            const runnerGh = await deps.github(rOwner, rRepo).catch(() => undefined);
            const runRes = runnerGh
              ? await runnerGh.rest<{ status?: string; conclusion?: string | null }>("GET", `/repos/${cfg.localRunnerRepo}/actions/runs/${trackRunId}`).catch(() => undefined)
              : undefined;
            cached = runRes?.status === 200
              ? { checkedAt: t, status: runRes.data?.status, conclusion: runRes.data?.conclusion }
              : { checkedAt: t };
            if (runStatusCache.size > 1000) runStatusCache.clear();
            runStatusCache.set(id, cached);
          }
          if (cached.status === "completed") {
            const latest = await deps.localStore.getJob(id);
            if (latest && (latest.status === "completed" || latest.status === "failed")) {
              job = latest;
            } else {
              terminalError = `local review workflow run ended without reporting a verdict (${cached.conclusion ?? "unknown"})`;
            }
          } else if (cached.status) {
            runActive = true;
          }
        }
        if (!terminalError && !runActive && (job.status === "queued" || job.status === "running") && t - job.updatedAt > LOCAL_STUCK_JOB_MS) {
          terminalError = "local review timed out without reporting a verdict";
        }
        if (terminalError) {
          const expectedStatus = job.status;
          const expectedUpdatedAt = job.updatedAt;
          const failedJob = await deps.localStore.updateJob(
            id,
            { status: "failed", error: terminalError, updatedAt: t },
            (j) => (j.status === "queued" || j.status === "running") && j.status === expectedStatus && j.updatedAt === expectedUpdatedAt,
          );
          if (failedJob) job = failedJob;
          if (job.status === "failed") {
            runStatusCache.delete(id);
            await deps.localStore.deletePatch(id).catch((e: unknown) => {
              console.error(JSON.stringify({ route: "GET /local", id, warn: "deletePatch failed", error: e instanceof Error ? e.message : String(e) }));
            });
          }
        }
      } else {
        runStatusCache.delete(id);
      }

      return {
        id: job.id,
        status: job.status,
        repo: job.repo,
        base: job.base,
        tier: job.tier,
        deepCapped: job.deepCapped,
        ...(job.runUrl ? { runUrl: job.runUrl } : {}),
        ...(job.result ? { result: job.result } : {}),
        ...(job.error ? { error: job.error } : {}),
      };
    },

    "POST /local/patch": async (req) => {
      const body = await json(req);
      const { claims, ticket, targetOwner, targetRepo } = await authorizeLocalRunner(req, body.ticket);
      const job = await deps.localStore!.getJob(ticket.id);
      if (!job) throw new HttpError(404, `local review ${ticket.id} not found`);
      if (job.status === "completed" || job.status === "failed") {
        throw new HttpError(409, `local review ${ticket.id} is already ${job.status}`, { code: "already_terminal" });
      }
      const runKey = String(claims.run_id);
      if (job.dispatchedRunId && job.dispatchedRunId !== runKey) {
        throw new HttpError(403, "ticket is bound to another dispatched workflow run", "ticket_replay");
      }
      const existingClaim = job.claimedRun ?? claimedTickets.get(`local:${ticket.id}`)?.run;
      if (existingClaim && existingClaim !== runKey) {
        throw new HttpError(403, "ticket is already bound to another workflow run", "ticket_replay");
      }
      const winner = await deps.localStore!.claimRun(ticket.id, runKey);
      if (winner !== runKey) {
        claimedTickets.set(`local:${ticket.id}`, { run: winner, exp: ticket.exp });
        throw new HttpError(403, "ticket is already bound to another workflow run", "ticket_replay");
      }
      claimedTickets.set(`local:${ticket.id}`, { run: runKey, exp: ticket.exp });
      const patch = await deps.localStore!.getPatch(ticket.id);
      if (!patch) throw new HttpError(404, `patch for local review ${ticket.id} not found`);
      const actualHash = createHash("sha256").update(patch).digest("hex");
      if (actualHash !== ticket.patchSha256) {
        throw new HttpError(409, "stored patch hash does not match signed ticket");
      }
      if (!deps.readOnlyToken) throw new HttpError(501, "read-only checkout tokens are not configured");
      const checkoutToken = await deps.readOnlyToken(targetOwner, targetRepo);
      const runUrl = `https://github.com/${claims.repository}/actions/runs/${claims.run_id}/attempts/${claims.run_attempt}`;
      let applied = false;
      const updated = await deps.localStore!.updateJob(
        ticket.id,
        { claimedRun: runKey, status: "running", runUrl, updatedAt: now() },
        (j) => {
          applied = j.status === "queued" || j.status === "running";
          return applied;
        },
      );
      if (!updated) throw new HttpError(404, `local review ${ticket.id} not found`);
      if (!applied) {
        throw new HttpError(409, `local review ${ticket.id} is already ${updated.status}`, { code: "already_terminal" });
      }
      return {
        id: ticket.id,
        repo: ticket.repo,
        base: ticket.base,
        tier: ticket.tier,
        deepCapped: ticket.deepCapped,
        ask: job.ask ?? "",
        patchSha256: ticket.patchSha256,
        patch: patch.toString("base64"),
        checkoutToken,
      };
    },

    "POST /local/result": async (req) => {
      const body = await json(req);
      const { claims, ticket, targetGh, targetOwner, targetRepo } = await authorizeLocalRunner(req, body.ticket);
      const job = await deps.localStore!.getJob(ticket.id);
      if (!job) throw new HttpError(404, `local review ${ticket.id} not found`);
      const runKey = String(claims.run_id);
      const existingClaim = job.claimedRun ?? (await deps.localStore!.getClaim(ticket.id)) ?? claimedTickets.get(`local:${ticket.id}`)?.run;
      const isFailureReport = typeof (body.outcome as { failure?: unknown } | undefined)?.failure === "string";
      if (!existingClaim) {
        if (!isFailureReport) {
          throw new HttpError(403, "ticket has not been admitted at /local/patch", "ticket_unbound");
        }
        if (job.dispatchedRunId && job.dispatchedRunId !== runKey) {
          throw new HttpError(403, "ticket is bound to another dispatched workflow run", "ticket_replay");
        }
        const winner = await deps.localStore!.claimRun(ticket.id, runKey);
        if (winner !== runKey) {
          claimedTickets.set(`local:${ticket.id}`, { run: winner, exp: ticket.exp });
          throw new HttpError(403, "ticket is already bound to another workflow run", "ticket_replay");
        }
        claimedTickets.set(`local:${ticket.id}`, { run: runKey, exp: ticket.exp });
      } else if (existingClaim !== runKey) {
        throw new HttpError(403, "ticket is already bound to another workflow run", "ticket_replay");
      }
      if (job.status === "completed" || job.status === "failed") {
        throw new HttpError(409, `local review ${ticket.id} is already ${job.status}`, { code: "already_terminal" });
      }
      const runUrl = `https://github.com/${claims.repository}/actions/runs/${claims.run_id}/attempts/${claims.run_attempt}`;
      const durationSeconds = seconds(body.durationMs);
      const runs = runStats(body.runs);
      const cost = runs.reduce((sum, r) => sum + r.cost, 0);
      const outcome = await outcomeOf(targetGh, `/repos/${targetOwner}/${targetRepo}`, ticket.base, body.outcome, guidelinesPath(body.guidelines));
      let response: { id: string; status: "completed" | "failed" };
      let applied = false;
      const isActive = (j: LocalJob) => {
        applied = j.status === "queued" || j.status === "running";
        return applied;
      };
      if ("failure" in outcome) {
        const updated = await deps.localStore!.updateJob(
          ticket.id,
          { status: "failed", runUrl, error: outcome.failure, updatedAt: now() },
          isActive,
        );
        if (!updated) throw new HttpError(404, `local review ${ticket.id} not found`);
        if (!applied) {
          throw new HttpError(409, `local review ${ticket.id} is already ${updated.status}`, { code: "already_terminal" });
        }
        observeLocal(m, ticket.repo, ticket.tier, outcome, durationSeconds, runs);
        response = { id: ticket.id, status: "failed" };
      } else {
        const v = outcome.verdict;
        const pos = standing(v);
        const result: LocalReviewResult = {
          decision: pos.decision,
          conclusion: pos.conclusion,
          summary: v.submission.summary,
          findings: reportedFindings(v),
          blockers: blockers(v),
          nonBlockers: nonBlockers(v),
          preExisting: preExisting(v),
          durationMs: typeof body.durationMs === "number" && Number.isFinite(body.durationMs) ? Math.max(0, Math.round(body.durationMs)) : 0,
          cost,
          tier: ticket.tier,
          deepCapped: ticket.deepCapped,
        };
        const updated = await deps.localStore!.updateJob(
          ticket.id,
          { status: "completed", runUrl, result, updatedAt: now() },
          isActive,
        );
        if (!updated) throw new HttpError(404, `local review ${ticket.id} not found`);
        if (!applied) {
          throw new HttpError(409, `local review ${ticket.id} is already ${updated.status}`, { code: "already_terminal" });
        }
        observeLocal(m, ticket.repo, ticket.tier, outcome, durationSeconds, runs);
        response = { id: ticket.id, status: "completed" };
      }
      await deps.localStore!.deletePatch(ticket.id).catch((e: unknown) => {
        console.error(JSON.stringify({ route: "POST /local/result", id: ticket.id, warn: "deletePatch failed", error: e instanceof Error ? e.message : String(e) }));
      });
      return response;
    },

    "POST /allow": async (req) => {
      const { claims, gh, owner, repo } = await authorize(req);
      const body = await json(req);
      const pr = positive(body.pr, "pr");
      const tier = parseTier(body.tier);
      const commentId = body.comment !== undefined ? positive(body.comment, "comment") : undefined;
      const author = (await must(gh.rest<{ user: { login: string } }>("GET", `/repos/${owner}/${repo}/pulls/${pr}`), "read the pull request")).user.login;
      if (claims.event_name === "workflow_dispatch") {
        const ticket = await verifyDispatchTicket(gh, claims, body.ticket, pr, { bind: true });
        let effectiveTier: Tier = ticket.tier;
        let deepCapped = ticket.deepCapped;
        if (effectiveTier === "deep" && !admitDeep(claims, ticket)) {
          effectiveTier = "standard";
          deepCapped = true;
          m.refusals.inc({ route: "POST /allow", reason: "deep_cap" });
        }
        return {
          actor: true,
          author: await admits(gh, author),
          tier: effectiveTier,
          head: ticket.head,
          requester: ticket.requester,
          ...(ticket.ask ? { ask: ticket.ask } : {}),
          ...(deepCapped ? { deepCapped: true, deepCap } : {}),
        };
      }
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
      const ticket = claims.event_name === "workflow_dispatch" ? await verifyDispatchTicket(gh, claims, body.ticket, pr, { head: body.head, tier }) : undefined;
      const base = `/repos/${owner}/${repo}`;
      const pull = await must(gh.rest<Pull>("GET", `${base}/pulls/${pr}`), "read the pull request");
      await admitted(gh, claims, pr, pull, ticket);
      if (pull.state !== "open") throw new HttpError(409, `pull request ${pr} is ${pull.state}`, { code: "pr_closed" });
      if (pull.head.sha !== body.head) {
        const cmp = await gh.rest<{ status: string }>("GET", `${base}/compare/${body.head}...${pull.head.sha}`);
        if (cmp.data?.status !== "ahead") throw new HttpError(409, `${body.head} is not on pull request ${pr}`);
      }
      if (tier === "deep" && !admitDeep(claims, ticket)) {
        throw new HttpError(429, `${claims.repository} has reached its daily limit of ${deepCap} deep reviews`, { reason: "deep_cap", code: "deep_cap" });
      }
      const deepCapped = tier === "standard" && (ticket ? ticket.deepCapped : body.deepCapped === true && Object.hasOwn(ASKED, claims.event_name)) ? deepCap : undefined;
      const runUrl = `https://github.com/${claims.repository}/actions/runs/${claims.run_id}/attempts/${claims.run_attempt}`;
      const shadow = body.shadow !== false;
      const compared = cmp && shadow && tier === "standard";
      // A push run approves only the head it was started for, which a re-run or a later push may have moved past.
      const asked = body.approve === true && (claims.event_name !== "pull_request" || (await mergeParents(gh, claims))[1] === body.head);
      const unapproved = asked ? await withholds(gh, claims, base, pr, pull, body.head, body.requireVerifiedCommits === true, ticket) : undefined;
      const approve = asked && !unapproved;
      const durationSeconds = seconds(body.durationMs);
      const runs = runStats(body.runs);
      const cost = runs.length > 0 ? runs.reduce((sum, r) => sum + r.cost, 0) : undefined;
      const target = { owner, repo, pr, head: body.head, bot: await deps.bot(), runUrl, checkName: cfg.checkName, includeNits: body.includeNits === true, shadow, aiReviewCheck: !shadow && body.aiReviewCheck === true, approve, unapproved, externalId: compared ? pending(durationSeconds) : undefined, tier, durationSeconds, cost, deepCapped };
      const outcome = await outcomeOf(gh, base, pull.base.sha, body.outcome, guidelinesPath(body.guidelines));
      if (claims.event_name === "pull_request") await admittedPushes(gh, claims, base, pr, body);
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
  const trigger = claims.event_name === "pull_request" ? "push" : claims.event_name === "workflow_dispatch" ? "api" : "comment";
  m.reviews.inc({ repo, mode, trigger, tier, conclusion: report.conclusion, settled: !v ? "none" : v.settledBy ? "scouts" : "review" });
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

/** observeLocal records a CI-run local review under separate local labels, with no GitHub placement or v1 comparison. */
function observeLocal(m: Metrics, repo: string, tier: Tier, outcome: Outcome, took: number | undefined, runs: readonly RunStats[]): void {
  const mode = "local";
  const trigger = "local";
  const v: Verdict | undefined = "verdict" in outcome ? outcome.verdict : undefined;
  const conclusion = v ? standing(v).conclusion : "neutral";
  m.reviews.inc({ repo, mode, trigger, tier, conclusion, settled: !v ? "none" : v.settledBy ? "scouts" : "review" });
  if ("failure" in outcome) m.reviewFailures.inc({ repo, tier, reason: failureReason(outcome.failure) });
  if (took !== undefined) m.reviewSeconds.observe({ repo, mode, tier }, took);
  if (v) {
    const severity = { blocker: blockers(v).length, suggestion: nonBlockers(v).length, nit: 0, pre_existing: preExisting(v).length };
    for (const f of reportedFindings(v)) severity[f.severity]++;
    for (const [s, n] of Object.entries(severity)) m.findings.inc({ repo, mode, tier, severity: s }, n);
  }
  recordRuns(m, repo, runs, tier);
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

async function json(req: IncomingMessage, max = MAX_REQUEST): Promise<any> {
  const raw = await read(req, max);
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
    skipLabel: env("SEIDROID_SKIP_LABEL", DEFAULT_SKIP_LABEL),
    callerWorkflow: env("SEIDROID_CALLER_WORKFLOW", DEFAULT_CALLER_WORKFLOW),
    localRunnerRepo: env("SEIDROID_LOCAL_RUNNER_REPO", ""),
    localRunnerWorkflow: env("SEIDROID_LOCAL_RUNNER_WORKFLOW", DEFAULT_LOCAL_RUNNER_WORKFLOW),
    localWorkflow: env("SEIDROID_LOCAL_WORKFLOW", DEFAULT_LOCAL_WORKFLOW),
    sessionPrefix: env("SEIDROID_SESSION_PREFIX", ""),
  };
  const v1Check = env("SEIDROID_COMPARE_CHECK", "review");
  if (v1Check) cfg.compare = { check: v1Check, job: env("SEIDROID_COMPARE_JOB", "seidroid-review / Review"), guard: env("SEIDROID_COMPARE_GUARD", "seidroid-review / Guard"), waitMs: Number(env("SEIDROID_COMPARE_WAIT_MINUTES", "180")) * 60_000 };
  const audience = env("SEIDROID_AUDIENCE");
  if (!URL.canParse(audience) || new URL(audience).origin !== audience) throw new Error(`SEIDROID_AUDIENCE must be the service's own origin, such as https://seidroid.example, not ${JSON.stringify(audience)}`);
  const localStore = process.env.SEIDROID_SESSION_STORE === "s3" && process.env.SEIDROID_SESSION_BUCKET
    ? s3LocalStore(process.env.SEIDROID_SESSION_BUCKET, cfg.sessionPrefix ?? "")
    : undefined;
  const serve = handler(cfg, {
    verify: (t) => verifyToken(t, audience, keys),
    github: (o, r) => app.forRepo(o, r),
    readOnlyToken: (o, r) => app.readOnlyToken(o, r),
    bot: () => app.bot(),
    tickets: app.ticketSigner(),
    localStore,
    repos: () => app.repos(cfg.owners),
    publish,
    schedule: (tick) => setInterval(() => void tick(), COMPARE_EVERY_MS),
    sessions: sessionStore(process.env),
  });
  createServer((req, res) => void serve(req, res)).listen(Number(env("PORT", "8080")));
}
