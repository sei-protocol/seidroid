import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_LOCAL_PATCH, type LocalReviewResult } from "./local-store.ts";
import { DEFAULT_SERVICE_URL, originRepo, resolveGitHubToken, validateServiceUrl } from "./trigger.ts";

export interface LocalPatch {
  repo: string;
  base: string;
  patch: Buffer;
}

export interface LocalReviewOptions {
  cwd?: string;
  repo?: string;
  base?: string;
  staged?: boolean;
  deep?: boolean;
  ask?: string;
  resume?: string;
  wait?: boolean;
  serviceUrl?: string;
  token?: string;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
  maxPatchBytes?: number;
  log?: (line: string) => void;
  fetch?: typeof globalThis.fetch;
}

export interface LocalReviewResponse {
  id: string;
  status: "queued" | "running" | "completed" | "failed";
  repo: string;
  base: string;
  tier: "standard" | "deep";
  deepCapped?: boolean;
  deepCap?: number;
  runUrl?: string;
  result?: LocalReviewResult;
  error?: string;
}

const SHA = /^[0-9a-f]{40}$/;

/** DEFAULT_LOCAL_WAIT_TIMEOUT_MS exceeds the 45-minute default runner workflow timeout so slow/deep runs finish before the CLI times out. */
export const DEFAULT_LOCAL_WAIT_TIMEOUT_MS = 50 * 60_000;

