import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isTokenExpiredError } from "./extension.ts";
import { DIFF, followUpPrompt, reviewPrompt, SINCE, type Request } from "./prompt.ts";
import { replyPrompt, type ReplyRequest } from "./reply.ts";
import { scoutPrompt, type ScoutRequest } from "./scout.ts";
import { scanSecrets } from "./secrets.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION = path.join(HERE, "extension.ts");
/** PLUGIN is the pi package of seidroid's model fixes, loaded beside EXTENSION. */
const PLUGIN = path.join(HERE, "..", "plugin");
const PI = path.join(HERE, "..", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
const SESSION_ID = "seidroid";
const OIDC_AUDIENCE = "https://api.anthropic.com";
const OPENAI = "openai/";
const OPENAI_AUDIENCE = "https://api.openai.com/v1";
const OPENAI_TOKEN_URL = "https://auth.openai.com/oauth/token";
const VERTEX = "google-vertex/";
const GCP_PROVIDER = /^projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/;
const GCP_SERVICE_ACCOUNT = /^[a-z][a-z0-9-]*@[a-z][a-z0-9-]*\.iam\.gserviceaccount\.com$/;
const BEDROCK = "amazon-bedrock/";
const AWS_AUDIENCE = "sts.amazonaws.com";
const AWS_ROLE = /^arn:aws:iam::\d{12}:role\/[\w+=,.@\/-]+$/;
const BEDROCK_REGION = "us-east-1";
const OIDC_REFRESH_MS = 4 * 60_000;
const OIDC_REQUEST_MS = 30_000;
const OIDC_ATTEMPTS = 4;
const OIDC_RETRY_BASE_MS = 1_000;
const OIDC_RETRY_AFTER_CAP_MS = 30_000;
/** Credentials the model's process never needs; the runner keeps them to itself. */
const WITHHELD_ENV = ["ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_RUNTIME_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"];
/** The job's AWS federation, which only an amazon-bedrock run is handed, as bedrockEnv. */
const AWS_FEDERATION_ENV = ["AWS_BEDROCK_ROLE_ARN", "AWS_IDENTITY_TOKEN_FILE"];
/** Credentials the AWS SDK's default chain or pi would pick ahead of the web identity; an amazon-bedrock run must not see them. */
const AWS_AMBIENT_CREDENTIALS = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
];

export type Role = "review" | "scout" | "reply";

