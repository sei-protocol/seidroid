import type { AgentBeforeSettleEvent, AgentBeforeSettleEventResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { prose } from "../../src/prose.ts";

const SUBMIT = "submit_findings";

/**
 * The settle extension gives a scout that is about to end without calling submit_findings, say
 * because its last response ran out of output tokens, one more turn asking it to submit what it
 * has. It does nothing for other roles, after a submission, or when the run errored or was aborted.
 */
export default function settle(pi: ExtensionAPI): void {
  if (process.env.SEIDROID_SUBMIT !== "scout") return;
  let submitted = false;
  let nudged = false;
  pi.on("tool_execution_end", (event) => {
    if (event.toolName === SUBMIT && !event.isError) submitted = true;
  });
  pi.on("agent_before_settle", (event: AgentBeforeSettleEvent): AgentBeforeSettleEventResult | undefined => {
    if (submitted || nudged || event.outcome !== "completed") return undefined;
    nudged = true;
    return {
      entries: [...event.entries, { type: "custom_message", customType: "seidroid-settle", content: prose("scout-settle"), display: false }],
      continue: true,
    };
  });
}
