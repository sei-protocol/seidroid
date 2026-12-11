import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

export interface PinLocation {
  file: string;
  line: number;
}

export interface ActionPin {
  /** owner/repo on github.com. */
  repo: string;
  /** 40-character lowercase hex commit SHA. */
  sha: string;
  /** Named ref parsed from an inline `# <ref>` comment, if the comment looks like a ref. */
  ref?: string;
  /** True when an inline `# ...` comment was present (distinguishes prose comments from commentless pins). */
  hasComment?: boolean;
  /** Diff locations (file and new-file line number) where this pin was added. */
  locations: PinLocation[];
}

export type PinStatus = "verified" | "moved" | "mismatch" | "missing-ref" | "unverified";

export interface ActionPinResult extends ActionPin {
  status: PinStatus;
  /** What the check found: matched ref, actual SHA(s) for mismatch, or why it is unverified. */
  detail: string;
}

export interface ActionPinReport {
  pins: ActionPinResult[];
  /** Distinct pins beyond the cap that were not checked. */
  omitted: number;
}

/** LsRemote queries a repository's advertised refs and returns raw `git ls-remote` output. */
export type LsRemote = (repo: string, patterns: readonly string[], timeoutMs: number) => Promise<string>;

export interface VerifyOptions {
  maxPins?: number;
  perRepoTimeoutMs?: number;
  totalTimeoutMs?: number;
  concurrency?: number;
  lsRemote?: LsRemote;
}

export const MAX_PINS = 30;
export const PER_REPO_TIMEOUT_MS = 10_000;
export const TOTAL_TIMEOUT_MS = 30_000;
export const PIN_CONCURRENCY = 4;
const MAX_OUTPUT_BYTES = 1 << 20;