/** DIFF_FLAGS keeps generated patches independent of developer git config (diff.noprefix, diff.relative, diff.context, diff.submodule, diff.external, color.diff, textconv). */
const DIFF_FLAGS = ["--binary", "--full-index", "-U3", "--submodule=short", "--no-ext-diff", "--no-color", "--no-textconv", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/"] as const;

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Buffer {
  return execFileSync("git", args, { cwd, env: env ?? process.env, maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
}

function gitText(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return git(cwd, args, env).toString("utf8").trim();
}

/** resolveOriginDefaultBranch returns the origin default branch ref (e.g. refs/remotes/origin/main) or throws if absent. */
export function resolveOriginDefaultBranch(cwd: string): string {
  try {
    const sym = gitText(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
    if (sym) {
      gitText(cwd, ["rev-parse", "--verify", "--quiet", `${sym}^{commit}`]);
      return sym;
    }
  } catch {
    // Fall through to common default branch names on origin.
  }
  for (const candidate of ["refs/remotes/origin/main", "refs/remotes/origin/master"]) {
    try {
      gitText(cwd, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error("origin default branch not found; run 'git fetch origin' or pass --base <origin-ref>");
}

/** isOnOrigin reports whether commit sha is reachable from at least one refs/remotes/origin/* ref. */
function isOnOrigin(cwd: string, sha: string): boolean {
  try {
    const refs = gitText(cwd, ["for-each-ref", "--format=%(refname)", `--contains=${sha}`, "refs/remotes/origin/"]);
    return refs.length > 0;
  } catch {
    return false;
  }
}

/**
 * buildLocalPatch computes the merge base on origin and builds a binary-safe git patch
 * covering either all local commits + uncommitted + untracked files, or staged changes only (--staged).
 */
export function buildLocalPatch(opts: { cwd?: string; repo?: string; base?: string; staged?: boolean; maxPatchBytes?: number } = {}): LocalPatch {
  const cwd = opts.cwd ?? process.cwd();
  const root = gitText(cwd, ["rev-parse", "--show-toplevel"]);
  const maxBytes = opts.maxPatchBytes ?? MAX_LOCAL_PATCH;
  const repo = opts.repo ?? originRepo(root);
  if (!repo) throw new Error("could not infer repository from git origin; pass --repo owner/repo");

  const headSha = gitText(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
  let baseSha: string;
  let patch: Buffer;

  if (opts.staged) {
    if (opts.base) {
      const refSha = gitText(root, ["rev-parse", "--verify", `${opts.base}^{commit}`]);
      if (refSha !== headSha) {
        throw new Error("--staged only reviews changes staged against HEAD; omit --base or --staged");
      }
    }
    if (!isOnOrigin(root, headSha)) {
      throw new Error("--staged requires HEAD to exist on origin; push local commits or omit --staged to include them");
    }
    baseSha = headSha;
    patch = git(root, ["diff", "--cached", ...DIFF_FLAGS]);
  } else {
    const baseRef = opts.base ?? resolveOriginDefaultBranch(root);
    try {
      gitText(root, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]);
    } catch {
      throw new Error(`base ref ${baseRef} does not exist locally; run 'git fetch origin'`);
    }
    baseSha = gitText(root, ["merge-base", baseRef, "HEAD"]);
    if (!SHA.test(baseSha) || !isOnOrigin(root, baseSha)) {
      throw new Error(`merge base ${baseSha} with ${baseRef} does not exist on origin; run 'git fetch origin'`);
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "seidroid-patch-"));
    try {
      const tmpIndex = path.join(tmpDir, "index");
      const tmpObjects = path.join(tmpDir, "objects");
      mkdirSync(tmpObjects, { recursive: true });
      const gitDir = path.resolve(root, gitText(root, ["rev-parse", "--git-dir"]));
      const gitCommonDir = path.resolve(root, gitText(root, ["rev-parse", "--git-common-dir"]));
      const realIndex = path.join(gitDir, "index");
      const realObjects = process.env.GIT_OBJECT_DIRECTORY
        ? path.resolve(root, process.env.GIT_OBJECT_DIRECTORY)
        : path.join(gitCommonDir, "objects");
      const alternates = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES
        ? `${realObjects}${path.delimiter}${process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES}`
        : realObjects;
      const env = {
        ...process.env,
        GIT_INDEX_FILE: tmpIndex,
        GIT_OBJECT_DIRECTORY: tmpObjects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates,
      };
      if (existsSync(realIndex)) {
        copyFileSync(realIndex, tmpIndex);
      } else {
        git(root, ["read-tree", headSha], env);
      }
      git(root, ["add", "-A"], env);
      patch = git(root, ["diff", "--cached", ...DIFF_FLAGS, baseSha], env);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (patch.length === 0) {
    throw new Error(opts.staged ? "no staged changes to review" : "no local changes to review");
  }
  if (patch.length > maxBytes) {
    const mib = (n: number) => `${(n / (1024 * 1024)).toFixed(2)} MiB`;
    throw new Error(`patch is ${mib(patch.length)}, exceeding the ${mib(maxBytes)} limit; narrow the diff or use --staged`);
  }
  return { repo, base: baseSha, patch };
}

const isTransientStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/** runLocalReview submits the local patch (or resumes an existing job id) and polls for the verdict (default wait=true). */
export async function runLocalReview(opts: LocalReviewOptions = {}): Promise<LocalReviewResponse> {
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const serviceUrl = validateServiceUrl(opts.serviceUrl ?? process.env.SEIDROID_SERVICE_URL ?? DEFAULT_SERVICE_URL);
  const token = opts.token ?? resolveGitHubToken();
  const wait = opts.wait !== false;

  let jobId: string;
  let lastStatus: LocalReviewResponse["status"] | undefined;
  let immediatePoll = false;

  if (opts.resume !== undefined) {
    jobId = opts.resume.trim();
    if (!jobId) throw new Error("--resume requires a local review id");
    immediatePoll = true;
    opts.log?.(`Resuming local review ${jobId}...`);
  } else {
    const { repo, base, patch } = buildLocalPatch({
      cwd: opts.cwd,
      repo: opts.repo,
      base: opts.base,
      staged: opts.staged,
      maxPatchBytes: opts.maxPatchBytes,
    });

    opts.log?.(`Uploading patch (${(patch.length / 1024).toFixed(1)} KiB) for ${repo} @ ${base.slice(0, 12)}...`);
    const submitRes = await fetchFn(`${serviceUrl}/local`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        repo,
        base,
        tier: opts.deep ? "deep" : "standard",
        ...(opts.ask ? { ask: opts.ask } : {}),
        patch: patch.toString("base64"),
      }),
    });
    const submitBody = (await submitRes.json().catch(() => ({}))) as LocalReviewResponse & { error?: string };
    if (!submitRes.ok) {
      throw new Error(submitBody.error ?? `POST /local failed with HTTP ${submitRes.status}`);
    }
    if (submitBody.deepCapped) {
      opts.log?.(`Note: ${repo} reached its daily deep review limit; downgraded to standard review.`);
    }
    opts.log?.(`Local review ${submitBody.id} queued (${submitBody.tier})${submitBody.runUrl ? `: ${submitBody.runUrl}` : ""}`);

    if (!wait) return submitBody;
    jobId = submitBody.id;
    lastStatus = submitBody.status;
  }

  const pollMs = opts.pollIntervalMs ?? 5_000;
  const timeoutMs = opts.waitTimeoutMs ?? DEFAULT_LOCAL_WAIT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let consecutiveErrors = 0;
  let lastTransientError: string | undefined;

  while (true) {
    if (!immediatePoll) {
      const delay = consecutiveErrors > 0
        ? Math.min(30_000, pollMs * 2 ** Math.min(consecutiveErrors - 1, 4))
        : pollMs;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(delay, remaining)));
    }
    immediatePoll = false;

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;

    let pollRes: Response;
    let pollBody: LocalReviewResponse & { error?: string };
    try {
      pollRes = await fetchFn(`${serviceUrl}/local?id=${encodeURIComponent(jobId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(remaining),
      });
      const text = await pollRes.text();
      try {
        pollBody = text ? (JSON.parse(text) as LocalReviewResponse & { error?: string }) : ({} as LocalReviewResponse & { error?: string });
      } catch {
        pollBody = {} as LocalReviewResponse & { error?: string };
      }
    } catch (e) {
      consecutiveErrors++;
      lastTransientError = e instanceof Error ? e.message : String(e);
      opts.log?.(`Transient error polling local review ${jobId} (${lastTransientError}); retrying...`);
      if (Date.now() >= deadline) break;
      continue;
    }
    if (!pollRes.ok) {
      const msg = pollBody.error ?? `GET /local failed with HTTP ${pollRes.status}`;
      if (isTransientStatus(pollRes.status)) {
        consecutiveErrors++;
        lastTransientError = msg;
        opts.log?.(`Transient error polling local review ${jobId} (${msg}); retrying...`);
        if (Date.now() >= deadline) break;
        continue;
      }
      throw new Error(`${msg} (resume with: seidroid review --local --resume ${jobId})`);
    }

    consecutiveErrors = 0;
    lastTransientError = undefined;
    if (pollBody.status !== lastStatus) {
      lastStatus = pollBody.status;
      opts.log?.(`Local review ${pollBody.id}: ${pollBody.status}`);
    }
    if (!wait || pollBody.status === "completed" || pollBody.status === "failed") {
      return pollBody;
    }
    if (Date.now() >= deadline) break;
  }

  const detail = lastTransientError ? ` (last error: ${lastTransientError})` : "";
  throw new Error(
    `timed out waiting for local review ${jobId} after ${Math.round(timeoutMs / 1000)}s${detail}; resume with: seidroid review --local --resume ${jobId}`,
  );
}

/** formatLocalReview formats a local review response for human terminal output. */
export function formatLocalReview(res: LocalReviewResponse): string {
  if (res.status === "queued" || res.status === "running") {
    return `Local review ${res.id} is ${res.status} (${res.repo} @ ${res.base.slice(0, 12)}, tier: ${res.tier})${res.runUrl ? `\nRun: ${res.runUrl}` : ""}`;
  }
  if (res.status === "failed" || !res.result) {
    return `Local review ${res.id} failed: ${res.error ?? "unknown error"}`;
  }
  const r = res.result;
  const lines: string[] = [];
  const label = r.decision === "request_changes" ? "REQUEST CHANGES" : r.decision === "approve" ? "APPROVE" : "COMMENT";
  lines.push(`Verdict: ${label} (${r.tier}${r.deepCapped ? ", downgraded from deep" : ""})`);
  if (r.summary) lines.push("", r.summary);

  const lineBlockers = r.findings.filter((f) => f.severity === "blocker");
  const freeBlockers = r.blockers ?? [];
  const totalBlockers = lineBlockers.length + freeBlockers.length;
  if (totalBlockers > 0) {
    lines.push("", `BLOCKERS (${totalBlockers}):`);
    for (const f of lineBlockers) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      lines.push(`- ${loc} — ${f.detail.replace(/\n/g, "\n  ")}`);
    }
    for (const b of freeBlockers) {
      lines.push(`- ${b.replace(/\n/g, "\n  ")}`);
    }
  }

  const suggestions = r.findings.filter((f) => f.severity === "suggestion");
  if (suggestions.length > 0) {
    lines.push("", `SUGGESTIONS (${suggestions.length}):`);
    for (const f of suggestions) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      lines.push(`- ${loc} — ${f.detail.replace(/\n/g, "\n  ")}`);
    }
  }

  const freeNonBlockers = r.nonBlockers ?? [];
  if (freeNonBlockers.length > 0) {
    lines.push("", `NON-BLOCKING (${freeNonBlockers.length}):`);
    for (const n of freeNonBlockers) {
      lines.push(`- ${n.replace(/\n/g, "\n  ")}`);
    }
  }

  const nits = r.findings.filter((f) => f.severity === "nit");
  if (nits.length > 0) {
    lines.push("", `NITS (${nits.length}):`);
    for (const f of nits) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      lines.push(`- ${loc} — ${f.detail.replace(/\n/g, "\n  ")}`);
    }
  }

  if (r.preExisting.length > 0) {
    lines.push("", `PRE-EXISTING (${r.preExisting.length}):`);
    for (const p of r.preExisting) {
      lines.push(`- [${p.severity}] ${p.body.replace(/\n/g, "\n  ")}`);
    }
  }

  const secs = (r.durationMs / 1000).toFixed(1);
  lines.push("", `Time: ${secs}s | Cost: $${r.cost.toFixed(4)}`);
  return lines.join("\n");
}

/** localExitCode maps a local review response to a CLI exit code: 0 clean/queued, 2 blockers, 1 failure. */
export function localExitCode(res: LocalReviewResponse): number {
  if (res.status === "failed") return 1;
  if (res.status === "completed") {
    if (!res.result) return 1;
    return res.result.decision === "request_changes" ? 2 : 0;
  }
  return 0;
}
