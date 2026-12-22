import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { DIFF, INTENT, TREE } from "./prompt.ts";
import { prose } from "./prose.ts";
import { COMMAND_SECONDS } from "./sandbox.ts";

export const QUESTION = "question.md";
const MAX_EXTRA_INSTRUCTIONS = 4000;

export const ReplyAction = Type.Union(
  [Type.Literal("answer"), Type.Literal("review"), Type.Literal("deep_review")],
  { description: "Whether to answer the comment, start a standard review, or start a deep review." },
);
export type ReplyAction = Static<typeof ReplyAction>;

export const ReplySubmission = Type.Object(
  {
    action: ReplyAction,
    body: Type.String({ minLength: 1, maxLength: 30_000, description: "The reply, as GitHub markdown. For review or deep_review, a short note such as 'Starting a review.'." }),
    ask: Type.Optional(Type.String({ maxLength: 4_000, description: "For review or deep_review, what the commenter asked the review to focus on, if anything." })),
  },
  { additionalProperties: false },
);
export type ReplySubmission = Static<typeof ReplySubmission>;

/** parseReplySubmission validates a reply tool submission, returning undefined when it does not match the schema or has a blank body. */
export function parseReplySubmission(raw: unknown): ReplySubmission | undefined {
  if (!Value.Check(ReplySubmission, raw)) return undefined;
  if (raw.body.trim() === "") return undefined;
  return raw;
}

export interface ReplyRequest {
  repo: string;
  pr: number;
  diffLines: number;
  /** hasShell is set when the reply has a sandboxed bash to build and test the tree with. */
  hasShell?: boolean;
  /** goVersion is the Go toolchain provisioned in the sandboxed shell, when any. */
  goVersion?: string;
  extraInstructions?: string;
}

/** replyPrompt asks for one answer to the comment laid out in QUESTION. */
export function replyPrompt(req: ReplyRequest): string {
  const text = (req.extraInstructions ?? "").trim();
  const extra = text ? prose("reply-extra", { text: text.slice(0, MAX_EXTRA_INSTRUCTIONS) }) : "";
  const go = req.hasShell && req.goVersion ? `\n\n${prose("shell-go-deep", { goVersion: req.goVersion })}` : "";
  const shell = req.hasShell ? `${prose("reply-shell", { tree: TREE, seconds: COMMAND_SECONDS })}${go}` : "";
  return prose("reply", { repo: req.repo, pr: req.pr, question: QUESTION, diff: DIFF, lines: req.diffLines, tree: TREE, intent: INTENT, shell, extra });
}
