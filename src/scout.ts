import { Type, type Static } from "typebox";
import { DIFF, SINCE, STANDARDS, TREE, type ScoutFinding, type ScoutReading } from "./prompt.ts";
import { prose } from "./prose.ts";
import { MAX_DETAIL, MAX_FIELD } from "./history.ts";
import { clip, oneLine } from "./text.ts";

export const ScoutSubmission = Type.Object(
  {
    read: Type.Integer({ minimum: 0, description: "How many changed lines of the diff the read tool showed the scout, counted by seidroid." }),
    findings: Type.Array(
      Type.Object(
        {
          file: Type.String({ minLength: 1 }),
          line: Type.Integer({ minimum: 1 }),
          severity: Type.Unsafe<"high" | "medium" | "low">({ type: "string", enum: ["high", "medium", "low"] }),
          detail: Type.String({ minLength: 1, description: "What is wrong and why it matters." }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type ScoutSubmission = Static<typeof ScoutSubmission>;

/** ScoutFindings is what a scout submits: its submission without read, which seidroid counts itself. */
export const ScoutFindings = Type.Omit(ScoutSubmission, ["read"]);

export interface ScoutRequest {
  repo: string;
  pr: number;
  diffLines: number;
  /** fileLines is how many lines DIFF has, for the scout to read it in parts. */
  fileLines: number;
  /** hasStandards is set when standards.md holds the base commit's review standards or agent guides. */
  hasStandards?: boolean;
  /** Deep scouts read the full diff and check contracts against the current tree. */
  deep?: boolean;
  /** since is set when the scout read an earlier head: SINCE's changed lines and lines, and what it found then. */
  since?: { lines: number; fileLines: number; findings: readonly ScoutFinding[] };
}

const MAX_EARLIER = 25;

/** carriesOn is whether a scout's earlier findings are few enough to list in full for a since-reading. */
export const carriesOn = (findings: readonly ScoutFinding[]): boolean => findings.length <= MAX_EARLIER;

/** earlier lists a scout's previous findings, one line each, for its next reading. */
const earlier = (findings: readonly ScoutFinding[]): string =>
  findings.length === 0
    ? "  (nothing)"
    : findings
        .map((f) => `  ${clip(oneLine(f.severity), MAX_FIELD)} ${clip(oneLine(f.file), MAX_FIELD)}:${f.line} — ${clip(oneLine(f.detail), MAX_DETAIL)}`)
        .join("\n");

/**
 * scoutPrompt asks one scout for an independent, decision-free reading of the diff, or,
 * when it read an earlier head, of what changed since then in the light of the whole diff.
 */
export function scoutPrompt(req: ScoutRequest): string {
  const standards = req.hasStandards ? `\n\n${prose("scout-standards", { standards: STANDARDS })}` : "";
  const common = { repo: req.repo, pr: req.pr, standards, input: prose("scout-input") };
  if (req.deep) return prose("scout-deep", { ...common, diff: DIFF, lines: req.fileLines, tree: TREE });
  const step = req.since
    ? prose("scout-since", { earlier: earlier(req.since.findings), since: SINCE, sinceLines: req.since.fileLines, diff: DIFF, lines: req.fileLines })
    : prose("scout-diff", { diff: DIFF, lines: req.fileLines });
  return prose("scout", { ...common, step });
}

/** crossCheck is the public label of the scout at position i of n in scout-models; nothing posted names its model. */
export const crossCheck = (i: number, n: number): string =>
  n === 1 ? "the cross-check" : `cross-check ${i < 26 ? String.fromCharCode(65 + i) : i + 1}`;

/** THINKING_LEVELS are the thinking levels pi takes. */
export const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Tier is the review tier: standard uses the workflow's configured models; deep uses fixed models in seidroid's code. */
export type Tier = "standard" | "deep";

/** ScoutModel is a scout model with the thinking level it reads at. */
export interface ScoutModel {
  model: string;
  thinking: string;
}

/** DEEP_SCOUTS is the fixed scout list for a deep review, not configurable by callers. */
export const DEEP_SCOUTS: readonly ScoutModel[] = [{ model: "openai/gpt-6.3-astra", thinking: "medium" }];

/** DEEP_REVIEW is the fixed review model and thinking level for a deep review, not configurable by callers. */
export const DEEP_REVIEW = { model: "anthropic/claude-opus-5-5", thinking: "high" } as const;

/** scoutsFor returns the scouts for a review tier: fixed for deep, configured for standard. */
export function scoutsFor(tier: Tier, configured: readonly string[], thinking: string): ScoutModel[] {
  if (tier === "deep") return DEEP_SCOUTS.map((s) => ({ ...s }));
  return configured.map((m) => scoutModel(m, thinking));
}

/**
 * scoutModel reads a scout-models entry, a model optionally followed by `:<level>`, with thinking
 * the level of an entry that names none. Only a last `:` part that is one of THINKING_LEVELS is a
 * level, since model ids hold `:` too (Bedrock's `...-v1:0`); a last part of letters alone that
 * is no level is taken for a mistyped one, and fails.
 */
export function scoutModel(entry: string, thinking: string): ScoutModel {
  const at = entry.lastIndexOf(":");
  const last = at < 0 ? undefined : entry.slice(at + 1);
  if (last !== undefined && THINKING_LEVELS.includes(last) && at > 0) return { model: entry.slice(0, at), thinking: last };
  if (last !== undefined && /^[A-Za-z]*$/.test(last)) throw new Error(`scout-models entry ${entry} names thinking level "${last}"; use one of ${THINKING_LEVELS.join(", ")}`);
  return { model: entry, thinking };
}

/**
 * readingOf turns a scout's submission, or the reason it has none, into what the review is shown.
 * The reason stays in run.json: a provider's error can name the model.
 */
export function readingOf(name: string, got: ScoutSubmission | string): ScoutReading {
  if (typeof got === "string" && got.startsWith("timed out")) return { name, note: "it was cut off for time before it finished its reading", read: 0, findings: [] };
  if (typeof got === "string") return { name, note: "it did not finish its reading", read: 0, findings: [] };
  if (got.read <= 0) return { name, note: "it could not read the diff", read: 0, findings: [] };
  return { name, note: "", read: got.read, findings: got.findings };
}
