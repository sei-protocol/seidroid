import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { createBashToolDefinition, type AgentBeforeSettleEvent, type AgentBeforeSettleEventResult, type ExtensionAPI, type ReadToolDetails } from "@earendil-works/pi-coding-agent";
import { goEnv } from "./go.ts";
import { TREE } from "./prompt.ts";
import { ReplySubmission } from "./reply.ts";
import { commandTimeout, sandboxed, type Jail } from "./sandbox.ts";
import { ScoutFindings } from "./scout.ts";
import { changes, opaque } from "./text.ts";
import { ReviewSubmission } from "./verdict.ts";

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

const SUBMIT = {
  review: {
    name: "submit_review",
    description: "Submit the whole review. Call it once, as your last action; nothing else you write is published.",
    parameters: ReviewSubmission,
  },
  scout: {
    name: "submit_findings",
    description: "Submit your reading. Call it once, as your last action.",
    parameters: ScoutFindings,
  },
  reply: {
    name: "submit_reply",
    description: "Submit your reply. Call it once, as your last action; nothing else you write is posted.",
    parameters: ReplySubmission,
  },
} as const;

/** within resolves p against root and returns its real path, or undefined when that lies outside root or does not exist. */
export function within(root: string, p: string): string | undefined {
  if (p.startsWith("~") || p.startsWith("@")) return undefined;
  try {
    const base = realpathSync(root);
    const real = realpathSync(path.resolve(base, p));
    return real === base || real.startsWith(base + path.sep) ? real : undefined;
  } catch {
    return undefined;
  }
}

/**
 * shown is the range [from, to) of the 0-based lines of a file of total lines that one read call
 * showed. A line too long for the read tool is not shown: pi returns only a notice of its size.
 */
export function shown(input: { offset?: unknown; limit?: unknown }, details: ReadToolDetails | undefined, total: number): [number, number] {
  const from = typeof input.offset === "number" ? Math.max(0, Math.floor(input.offset) - 1) : 0;
  const t = details?.truncation;
  const n = t?.firstLineExceedsLimit ? 0 : t?.truncated ? t.outputLines : typeof input.limit === "number" ? Math.floor(input.limit) : total;
  return [from, Math.min(from + Math.max(0, n), total)];
}

const REFRESH_REQUEST_MS = 35_000;

/** isTokenExpiredError is whether an OpenAI provider error message reports an HTTP 401 token_expired failure. */
export const isTokenExpiredError = (errorMessage: string | undefined): boolean =>
  typeof errorMessage === "string" && /\b401\b/.test(errorMessage) && /\btoken_expired\b/i.test(errorMessage);

function requestTokenRefresh(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = httpRequest({ socketPath, method: "POST", path: "/", timeout: REFRESH_REQUEST_MS }, (res) => {
      res.resume();
      finish(res.statusCode === 204);
    });
    req.on("timeout", () => req.destroy(new Error("refresh timed out")));
    req.on("error", () => finish(false));
    req.on("close", () => finish(false));
    req.end();
  });
}

async function waitForFile(filePath: string, signal?: AbortSignal, deadlineMs?: number): Promise<"ready" | "aborted" | "timeout"> {
  while (!existsSync(filePath)) {
    if (signal?.aborted) return "aborted";
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) return "timeout";
    const wait = deadlineMs !== undefined ? Math.min(150, Math.max(1, deadlineMs - Date.now())) : 150;
    await new Promise((r) => setTimeout(r, wait));
  }
  return "ready";
}

function readBackgroundText(filePath: string): string {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { text?: unknown };
    return typeof parsed.text === "string" ? parsed.text.trim() : "";
  } catch {
    return "";
  }
}

interface BackgroundChannel {
  label: string;
  stop: () => void;
  gate: (signal?: AbortSignal) => Promise<{ status: "done" | "aborted" | "pending" | "text"; text?: string }>;
}

