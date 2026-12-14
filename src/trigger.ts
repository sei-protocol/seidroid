import { execFileSync } from "node:child_process";
import type { Tier } from "./scout.ts";

export const DEFAULT_SERVICE_URL = "https://seidroid.dev.platform.sei.io";

const PR_URL = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/.*)?$/;
const PR_QUALIFIED = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const PR_NUM = /^\d+$/;
const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface TriggerOptions {
  repo: string;
  pr: number;
  deep?: boolean;
  ask?: string;
  head?: string;
  wait?: boolean;
  serviceUrl?: string;
  token?: string;
  githubApi?: string;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
  log?: (line: string) => void;
  fetch?: typeof globalThis.fetch;
}

export interface TriggerResult {
  dispatched: boolean;
  skipped: boolean;
  reason?: string;
  repo: string;
  pr: number;
  head: string;
  tier: Tier;
  requester?: string;
  runId?: number;
  runUrl?: string;
  deepCapped?: boolean;
  deepCap?: number;
  status?: string;
  conclusion?: string | null;
}

/** originRepo infers owner/repo from the local repository's origin remote URL. */
export function originRepo(cwd = process.cwd()): string | undefined {
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const m = /(?:github\.com[:/])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(url);
    return m?.[1];
  } catch {
    return undefined;
  }
}

/** parsePrArg parses a PR number, owner/repo#N, or GitHub PR URL into { repo, pr }. */
export function parsePrArg(arg: string, explicitRepo?: string, cwd = process.cwd()): { repo: string; pr: number } {
  const fromUrl = PR_URL.exec(arg);
  if (fromUrl) {
    const pr = Number(fromUrl[2]);
    if (!Number.isSafeInteger(pr) || pr <= 0) throw new Error(`invalid pull request number in ${JSON.stringify(arg)}`);
    return { repo: explicitRepo ?? fromUrl[1]!, pr };
  }
  const qualified = PR_QUALIFIED.exec(arg);
  if (qualified) {
    const pr = Number(qualified[2]);
    if (!Number.isSafeInteger(pr) || pr <= 0) throw new Error(`invalid pull request number in ${JSON.stringify(arg)}`);
    return { repo: explicitRepo ?? qualified[1]!, pr };
  }
  if (PR_NUM.test(arg)) {
    const pr = Number(arg);
    if (!Number.isSafeInteger(pr) || pr <= 0) throw new Error(`pull request must be a positive integer, not ${JSON.stringify(arg)}`);
    const repo = explicitRepo ?? originRepo(cwd);
    if (!repo || !REPO_NAME.test(repo)) {
      throw new Error("could not infer repository from git origin; pass --repo owner/repo or owner/repo#pr");
    }
    return { repo, pr };
  }
  throw new Error(`expected a pull request number, owner/repo#pr, or GitHub PR URL, not ${JSON.stringify(arg)}`);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** validateServiceUrl requires https:// for non-loopback hosts so user tokens are never sent in cleartext. */
export function validateServiceUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`invalid service URL: ${JSON.stringify(raw)}`);
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname.toLowerCase()))) {
    throw new Error(`service URL must use https:// (http:// is only allowed for localhost/loopback), got ${JSON.stringify(raw)}`);
  }
  return raw.replace(/\/+$/, "");
}

/** resolveGitHubToken returns the caller's GitHub user token from env or `gh auth token`. */
export function resolveGitHubToken(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.SEIDROID_GITHUB_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    const token = execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (token) return token;
  } catch {
    // gh CLI unavailable or unauthenticated
  }
  throw new Error("no GitHub user token found; set GITHUB_TOKEN (fine-grained PAT with repository and pull-request read access, or user-to-server token) or run `gh auth login`");
}

/** triggerReview calls POST /trigger on the seidroid service and optionally waits for the workflow run to finish. */
export async function triggerReview(opts: TriggerOptions): Promise<TriggerResult> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const serviceUrl = validateServiceUrl(opts.serviceUrl ?? process.env.SEIDROID_SERVICE_URL ?? DEFAULT_SERVICE_URL);
  const token = opts.token ?? resolveGitHubToken();
  const tier: Tier = opts.deep ? "deep" : "standard";
  const body = {
    repo: opts.repo,
    pr: opts.pr,
    tier,
    ...(opts.ask ? { ask: opts.ask } : {}),
    ...(opts.head ? { head: opts.head } : {}),
  };

  const res = await fetchFn(`${serviceUrl}/trigger`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    const detail = data?.error ? `${data.error}${data.code ? ` (${data.code})` : ""}` : res.statusText;
    throw new Error(`seidroid /trigger answered ${res.status}: ${detail}`);
  }
  const result = data as TriggerResult;

  if (opts.wait && result.reason !== "already_reviewed") {
    if (result.runId === undefined) {
      throw new Error(`cannot wait for review: service did not return a workflow run ID${result.runUrl ? ` (${result.runUrl})` : ""}`);
    }
    const api = (opts.githubApi ?? "https://api.github.com").replace(/\/+$/, "");
    const pollMs = opts.pollIntervalMs ?? 5_000;
    const deadline = Date.now() + (opts.waitTimeoutMs ?? 45 * 60_000);
    opts.log?.(`seidroid: waiting for run ${result.runUrl ?? result.runId}...`);
    while (Date.now() < deadline) {
      const r = await fetchFn(`${api}/repos/${opts.repo}/actions/runs/${result.runId}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) throw new Error(`could not poll workflow run ${result.runId}: ${r.status}`);
      const run = (await r.json()) as { status?: string; conclusion?: string | null; html_url?: string };
      result.status = run.status;
      result.conclusion = run.conclusion ?? null;
      if (run.html_url) result.runUrl = run.html_url;
      if (run.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    if (result.status !== "completed") {
      throw new Error(`timed out waiting for workflow run ${result.runUrl ?? result.runId}`);
    }
  }

  return result;
}

/** formatTriggerResult renders a TriggerResult for human terminal output. */
export function formatTriggerResult(res: TriggerResult): string {
  const lines: string[] = [];
  const shortSha = res.head ? res.head.slice(0, 12) : "";
  if (res.skipped) {
    lines.push(`Skipped (${res.reason ?? "skipped"}) for ${res.repo}#${res.pr}${shortSha ? ` (${shortSha})` : ""}`);
  } else {
    lines.push(`Dispatched ${res.tier} review for ${res.repo}#${res.pr}${shortSha ? ` (${shortSha})` : ""}`);
  }
  if (res.deepCapped) {
    lines.push(`Note: daily deep-review cap (${res.deepCap ?? 0}) reached; downgraded to standard review.`);
  }
  if (res.runUrl) lines.push(`Run: ${res.runUrl}`);
  if (res.status === "completed") lines.push(`Result: ${res.conclusion ?? "completed"}`);
  return `${lines.join("\n")}\n`;
}

/** triggerExitCode maps a TriggerResult to a CLI exit code: 0 ok, 2 failed conclusion, 1 error. */
export function triggerExitCode(res: TriggerResult): number {
  if (res.status === "completed" && res.conclusion && res.conclusion !== "success" && res.conclusion !== "neutral" && res.conclusion !== "skipped") {
    return 2;
  }
  return 0;
}