export interface TurnTiming {
  turn: number;
  modelMs: number;
  toolMs: number;
  toolCalls: number;
  tools: string[];
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface CommandStat {
  id: string;
  command: string;
  failed?: boolean;
  durationMs?: number;
}

export interface Stats {
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  error: string;
  /** modelMs is cumulative wall time spent waiting for assistant messages across turns. */
  modelMs: number;
  /** toolMs is cumulative wall time spent executing tool calls across turns. */
  toolMs: number;
  /** commands are the shell commands the model ran, in order, with whether each failed and how long it took. */
  commands: CommandStat[];
  /** turnTimings records per-turn model latency, tool wall time, tool calls, and token usage. */
  turnTimings: TurnTiming[];
}

export const emptyStats = (): Stats => ({ turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, error: "", modelMs: 0, toolMs: 0, commands: [], turnTimings: [] });

const MAX_COMMANDS = 200;
const MAX_COMMAND_CHARS = 1000;
const MAX_TURN_TIMINGS = 200;

interface TurnTracker {
  turnStart?: number;
  msgStart?: number;
  activeTools: number;
  toolSpanStart?: number;
  currentTurn?: TurnTiming;
}

const trackers = new WeakMap<Stats, TurnTracker>();

function trackerFor(stats: Stats): TurnTracker {
  let t = trackers.get(stats);
  if (!t) {
    t = { activeTools: 0 };
    trackers.set(stats, t);
  }
  return t;
}

/** tally folds one JSONL event from pi into stats, counting each finished assistant message once and noting each shell command and per-turn timing. */
export function tally(stats: Stats, record: string, now = Date.now()): void {
  let event: {
    type?: string;
    toolCallId?: string;
    toolName?: string;
    args?: { command?: unknown };
    isError?: boolean;
    durationMs?: number;
    errorMessage?: string;
    success?: boolean;
    finalError?: string;
    message?: { role?: string; usage?: Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>> & { cost?: { total?: number } }; stopReason?: string; errorMessage?: string };
  };
  try {
    event = JSON.parse(record);
  } catch {
    return;
  }
  const tr = trackerFor(stats);
  if (event.type === "turn_start") {
    tr.turnStart = now;
    tr.msgStart = undefined;
    tr.activeTools = 0;
    tr.toolSpanStart = undefined;
    tr.currentTurn = undefined;
  }
  if (event.type === "message_start" && event.message?.role === "assistant") {
    tr.msgStart = now;
    if (tr.turnStart === undefined) tr.turnStart = now;
  }
  if (event.type === "tool_execution_start") {
    if (event.toolName === "bash" && stats.commands.length < MAX_COMMANDS) {
      stats.commands.push({ id: String(event.toolCallId), command: String(event.args?.command ?? "").slice(0, MAX_COMMAND_CHARS) });
    }
    if (tr.currentTurn) {
      tr.currentTurn.toolCalls++;
      if (event.toolName && tr.currentTurn.tools.length < 50) tr.currentTurn.tools.push(event.toolName);
    }
    if (tr.activeTools === 0) tr.toolSpanStart = now;
    tr.activeTools++;
  }
  if (event.type === "tool_execution_end") {
    if (event.toolName === "bash") {
      const i = stats.commands.findIndex((c) => c.id === String(event.toolCallId));
      // pi reports no duration for a call it refused before running it.
      if (i >= 0 && event.durationMs === undefined) stats.commands.splice(i, 1);
      else if (i >= 0) {
        stats.commands[i]!.failed = event.isError === true;
        stats.commands[i]!.durationMs = event.durationMs;
      }
    }
    if (tr.activeTools > 0) {
      tr.activeTools--;
      if (tr.activeTools === 0 && tr.toolSpanStart !== undefined) {
        const span = Math.max(0, now - tr.toolSpanStart);
        if (tr.currentTurn) tr.currentTurn.toolMs += span;
        stats.toolMs += span;
        tr.toolSpanStart = undefined;
      }
    }
  }
  // pi retries a failed request itself; its error stands only if the retries fail or are cancelled.
  if (event.type === "auto_retry_start" && event.errorMessage === stats.error) stats.error = "";
  if (event.type === "auto_retry_end" && event.success === false) stats.error ||= event.finalError ?? "";
  const m = event.message;
  if (event.type !== "message_end" || m?.role !== "assistant") return;
  stats.turns++;
  const input = m.usage?.input ?? 0;
  const output = m.usage?.output ?? 0;
  const cacheRead = m.usage?.cacheRead ?? 0;
  const cacheWrite = m.usage?.cacheWrite ?? 0;
  stats.input += input;
  stats.output += output;
  stats.cacheRead += cacheRead;
  stats.cacheWrite += cacheWrite;
  stats.cost += m.usage?.cost?.total ?? 0;
  const start = tr.turnStart ?? tr.msgStart;
  const modelMs = start !== undefined ? Math.max(0, now - start) : 0;
  stats.modelMs += modelMs;
  const turnTiming: TurnTiming = { turn: stats.turns, modelMs, toolMs: 0, toolCalls: 0, tools: [], input, output, cacheRead, cacheWrite };
  tr.currentTurn = turnTiming;
  if (stats.turnTimings.length < MAX_TURN_TIMINGS) stats.turnTimings.push(turnTiming);
  tr.msgStart = undefined;
  tr.turnStart = undefined;
  // "Unknown error" is how pi announces the retry of an error that has no message.
  if (m.stopReason === "error" || m.stopReason === "aborted") stats.error = m.errorMessage || (m.stopReason === "error" ? "Unknown error" : m.stopReason);
  else if (isTokenExpiredError(stats.error)) stats.error = "";
}

/** RECORD is the directory under a run's outDir holding what the job uploads: the request, the submission and, when kept, the transcript. */
const RECORD = "record";
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
/** Records whose content a later record holds whole: streaming deltas, partial tool output, and the turn and run summaries. */
const REPEATS = ["message_start", "message_update", "tool_execution_update", "turn_end", "agent_end"];

export const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** keep is text as the record holds it: as is, or a note naming the credential it carried, with the fields of note. */
const keep = (text: string, literals: readonly string[], note: object = {}): string => {
  const found = scanSecrets(text, literals);
  return found ? JSON.stringify({ ...note, withheld: found }) : text;
};

/** transcriptLine is how one pi record is kept in the transcript; undefined for a record that repeats what another holds. */
export function transcriptLine(record: string, literals: readonly string[]): string | undefined {
  if (record.trim() === "") return undefined;
  let type: unknown;
  try {
    type = JSON.parse(record)?.type;
  } catch {}
  if (typeof type === "string" && REPEATS.includes(type)) return undefined;
  return keep(record, literals, typeof type === "string" ? { type } : {});
}

/** transcriber appends each pi record to file as transcriptLine keeps it, up to MAX_TRANSCRIPT_BYTES; with no file it keeps nothing. */
export function transcriber(file: string | undefined, literals: readonly string[]): { write(record: string): void; close(): void } {
  if (file === undefined) return { write() {}, close() {} };
  const fd = openSync(file, "w");
  let written = 0;
  return {
    write(record) {
      const line = transcriptLine(record, literals);
      if (line === undefined || written > MAX_TRANSCRIPT_BYTES) return;
      written += Buffer.byteLength(line) + 1;
      writeSync(fd, written > MAX_TRANSCRIPT_BYTES ? `${JSON.stringify({ type: "truncated" })}\n` : `${line}\n`);
    },
    close: () => closeSync(fd),
  };
}

export const submitTool = (role: Role): string => ({ review: "submit_review", scout: "submit_findings", reply: "submit_reply" })[role];

/** piArgs is pi's command line: headless, read-only tools (and a sandboxed shell when asked) plus the submit tool, and nothing loaded from the checkout. */
export function piArgs(role: Role, model: string, thinking: string, sessionDir?: string, shell = false): string[] {
  return [
    "--mode", "json",
    "--no-context-files", "--no-approve", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-themes",
    "--extension", EXTENSION,
    "--extension", PLUGIN,
    "--tools", `read,grep,find,ls,${shell ? "bash," : ""}${submitTool(role)}`,
    "--model", model,
    "--thinking", thinking,
    ...(sessionDir ? ["--session-dir", sessionDir, "--session-id", SESSION_ID] : ["--no-session"]),
  ];
}

/** hasSession reports whether sessionDir already holds a conversation to continue. */
export const hasSession = (sessionDir: string): boolean =>
  existsSync(sessionDir) && readdirSync(sessionDir, { recursive: true }).some((f) => String(f).endsWith(".jsonl"));

/** retryAfterMs is how long a 429 response asks the caller to wait, capped; 0 when it does not say. */
export function retryAfterMs(res: Response | undefined, now = Date.now()): number {
  const header = res?.status === 429 ? res.headers.get("retry-after")?.trim() : undefined;
  if (!header) return 0;
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), OIDC_RETRY_AFTER_CAP_MS) : 0;
}

