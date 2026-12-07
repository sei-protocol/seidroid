import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createBashToolDefinition, type ExtensionAPI, type ReadToolDetails } from "@earendil-works/pi-coding-agent";
import { TREE } from "./prompt.ts";
import { ReplySubmission } from "./reply.ts";
import { commandTimeout, sandboxed } from "./sandbox.ts";
import { ScoutFindings } from "./scout.ts";
import { changes } from "./text.ts";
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
  const changed = changes(text);
  // A diff with no changed lines, all renames or mode changes say, counts as the one line the job
  // asks of it once every line of it was shown.
  const bare = !changed.includes(true);
  const needed = bare ? text.split("\n").map((l) => l !== "") : changed;
  const total = needed.filter(Boolean).length;
  const seen = new Set<number>();
  let reached = false;
  if (counted) {
    pi.on("tool_result", (event) => {
      if (event.toolName !== "read" || event.isError || within(root, String(event.input.path ?? "")) !== counted) return undefined;
      reached = true;
      const [from, to] = shown(event.input, event.details as ReadToolDetails | undefined, needed.length);
      for (let i = from; i < to; i++) if (needed[i]) seen.add(i);
      return undefined;
    });
  }
  const read = () => (bare ? (reached && seen.size === total ? 1 : 0) : seen.size);

  pi.on("tool_call", async (event) => {
    if (event.toolName === "bash" && home) {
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
    const jail = { work: path.join(root, TREE), readOnly: root, home, path: process.env.PATH ?? "/usr/bin:/bin" };
    pi.registerTool(
      createBashToolDefinition(root, {
        exposeSessionEnvironment: false,
        spawnHook: ({ command, cwd }) => ({ command: sandboxed(command, jail, cwd), cwd, env: { PATH: jail.path } }),
      }),
    );
  }

  pi.registerTool({
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    async execute(_id, params) {
      writeFileSync(out, JSON.stringify(kind === "scout" ? { ...(params as object), read: read() } : params));
      return { content: [{ type: "text", text: "Submitted." }], details: {}, terminate: true };
    },
  });
}
