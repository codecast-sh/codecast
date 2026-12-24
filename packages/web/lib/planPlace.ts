import { isAskTool } from "@codecast/shared/render";

type Call = { id: string; name?: string };
type Row = { role?: string; tool_calls?: ReadonlyArray<Call> | null; tool_results?: ReadonlyArray<{ tool_use_id?: string }> | null };

/** A call whose answer is pressed into the session as a menu key: a question or a plan. */
const asksForKeys = (c: Call): boolean => (c.name != null && isAskTool(c.name)) || c.name === "ExitPlanMode" || c.name === "exit_plan_mode";

/**
 * Where an unanswered plan stands in the session's transcript, oldest first.
 * "passed": the agent has written again since, so whatever it waits on now is
 * not this plan, and the plan's keys would answer that instead. "unknown": the
 * plan is not in these rows (an old window, a transcript still loading), or its
 * own message holds another question or plan with no result yet, so nothing says
 * it is the one being asked and its key might answer the other.
 */
export function planPlace(messages: ReadonlyArray<Row> | undefined, callId: string): "current" | "passed" | "unknown" {
  let later = false;
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const calls = messages![i].tool_calls;
    if (calls?.some((c) => c.id === callId)) {
      if (later) return "passed";
      const open = calls.some((c) => c.id !== callId && asksForKeys(c) && !hasResult(messages!, c.id));
      return open ? "unknown" : "current";
    }
    if (messages![i].role === "assistant") later = true;
  }
  return "unknown";
}

const hasResult = (messages: ReadonlyArray<Row>, callId: string): boolean => messages.some((m) => m.tool_results?.some((r) => r.tool_use_id === callId));