function createBackgroundChannel(
  pi: ExtensionAPI,
  o: { file?: string; deadlineMs?: number; customType: string; label: string },
): BackgroundChannel | undefined {
  if (!o.file) return undefined;
  const file = o.file;
  let delivered = false;
  let injected = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const tryDeliver = () => {
    if (delivered || !existsSync(file)) return;
    delivered = true;
    stop();
    const text = readBackgroundText(file);
    if (text === "") {
      injected = true;
      return;
    }
    pi.sendMessage(
      { customType: o.customType, content: text, display: true },
      { deliverAs: "steer", triggerTurn: true },
    );
  };
  timer = setInterval(tryDeliver, 300);
  timer.unref();
  pi.on("message_end", (event) => {
    const m = event.message as { role?: string; customType?: string };
    if (m.role === "custom" && m.customType === o.customType) injected = true;
  });
  return {
    label: o.label,
    stop,
    async gate(signal?: AbortSignal) {
      if (injected) return { status: "done" };
      if (delivered) return { status: "pending" };
      delivered = true;
      stop();
      const waitResult = await waitForFile(file, signal, o.deadlineMs);
      if (waitResult === "aborted") return { status: "aborted" };
      injected = true;
      if (waitResult === "ready") {
        const text = readBackgroundText(file);
        if (text !== "") return { status: "text", text };
      }
      return { status: "done" };
    },
  };
}

function readShellGoReady(filePath: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { goReady?: unknown };
    return parsed.goReady === true;
  } catch {
    return false;
  }
}

/**
 * The seidroid extension gives the model one way to answer, the submit tool named by
 * SEIDROID_SUBMIT, which writes its validated arguments to SEIDROID_OUT and ends the run.
 * Every other tool is refused unless it only reads inside the working directory, or is bash
 * when SEIDROID_HOME names a home for it: then each command runs in a sandbox (see sandbox.ts),
 * for at most COMMAND_SECONDS. A scout's submission carries read, the changed lines of the diff
 * named by SEIDROID_DIFF that the read tool showed it, counted here rather than taken from the model.
 */
