/**
 * Where an unanswered plan stands in the session's transcript, oldest first.
 * "passed": the agent has written again since, so whatever it waits on now is
 * not this plan, and the plan's keys would answer that instead. "unknown": the
 * plan is not in these rows (an old window, a transcript still loading), so
 * nothing says it is the one being asked.
 */
export function planPlace(messages: ReadonlyArray<{ role?: string; tool_calls?: ReadonlyArray<{ id: string }> | null }> | undefined, callId: string): "current" | "passed" | "unknown" {
  let later = false;
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    if (messages![i].tool_calls?.some((c) => c.id === callId)) return later ? "passed" : "current";
    if (messages![i].role === "assistant") later = true;
  }
  return "unknown";
}