/** githubIdToken asks GitHub's OIDC endpoint for a token addressed to audience, retrying transient 5xx, 429, and network failures. */
export async function githubIdToken(audience: string, opts?: { attempts?: number; baseDelayMs?: number }): Promise<string> {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) throw new Error("the job needs id-token: write");
  const attempts = Math.max(1, opts?.attempts ?? OIDC_ATTEMPTS);
  const baseDelayMs = opts?.baseDelayMs ?? OIDC_RETRY_BASE_MS;
  const target = `${url}&audience=${encodeURIComponent(audience)}`;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let res: Response | undefined;
    try {
      res = await fetch(target, { headers: { Authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(OIDC_REQUEST_MS) });
      if (res.ok) {
        const data = (await res.json()) as { value?: unknown };
        if (typeof data?.value === "string" && data.value !== "") return data.value;
        lastError = new Error("the GitHub OIDC token response had no value");
      } else {
        await res.body?.cancel().catch(() => {});
        lastError = new Error(`the GitHub OIDC token request failed with ${res.status}`);
      }
    } catch (e) {
      lastError = e;
    }
    if (res && !res.ok && res.status !== 429 && res.status < 500) throw lastError;
    if (attempt < attempts) await new Promise((r) => setTimeout(r, Math.max(baseDelayMs * 2 ** (attempt - 1), retryAfterMs(res))));
  }
  throw lastError;
}

