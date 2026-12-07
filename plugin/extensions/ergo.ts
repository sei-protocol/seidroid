import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** ERGO are the Bedrock ids of Amazon Ergo 1.0. */
const ERGO = new Set(["global.amazon.ergo-1.0", "us.amazon.ergo-1.0"]);

/** MAX_OUTPUT caps an Ergo response, reasoning included, where AWS's own Ergo configs do; pi asks for the catalog's 131,072. */
export const MAX_OUTPUT = 32_000;

/** EFFORT is the reasoning effort Ergo is sent for each pi thinking level; Ergo always reasons, so off and minimal are low. */
const EFFORT: ReadonlyMap<string, string> = new Map(Object.entries({ off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" }));

interface Converse {
  modelId?: unknown;
  inferenceConfig?: { maxTokens?: number };
  additionalModelRequestFields?: Record<string, unknown>;
}

/**
 * ergoPayload is the Converse request pi built for an Ergo model, with its output capped at
 * MAX_OUTPUT and the effort of level as the reasoning_config Converse reads for Ergo; undefined
 * for any other request. Only maxTokens is kept of inferenceConfig: Ergo rejects temperature, topP
 * and stopSequences. An unknown level gets Ergo's default, medium.
 */
export function ergoPayload(payload: unknown, level: string): Converse | undefined {
  const p = payload as Converse | undefined;
  if (typeof p?.modelId !== "string" || !ERGO.has(p.modelId)) return undefined;
  const maxTokens = Math.min(p.inferenceConfig?.maxTokens ?? MAX_OUTPUT, MAX_OUTPUT);
  const { reasoning_effort: _, ...fields } = p.additionalModelRequestFields ?? {};
  return { ...p, inferenceConfig: { maxTokens }, additionalModelRequestFields: { ...fields, reasoning_config: EFFORT.get(level) ?? "medium" } };
}

/**
 * The ergo extension rewrites each Ergo request with ergoPayload. The level is SEIDROID_THINKING,
 * the level seidroid asked for: pi clamps xhigh and max to high for a model whose catalog entry
 * maps no levels, as Ergo's does.
 */
export default function ergo(pi: ExtensionAPI): void {
  pi.on("before_provider_request", (event, ctx) => ergoPayload(event.payload, process.env.SEIDROID_THINKING || ctx.thinkingLevel || ""));
}