const WORKFLOW_OR_ACTION_FILE = /^(?:\.github\/workflows\/[^/]+\.ya?ml|(?:.*\/)?action\.ya?ml)$/;
const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const USES_LINE =
  /^\s*(?:-\s+)?uses:[ \t]+(['"]?)([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]+)(?:\/[^\s@'"#]+)?@([0-9a-fA-F]{40})\1(?:[ \t]*(?:#[ \t]*(.*))?)?$/;

const PROXY_ENV_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"] as const;

const VERSION_REF = /^v?\d+(?:\.\d+(?:\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?)?$/;
const EXACT_RELEASE_TAG = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const isExplicitOrVersionRef = (ref: string): boolean => VERSION_REF.test(ref) || ref.startsWith("refs/tags/") || ref.startsWith("refs/heads/");

/**
 * isFloatingTag reports whether tag is a floating major or major.minor version tag
 * (such as `v4`, `v4.4`, `4`, `4.4`) rather than an exact release tag (such as `v4.4.0`
 * or `v2.9.3-rc.1`). Floating tags are expected to advance to newer patch releases, so a
 * SHA pinned to an earlier release in the same series is reported as `moved` rather than
 * a blocking `mismatch`.
 */
export const isFloatingTag = (tag: string): boolean => /^v?\d+(?:\.\d+)?$/.test(tag);

/** isValidRef reports whether ref is a safe git ref name without globs or control characters. */
export function isValidRef(ref: string): boolean {
  if (ref.length === 0 || ref.length > 255) return false;
  if (ref.startsWith("/") || ref.endsWith("/") || ref.startsWith(".") || ref.endsWith(".") || ref.startsWith("-")) return false;
  if (ref.includes("..") || ref.includes("//") || ref.includes("@{")) return false;
  if (/[\x00-\x1f\x7f ~^:?*[\\]/.test(ref)) return false;
  for (const part of ref.split("/")) {
    if (part.startsWith(".") || part.endsWith(".lock")) return false;
  }
  return true;
}

/**
 * parseCommentRef extracts a git ref from a trimmed inline comment only when it looks like a ref:
 * a version tag (`v4`, `v4.4.0`, `4.1.2`), an explicit `refs/tags/...` or `refs/heads/...` path
 * (each allowing trailing commentary), or a single valid git ref token (such as `master` or `main`)
 * with nothing after it. Multi-word prose comments return undefined.
 */
export function parseCommentRef(comment: string): string | undefined {
  if (comment === "") return undefined;
  const tokens = comment.split(/\s+/);
  const first = tokens[0]!;
  if (!isValidRef(first)) return undefined;
  if (VERSION_REF.test(first) || first.startsWith("refs/tags/") || first.startsWith("refs/heads/")) {
    return first;
  }
  return tokens.length === 1 ? first : undefined;
}

/**
 * extractActionPins scans a unified diff for added GitHub Actions `uses: owner/repo[/path]@<40-hex>`
 * lines in workflow and composite action files, deduplicated by (repo, sha, ref/comment-kind) in first-seen order.
 */
export function extractActionPins(diff: string): ActionPin[] {
  let state: "none" | "header" | "hunk" = "none";
  let file: string | undefined;
  let right = 0;
  const byKey = new Map<string, ActionPin>();

  for (const raw of diff.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("diff --git ")) {
      state = "header";
      file = undefined;
      right = 0;
      continue;
    }
    if (state === "header") {
      if (line.startsWith("+++ b/")) {
        const name = line.slice(6);
        file = WORKFLOW_OR_ACTION_FILE.test(name) ? name : undefined;
      } else if (line.startsWith("+++ ")) {
        file = undefined;
      } else {
        const h = HUNK.exec(line);
        if (h) {
          state = "hunk";
          right = Number(h[2]);
        }
      }
      continue;
    }
    if (state !== "hunk") continue;

    const h = HUNK.exec(line);
    if (h) {
      right = Number(h[2]);
      continue;
    }
    if (line.startsWith(" ")) {
      right++;
      continue;
    }
    if (!line.startsWith("+")) continue;

    const lineNo = right++;
    if (!file) continue;

    const m = USES_LINE.exec(line.slice(1));
    if (!m) continue;
    const owner = m[2]!;
    const repoName = m[3]!;
    if (repoName === "." || repoName === ".." || repoName.startsWith("-")) continue;
    const repo = `${owner}/${repoName}`;
    const sha = m[4]!.toLowerCase();
    const comment = m[5]?.trim() ?? "";
    const ref = parseCommentRef(comment);
    const hasComment = comment !== "";

    const key = `${repo}\0${sha}\0${ref ?? (hasComment ? "\x01prose" : "")}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.locations.push({ file, line: lineNo });
    } else {
      byKey.set(key, {
        repo,
        sha,
        ...(ref !== undefined ? { ref } : {}),
        ...(hasComment ? { hasComment: true } : {}),
        locations: [{ file, line: lineNo }],
      });
    }
  }
  return [...byKey.values()];
}

export interface RemoteRefs {
  heads: Map<string, string>;
  tags: Map<string, string>;
  peeledTags: Map<string, string>;
}

/** parseLsRemote parses `git ls-remote` lines into branches, lightweight tags and peeled annotated tags. */
export function parseLsRemote(stdout: string): RemoteRefs {
  const heads = new Map<string, string>();
  const tags = new Map<string, string>();
  const peeledTags = new Map<string, string>();
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    const tab = line.indexOf("\t");
    if (tab !== 40) continue;
    const sha = line.slice(0, 40).toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(sha)) continue;
    const name = line.slice(41);
    if (name.startsWith("refs/heads/")) {
      heads.set(name.slice("refs/heads/".length), sha);
    } else if (name.startsWith("refs/tags/")) {
      const tag = name.slice("refs/tags/".length);
      if (tag.endsWith("^{}")) peeledTags.set(tag.slice(0, -3), sha);
      else tags.set(tag, sha);
    }
  }
  return { heads, tags, peeledTags };
}

const tagCommit = (remote: RemoteRefs, name: string): string | undefined => remote.peeledTags.get(name) ?? remote.tags.get(name);

function findMatchingTag(remote: RemoteRefs, sha: string, options?: { seriesPrefix?: string; exactReleaseOnly?: boolean }): string | undefined {
  const matches = (name: string): boolean => {
    if (options?.seriesPrefix !== undefined && !name.startsWith(options.seriesPrefix)) return false;
    if (options?.exactReleaseOnly && !EXACT_RELEASE_TAG.test(name)) return false;
    return true;
  };
  for (const name of remote.tags.keys()) {
    if (matches(name) && tagCommit(remote, name) === sha) return `refs/tags/${name}`;
  }
  for (const [name, peeled] of remote.peeledTags) {
    if (matches(name) && peeled === sha) return `refs/tags/${name}`;
  }
  return undefined;
}

function findAdvertisedRef(remote: RemoteRefs, sha: string): string | undefined {
  const tag = findMatchingTag(remote, sha);
  if (tag !== undefined) return tag;
  for (const [name, head] of remote.heads) {
    if (head === sha) return `refs/heads/${name}`;
  }
  return undefined;
}

function evaluateMovedTag(pin: ActionPin, name: string, currentSha: string, remote: RemoteRefs): ActionPinResult {
  const matched = findMatchingTag(remote, pin.sha, { seriesPrefix: `${name}.`, exactReleaseOnly: true });
  if (matched !== undefined) {
    return { ...pin, status: "moved", detail: `floating tag refs/tags/${name} now points to ${currentSha}; pinned SHA matches ${matched}` };
  }
  return {
    ...pin,
    status: "unverified",
    detail: `floating tag refs/tags/${name} now points to ${currentSha}; pinned SHA does not match any advertised ${name}.* release tag and ref history was not checked`,
  };
}

function evaluateMovedBranch(pin: ActionPin, name: string, currentSha: string, remote: RemoteRefs): ActionPinResult {
  const matched = findMatchingTag(remote, pin.sha, { exactReleaseOnly: true });
  if (matched !== undefined) {
    return { ...pin, status: "moved", detail: `branch refs/heads/${name} now points to ${currentSha}; pinned SHA matches ${matched}` };
  }
  return {
    ...pin,
    status: "unverified",
    detail: `branch refs/heads/${name} now points to ${currentSha}; pinned SHA does not match any advertised release tag and ref history was not checked`,
  };
}

/** evaluatePin compares one pin against the refs advertised by github.com/<pin.repo>. */
export function evaluatePin(pin: ActionPin, remote: RemoteRefs): ActionPinResult {
  if (pin.ref === undefined) {
    if (pin.hasComment) {
      return { ...pin, status: "unverified", detail: "comment is not a ref" };
    }
    const matched = findAdvertisedRef(remote, pin.sha);
    if (matched) return { ...pin, status: "verified", detail: `matches ${matched} (no ref comment)` };
    return { ...pin, status: "unverified", detail: "no ref comment; SHA does not match any advertised branch or tag" };
  }
  if (!isValidRef(pin.ref)) {
    return { ...pin, status: "unverified", detail: "comment is not a ref" };
  }
  if (pin.ref.startsWith("refs/tags/")) {
    const name = pin.ref.slice("refs/tags/".length);
    const sha = tagCommit(remote, name);
    if (sha === pin.sha) return { ...pin, status: "verified", detail: `matches refs/tags/${name}` };
    if (sha !== undefined) {
      if (isFloatingTag(name)) return evaluateMovedTag(pin, name, sha, remote);
      return { ...pin, status: "mismatch", detail: `refs/tags/${name} resolves to ${sha}` };
    }
    return { ...pin, status: "missing-ref", detail: `refs/tags/${name} does not exist on github.com/${pin.repo}` };
  }
  if (pin.ref.startsWith("refs/heads/")) {
    const name = pin.ref.slice("refs/heads/".length);
    const sha = remote.heads.get(name);
    if (sha === pin.sha) return { ...pin, status: "verified", detail: `matches refs/heads/${name}` };
    if (sha !== undefined) return evaluateMovedBranch(pin, name, sha, remote);
    return { ...pin, status: "missing-ref", detail: `refs/heads/${name} does not exist on github.com/${pin.repo}` };
  }
  // GitHub gives tags precedence over branches when both share the same name.
  const tagSha = tagCommit(remote, pin.ref);
  if (tagSha !== undefined) {
    if (tagSha === pin.sha) return { ...pin, status: "verified", detail: `matches refs/tags/${pin.ref}` };
    if (isFloatingTag(pin.ref)) return evaluateMovedTag(pin, pin.ref, tagSha, remote);
    return { ...pin, status: "mismatch", detail: `refs/tags/${pin.ref} resolves to ${tagSha}` };
  }
  const headSha = remote.heads.get(pin.ref);
  if (headSha !== undefined) {
    if (headSha === pin.sha) return { ...pin, status: "verified", detail: `matches refs/heads/${pin.ref}` };
    return evaluateMovedBranch(pin, pin.ref, headSha, remote);
  }
  if (!isExplicitOrVersionRef(pin.ref)) {
    return { ...pin, status: "unverified", detail: `comment token ${pin.ref} did not match any tag or branch on github.com/${pin.repo}` };
  }
  return { ...pin, status: "missing-ref", detail: `no tag or branch named ${pin.ref} on github.com/${pin.repo}` };
}

function lsRemoteEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: "/nonexistent",
  };
  for (const key of PROXY_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/**
 * runLsRemote runs `git ls-remote` from the filesystem root with system and global git config
 * disabled and no credentials in the environment, so no repository-local config (such as
 * `http.<url>.extraheader` written by actions/checkout) can apply.
 */
export function runLsRemote(url: string, patterns: readonly string[], timeoutMs: number): Promise<string> {
  const args = ["-c", "credential.helper=", "ls-remote", ...(patterns.length === 0 ? ["--heads", "--tags"] : []), "--", url, ...patterns];
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd: path.parse(tmpdir()).root, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT_BYTES, env: lsRemoteEnv() },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      },
    );
  });
}

/** defaultLsRemote queries public github.com without credentials or interactive prompts. */
export function defaultLsRemote(repo: string, patterns: readonly string[], timeoutMs: number): Promise<string> {
  const url = `https://github.com/${repo.endsWith(".git") ? repo : `${repo}.git`}`;
  return runLsRemote(url, patterns, timeoutMs);
}

function patternsFor(pins: readonly ActionPin[]): string[] {
  if (pins.some((p) => p.ref === undefined && !p.hasComment)) return [];
  const patterns = new Set<string>();
  for (const pin of pins) {
    if (!pin.ref || !isValidRef(pin.ref)) continue;
    if (pin.ref.startsWith("refs/tags/")) {
      const name = pin.ref.slice("refs/tags/".length);
      patterns.add(pin.ref);
      patterns.add(`${pin.ref}^{}`);
      if (isFloatingTag(name)) patterns.add(`refs/tags/${name}.*`);
    } else if (pin.ref.startsWith("refs/heads/")) {
      patterns.add(pin.ref);
      patterns.add("refs/tags/*");
    } else {
      patterns.add(`refs/tags/${pin.ref}`);
      patterns.add(`refs/tags/${pin.ref}^{}`);
      patterns.add(`refs/heads/${pin.ref}`);
      if (isFloatingTag(pin.ref)) patterns.add(`refs/tags/${pin.ref}.*`);
      else if (!VERSION_REF.test(pin.ref)) patterns.add("refs/tags/*");
    }
  }
  return [...patterns];
}

/**
 * verifyActionPins extracts added GitHub Actions SHA pins from diff and resolves each against
 * public github.com via `git ls-remote`, bounded by pin count, concurrency and timeouts.
 * Any failure to reach github.com yields "unverified", never "verified".
 */
export async function verifyActionPins(diff: string, o: VerifyOptions = {}): Promise<ActionPinReport> {
  const all = extractActionPins(diff);
  if (all.length === 0) return { pins: [], omitted: 0 };

  const maxPins = o.maxPins ?? MAX_PINS;
  const perRepoTimeoutMs = o.perRepoTimeoutMs ?? PER_REPO_TIMEOUT_MS;
  const totalTimeoutMs = o.totalTimeoutMs ?? TOTAL_TIMEOUT_MS;
  const concurrency = Math.max(1, o.concurrency ?? PIN_CONCURRENCY);
  const lsRemote = o.lsRemote ?? defaultLsRemote;

  const checked = all.slice(0, maxPins);
  const omitted = all.length - checked.length;
  const results = new Array<ActionPinResult>(checked.length);

  const byRepo = new Map<string, { index: number; pin: ActionPin }[]>();
  for (let i = 0; i < checked.length; i++) {
    const pin = checked[i]!;
    if ((pin.ref === undefined && pin.hasComment) || (pin.ref !== undefined && !isValidRef(pin.ref))) {
      results[i] = { ...pin, status: "unverified", detail: "comment is not a ref" };
      continue;
    }
    const group = byRepo.get(pin.repo);
    if (group) group.push({ index: i, pin });
    else byRepo.set(pin.repo, [{ index: i, pin }]);
  }

  const deadline = Date.now() + totalTimeoutMs;
  const queue = [...byRepo.entries()];
  let next = 0;

  const worker = async (): Promise<void> => {
    while (next < queue.length) {
      const [repo, entries] = queue[next++]!;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        for (const { index, pin } of entries) {
          results[index] = { ...pin, status: "unverified", detail: `timed out before querying github.com/${repo}` };
        }
        continue;
      }
      const patterns = patternsFor(entries.map((e) => e.pin));
      try {
        const stdout = await lsRemote(repo, patterns, Math.min(perRepoTimeoutMs, remaining));
        const remote = parseLsRemote(stdout);
        for (const { index, pin } of entries) {
          results[index] = evaluatePin(pin, remote);
        }
      } catch {
        for (const { index, pin } of entries) {
          results[index] = { ...pin, status: "unverified", detail: `could not query github.com/${repo}` };
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
  return { pins: results, omitted };
}