const canRequestIdToken = (): boolean => Boolean(process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN);

/** VertexFederation is how a google-vertex model's run reaches Vertex AI through GCP workload identity federation. */
export interface VertexFederation {
  provider: string;
  serviceAccount: string;
  /** tokenFile is where the job's GitHub OIDC token is kept fresh for Google's token exchange to read. */
  tokenFile: string;
  /** credentials is the external_account credential file pi is pointed at. */
  credentials: string;
}

/** vertexFederation is the job's GCP federation, or undefined when any part of it is not configured. */
export function vertexFederation(): VertexFederation | undefined {
  const f = {
    provider: process.env.GCP_WORKLOAD_IDENTITY_PROVIDER ?? "",
    serviceAccount: process.env.GCP_SERVICE_ACCOUNT ?? "",
    tokenFile: process.env.GCP_IDENTITY_TOKEN_FILE ?? "",
    credentials: process.env.GOOGLE_APPLICATION_CREDENTIALS ?? "",
  };
  const configured = Object.values(f).every(Boolean) && process.env.GOOGLE_CLOUD_PROJECT && process.env.GOOGLE_CLOUD_LOCATION && canRequestIdToken();
  return configured ? f : undefined;
}

const NO_VERTEX_FEDERATION = "GCP workload identity federation for Vertex AI is not configured";

/** BedrockFederation is how an amazon-bedrock model's run reaches Bedrock by assuming an IAM role with the job's GitHub OIDC token. */
export interface BedrockFederation {
  role: string;
  /** tokenFile is where the job's GitHub OIDC token is kept fresh for the AWS SDK's web identity provider to read. */
  tokenFile: string;
}

/** bedrockFederation is the job's AWS federation, or undefined when any part of it is not configured. */
export function bedrockFederation(): BedrockFederation | undefined {
  const f = { role: process.env.AWS_BEDROCK_ROLE_ARN ?? "", tokenFile: process.env.AWS_IDENTITY_TOKEN_FILE ?? "" };
  return f.role && f.tokenFile && canRequestIdToken() ? f : undefined;
}

const NO_BEDROCK_FEDERATION = "AWS web identity federation for Bedrock is not configured";

/** bedrockEnv points the AWS SDK's default credential chain at f, past any ~/.aws profile or instance role; only an amazon-bedrock run gets it. */
export function bedrockEnv(f: BedrockFederation): NodeJS.ProcessEnv {
  if (!AWS_ROLE.test(f.role)) throw new Error("AWS_BEDROCK_ROLE_ARN is not an IAM role's ARN");
  const run = /^\d+$/.test(process.env.GITHUB_RUN_ID ?? "") ? `-${process.env.GITHUB_RUN_ID}` : "";
  return {
    AWS_ROLE_ARN: f.role,
    AWS_WEB_IDENTITY_TOKEN_FILE: f.tokenFile,
    AWS_ROLE_SESSION_NAME: `seidroid${run}`,
    AWS_REGION: BEDROCK_REGION,
    AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    AWS_CONFIG_FILE: "/dev/null",
    AWS_EC2_METADATA_DISABLED: "true",
  };
}