export default function seidroid(pi: ExtensionAPI): void {
  const out = process.env.SEIDROID_OUT;
  const kind = process.env.SEIDROID_SUBMIT;
  if (!out || !kind || !Object.hasOwn(SUBMIT, kind)) throw new Error("SEIDROID_OUT and SEIDROID_SUBMIT=review|scout|reply are required");
  const tool = SUBMIT[kind as keyof typeof SUBMIT];
  const root = process.cwd();
  const home = process.env.SEIDROID_HOME;
  const counted = kind === "scout" && process.env.SEIDROID_DIFF ? within(root, process.env.SEIDROID_DIFF) : undefined;
  const text = counted ? readFileSync(counted, "utf8") : "";
  const lines = text.split("\n");
  // A binary file's change is counted in the diff's changed lines but can never be read, so a
  // diff that has one is never read in full by a scout.
  const changed = changes(text).map((c, i) => c && !opaque(lines[i]));
  const seen = new Set<number>();
  if (counted) {
    pi.on("tool_result", (event) => {
      if (event.toolName !== "read" || event.isError || within(root, String(event.input.path ?? "")) !== counted) return undefined;
      const [from, to] = shown(event.input, event.details as ReadToolDetails | undefined, changed.length);
      for (let i = from; i < to; i++) if (changed[i]) seen.add(i);
      return undefined;
    });
  }

  const shellReadyFile = process.env.SEIDROID_SHELL_READY_FILE;
  let shellGoReady = !shellReadyFile;
  const parseDeadline = (name: string): number | undefined => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) ? n : undefined;
  };
  const channels = (
    kind === "review"
      ? [
          createBackgroundChannel(pi, {
            file: process.env.SEIDROID_SCOUT_FILE,
            deadlineMs: parseDeadline("SEIDROID_SCOUT_DEADLINE_MS"),
            customType: "seidroid_scout",
            label: "independent cross-checks",
          }),
          createBackgroundChannel(pi, {
            file: process.env.SEIDROID_CHECK_FILE,
            deadlineMs: parseDeadline("SEIDROID_CHECK_DEADLINE_MS"),
            customType: "seidroid_check",
            label: "background build/vet checks",
          }),
        ]
      : []
  ).filter((c): c is BackgroundChannel => c !== undefined);

  pi.on("tool_call", async (event) => {
    if (event.toolName === "bash" && home) {
      if (shellReadyFile) {
        if (!existsSync(shellReadyFile)) await waitForFile(shellReadyFile);
        shellGoReady = readShellGoReady(shellReadyFile);
      }
      const input = event.input as { timeout?: number };
      input.timeout = commandTimeout(input.timeout);
      return undefined;
    }
    if (event.toolName === tool.name) return undefined;
    if (!READ_TOOLS.has(event.toolName)) return { block: true, reason: `${event.toolName} is not available here` };
    const input = event.input as { path?: string };
    const real = within(root, input.path ?? ".");
    if (real === undefined) return { block: true, reason: "only existing files inside the working directory can be read" };
    input.path = real;
    return undefined;
  });

  if (home) {
    const goModCache = process.env.SEIDROID_GO_MODCACHE;
    const baseJail: Jail = {
      work: path.join(root, TREE),
      readOnly: root,
      home,
      path: process.env.PATH ?? "/usr/bin:/bin",
    };
    const goJail: Jail = goModCache ? { ...baseJail, roBinds: [goModCache], env: goEnv(home, goModCache, "offline") } : baseJail;
    pi.registerTool(
      createBashToolDefinition(root, {
        exposeSessionEnvironment: false,
        spawnHook: ({ command, cwd }) => {
          const goUnavailable = Boolean(goModCache) && !shellGoReady;
          const cmd = goUnavailable && /\bgo\b/.test(command) ? `printf 'seidroid: Go module cache setup did not succeed; offline go builds are unavailable\\n' >&2\n${command}` : command;
          return { command: sandboxed(cmd, goUnavailable ? baseJail : goJail, cwd), cwd, env: { PATH: baseJail.path } };
        },
      }),
    );
  }

  const openAITokenFile = process.env.SEIDROID_OPENAI_TOKEN_FILE;
  const openAIRefreshSocket = process.env.SEIDROID_OPENAI_REFRESH_SOCKET;
  if (openAITokenFile) {
    pi.on("before_provider_headers", (event, ctx) => {
      if (ctx.model?.provider !== "openai") return;
      try {
        const token = readFileSync(openAITokenFile, "utf8").trim();
        if (!token) return;
        for (const k of Object.keys(event.headers)) if (k.toLowerCase() === "authorization") delete event.headers[k];
        event.headers.Authorization = `Bearer ${token}`;
      } catch {}
    });
  }
  if (openAITokenFile && openAIRefreshSocket) {
    let retriedExpired = false;
    pi.on("message_end", (event) => {
      const m = event.message as { role?: string; stopReason?: string };
      if (m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted") retriedExpired = false;
    });
    pi.on("agent_before_settle", async (event: AgentBeforeSettleEvent): Promise<AgentBeforeSettleEventResult | undefined> => {
      if (event.outcome !== "error" || retriedExpired) return undefined;
      const last = event.context.contextEntries.at(-1);
      const msg = last?.messages.at(-1) as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
      if (!last || msg?.role !== "assistant" || msg.stopReason !== "error" || !isTokenExpiredError(msg.errorMessage)) return undefined;
      retriedExpired = true;
      if (!(await requestTokenRefresh(openAIRefreshSocket))) return undefined;
      return {
        entries: [...event.entries, { type: "context_edit", targetId: last.sourceEntry.id, replacement: null }],
        continue: true,
      };
    });
  }

  pi.registerTool({
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    async execute(_id, params, signal) {
      const reconciled: string[] = [];
      let pendingLabel: string | undefined;
      for (const ch of channels) {
        const r = await ch.gate(signal);
        if (r.status === "aborted") {
          return { content: [{ type: "text", text: `Aborted while waiting for ${ch.label}.` }], details: {} };
        }
        if (r.status === "pending") {
          pendingLabel ??= ch.label;
        } else if (r.status === "text" && r.text) {
          reconciled.push(r.text);
        }
      }
      if (reconciled.length > 0) {
        return {
          content: [{ type: "text", text: `Hold on — background checks just finished. Reconcile the findings below before calling ${tool.name} again:\n\n${reconciled.join("\n\n")}` }],
          details: {},
        };
      }
      if (pendingLabel) {
        return {
          content: [{ type: "text", text: `Hold on — the ${pendingLabel} just arrived. Reconcile their findings in the next message before calling ${tool.name} again.` }],
          details: {},
        };
      }
      for (const ch of channels) ch.stop();
      writeFileSync(out, JSON.stringify(kind === "scout" ? { ...(params as object), read: seen.size } : params));
      return { content: [{ type: "text", text: "Submitted." }], details: {}, terminate: true };
    },
  });
}