/** unavailable is why model cannot run in this job, or undefined when it can. */
export function unavailable(model: string): string | undefined {
  if (model.startsWith(VERTEX) && !vertexFederation()) return NO_VERTEX_FEDERATION;
  if (model.startsWith(BEDROCK) && !bedrockFederation()) return NO_BEDROCK_FEDERATION;
  return undefined;
}

/** writeVertexCredentials writes f's external_account credential file, whose subject token Google reads from f.tokenFile. */
export function writeVertexCredentials(f: VertexFederation): void {
  if (!GCP_PROVIDER.test(f.provider)) throw new Error("GCP_WORKLOAD_IDENTITY_PROVIDER is not a workload identity pool provider's resource name");
  if (!GCP_SERVICE_ACCOUNT.test(f.serviceAccount)) throw new Error("GCP_SERVICE_ACCOUNT is not a service account's email");
  const credentials = {
    type: "external_account",
    audience: `//iam.googleapis.com/${f.provider}`,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${f.serviceAccount}:generateAccessToken`,
    credential_source: { file: f.tokenFile, format: { type: "text" } },
  };
  writeFileSync(f.credentials, JSON.stringify(credentials), { mode: 0o600 });
}

/** identityTokens are the federation token files model's run keeps fresh, each with the audience it is asked for. */
export function identityTokens(model: string): { file: string; audience: string }[] {
  const tokens: { file: string; audience: string }[] = [];
  const anthropic = process.env.ANTHROPIC_IDENTITY_TOKEN_FILE;
  if (anthropic && canRequestIdToken() && process.env.ANTHROPIC_FEDERATION_RULE_ID) tokens.push({ file: anthropic, audience: OIDC_AUDIENCE });
  const vertex = model.startsWith(VERTEX) ? vertexFederation() : undefined;
  if (vertex) tokens.push({ file: vertex.tokenFile, audience: `https://iam.googleapis.com/${vertex.provider}` });
  const bedrock = model.startsWith(BEDROCK) ? bedrockFederation() : undefined;
  if (bedrock) tokens.push({ file: bedrock.tokenFile, audience: AWS_AUDIENCE });
  return tokens;
}

/** keepIdentityTokensFresh rewrites each of model's federation token files from GitHub's OIDC endpoint and runs any extra refreshers until stopped. */
async function keepIdentityTokensFresh(model: string, extra: (() => Promise<unknown>)[] = [], intervalMs = OIDC_REFRESH_MS): Promise<() => void> {
  const tokens = identityTokens(model);
  if (tokens.length === 0 && extra.length === 0) return () => {};
  const write = () => Promise.all(tokens.map(async (t) => writeFileSync(t.file, await githubIdToken(t.audience), { mode: 0o600 })));
  await write();
  const tick = async () => {
    const results = await Promise.allSettled([write(), ...extra.map((fn) => fn())]);
    for (const r of results) if (r.status === "rejected") console.error(String(r.reason));
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** writePrivate writes text to file at mode 0600 by way of a sibling temp file, so a concurrent reader never sees a partial token. */
function writePrivate(file: string, text: string): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

const openAIFederated = (): boolean => Boolean(process.env.OPENAI_IDENTITY_PROVIDER_ID && process.env.OPENAI_SERVICE_ACCOUNT_ID && canRequestIdToken());

/** openAIAccessToken exchanges the job's GitHub OIDC token for a short-lived OpenAI access token, or returns undefined when OpenAI federation is not configured. */
export async function openAIAccessToken(tokenUrl = OPENAI_TOKEN_URL): Promise<string | undefined> {
  if (!openAIFederated()) return undefined;
  const res = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      subject_token: await githubIdToken(OPENAI_AUDIENCE),
      identity_provider_id: process.env.OPENAI_IDENTITY_PROVIDER_ID,
      service_account_id: process.env.OPENAI_SERVICE_ACCOUNT_ID,
    }),
    signal: AbortSignal.timeout(OIDC_REQUEST_MS),
  });
  if (!res.ok) throw new Error(`the OpenAI token exchange failed with ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

interface OpenAIToken {
  token: string;
  file: string;
  socket: string;
  refresh(): Promise<string>;
  close(): void;
}

/** startOpenAIToken exchanges an initial OpenAI access token into a 0600 file and opens a local socket pi can POST to for an on-demand refresh after a 401 token_expired. */
async function startOpenAIToken(held: string[], tokenUrl = OPENAI_TOKEN_URL): Promise<OpenAIToken | undefined> {
  if (!openAIFederated()) return undefined;
  const dir = mkdtempSync(path.join(tmpdir(), "seidroid-openai-"));
  const file = path.join(dir, "token");
  const socket = path.join(dir, "refresh.sock");
  let closed = false;
  let inflight: Promise<string> | undefined;
  const refresh = async (): Promise<string> => {
    if (inflight) return inflight;
    inflight = (async () => {
      const next = await openAIAccessToken(tokenUrl);
      if (typeof next !== "string" || !next.trim()) throw new Error("OpenAI token exchange returned an empty access_token");
      held.push(next);
      if (!closed) writePrivate(file, next);
      return next;
    })().finally(() => {
      inflight = undefined;
    });
    return inflight;
  };
  let server: ReturnType<typeof createServer> | undefined;
  const cleanup = () => {
    closed = true;
    server?.close();
    server?.closeAllConnections?.();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const token = await refresh();
    server = createServer((req, res) => {
      req.resume();
      if (req.method !== "POST") return res.writeHead(405).end();
      refresh().then(
        () => res.writeHead(204).end(),
        (e) => {
          console.error(String(e));
          res.writeHead(502).end();
        },
      );
    });
    server.unref();
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(socket, () => {
        server!.off("error", reject);
        resolve();
      });
    });
    return { token, file, socket, refresh, close: cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

function promptFor(role: Role, request: unknown, sessionDir?: string): string {
  if (role === "scout") return scoutPrompt(request as ScoutRequest);
  if (role === "reply") return replyPrompt(request as ReplyRequest);
  return sessionDir && hasSession(sessionDir) ? followUpPrompt(request as Request) : reviewPrompt(request as Request);
}

/** writeAtomic writes data to filePath via a temp file in the same directory so readers never see partial content. */
export function writeAtomic(filePath: string, data: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, filePath);
}

/** modelEnv is the environment of a model's process: the runner's, less what it keeps to itself, plus the diff a scout's reading is counted on and an amazon-bedrock model's AWS federation. */
export function modelEnv(o: { role: Role; model: string; thinking: string; submission: string; home?: string; goModCache?: string; diff?: string; scoutFile?: string; scoutDeadlineMs?: number; shellReadyFile?: string; shellReadyDeadlineMs?: number }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, SEIDROID_OUT: o.submission, SEIDROID_SUBMIT: o.role, SEIDROID_THINKING: o.thinking, ...(o.diff ? { SEIDROID_DIFF: o.diff } : {}), ...(o.home ? { SEIDROID_HOME: o.home, TMPDIR: o.home } : {}) };
  for (const k of [...WITHHELD_ENV, ...AWS_FEDERATION_ENV, "SEIDROID_OPENAI_TOKEN_FILE", "SEIDROID_OPENAI_REFRESH_SOCKET", "SEIDROID_GO_MODCACHE", "SEIDROID_SCOUT_FILE", "SEIDROID_SCOUT_DEADLINE_MS", "SEIDROID_SHELL_READY_FILE", "SEIDROID_SHELL_READY_DEADLINE_MS"]) delete env[k];
  if (o.goModCache) env.SEIDROID_GO_MODCACHE = o.goModCache;
  if (o.scoutFile) env.SEIDROID_SCOUT_FILE = o.scoutFile;
  if (o.scoutDeadlineMs !== undefined) env.SEIDROID_SCOUT_DEADLINE_MS = String(o.scoutDeadlineMs);
  if (o.shellReadyFile) env.SEIDROID_SHELL_READY_FILE = o.shellReadyFile;
  if (o.shellReadyDeadlineMs !== undefined) env.SEIDROID_SHELL_READY_DEADLINE_MS = String(o.shellReadyDeadlineMs);
  if (!o.model.startsWith(BEDROCK)) return env;
  const bedrock = bedrockFederation();
  if (!bedrock) throw new Error(NO_BEDROCK_FEDERATION);
  for (const k of AWS_AMBIENT_CREDENTIALS) delete env[k];
  return { ...env, ...bedrockEnv(bedrock) };
}

/** run drives one pi conversation, through cli in place of pi when set, and writes submission.json (if the model submitted), run.json and the record to outDir; the record holds the transcript only when transcript is set. */
export async function run(o: { role: Role; request: unknown; outDir: string; model: string; thinking: string; timeoutMs: number; killGraceMs?: number; readyBudget?: { ready: Promise<unknown>; timeoutMs: number }; sessionDir?: string; home?: string; goModCache?: string; scoutFile?: string; scoutDeadlineMs?: number; shellReadyFile?: string; shellReadyDeadlineMs?: number; transcript?: boolean; cli?: string; openAITokenUrl?: string; refreshMs?: number }): Promise<void> {
  mkdirSync(o.outDir, { recursive: true });
  const submission = path.join(o.outDir, "submission.json");
  rmSync(submission, { force: true });
  const recordDir = path.join(o.outDir, RECORD);
  rmSync(recordDir, { recursive: true, force: true });
  mkdirSync(recordDir);
  const prompt = promptFor(o.role, o.request, o.sessionDir);
  let env: NodeJS.ProcessEnv = {};
  const held = [...WITHHELD_ENV, "OPENAI_API_KEY"].map((k) => process.env[k] ?? "");
  writeFileSync(path.join(recordDir, "request.json"), keep(JSON.stringify(o.request), held));

  const started = Date.now();
  const stats = emptyStats();
  const record = (exitCode: number | null, submitted: boolean) => {
    const meta = { role: o.role, model: o.model, thinking: o.thinking, submitted, exitCode, durationMs: Date.now() - started, promptSha256: sha256(prompt) };
    const { error, commands, ...counts } = stats;
    const summary = {
      ...meta,
      ...counts,
      error: error && scanSecrets(error, held) ? "its error carried a credential, so it was withheld" : error,
      commands: commands.map((c) => ({ ...(c.failed ? { failed: true } : {}), ...(c.durationMs !== undefined ? { durationMs: c.durationMs } : {}) })),
    };
    const note = scanSecrets(JSON.stringify(summary), held) ? {} : summary;
    writeFileSync(path.join(o.outDir, "run.json"), keep(JSON.stringify({ ...meta, ...stats }), held, note));
  };

  let stopRefresh: () => void;
  let openAI: OpenAIToken | undefined;
  try {
    const scout = o.role === "scout" ? o.request as ScoutRequest : undefined;
    const diff = scout ? (scout.since && !scout.deep ? SINCE : DIFF) : undefined;
    env = modelEnv({ role: o.role, model: o.model, thinking: o.thinking, submission, home: o.home, goModCache: o.goModCache, diff, scoutFile: o.scoutFile, scoutDeadlineMs: o.scoutDeadlineMs, shellReadyFile: o.shellReadyFile, shellReadyDeadlineMs: o.shellReadyDeadlineMs });
    if (o.model.startsWith(OPENAI)) {
      openAI = await startOpenAIToken(held, o.openAITokenUrl);
      if (openAI) {
        env.OPENAI_API_KEY = openAI.token;
        env.SEIDROID_OPENAI_TOKEN_FILE = openAI.file;
        env.SEIDROID_OPENAI_REFRESH_SOCKET = openAI.socket;
      }
    }
    if (o.model.startsWith(VERTEX)) {
      const vertex = vertexFederation();
      if (!vertex) throw new Error(NO_VERTEX_FEDERATION);
      writeVertexCredentials(vertex);
    }
    stopRefresh = await keepIdentityTokensFresh(o.model, openAI ? [openAI.refresh] : [], o.refreshMs);
  } catch (e) {
    openAI?.close();
    stats.error = `no model credential: ${e instanceof Error ? e.message : String(e)}`;
    return record(null, false);
  }
  const transcript = transcriber(o.transcript ? path.join(recordDir, "transcript.jsonl") : undefined, held);
  const child = spawn(process.execPath, [o.cli ?? PI, ...piArgs(o.role, o.model, o.thinking, o.sessionDir, o.home !== undefined)], { env, stdio: ["pipe", "pipe", "inherit"] });
  const runStarted = Date.now();
  let deadline = runStarted + o.timeoutMs;
  let readySettled = !o.readyBudget;
  let done = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const arm = () =>
    setTimeout(() => {
      if (!readySettled) return;
      stats.error = `timed out after ${(deadline - runStarted) / 1000}s`;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (!done) child.kill("SIGKILL");
      }, o.killGraceMs ?? 5_000);
      killTimer.unref();
    }, Math.max(0, deadline - Date.now()));
  let timer = arm();
  if (o.readyBudget) {
    const budget = o.readyBudget.timeoutMs;
    const onReady = () => {
      readySettled = true;
      if (done) return;
      const next = Date.now() + budget;
      if (next > deadline) deadline = next;
      clearTimeout(timer);
      timer = arm();
    };
    o.readyBudget.ready.then(onReady, onReady);
  }
  let pending = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const records = (pending + chunk).split("\n");
    pending = records.pop() ?? "";
    for (const r of records) {
      tally(stats, r);
      transcript.write(r);
    }
  });
  child.stdin.on("error", () => {});
  child.stdin.end(prompt);
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  done = true;
  clearTimeout(timer);
  if (killTimer) clearTimeout(killTimer);
  stopRefresh();
  openAI?.close();
  tally(stats, pending);
  transcript.write(pending);
  transcript.close();

  const submitted = existsSync(submission);
  if (submitted) writeFileSync(path.join(recordDir, "submission.json"), keep(readFileSync(submission, "utf8"), held));
  if (!submitted && stats.error === "") stats.error = code === 0 ? `the model ended without calling ${submitTool(o.role)}` : `pi exited with ${code}`;
  record(code, submitted);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      request: { type: "string" },
      out: { type: "string" },
      model: { type: "string" },
      thinking: { type: "string", default: "high" },
      session: { type: "string" },
      timeout: { type: "string", default: "1500" },
    },
  });
  const role = positionals[0];
  const timeout = Number(values.timeout);
  if ((role !== "review" && role !== "scout") || !values.request || !values.out || !values.model || !(timeout > 0)) {
    throw new Error("usage: run.ts review|scout --request <file> --out <dir> --model <id> [--thinking <level>] [--session <dir>] [--timeout <seconds>]");
  }
  await run({
    role,
    request: JSON.parse(readFileSync(values.request, "utf8")),
    outDir: values.out,
    model: values.model,
    thinking: values.thinking,
    timeoutMs: timeout * 1000,
    sessionDir: values.session,
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
