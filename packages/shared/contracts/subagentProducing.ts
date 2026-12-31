// When a Claude Code subagent counts as producing on its own output alone, with
// no session of its own to report: the server's parent park (convex
// inboxFilters subagentIsProducing) and the web's card state read this one test.

// Output this recent: producing.
export const SUBAGENT_PRODUCING_GRACE_MS = 5 * 60 * 1000;

// How long one open tool call keeps it producing with no output (a long test
// run syncs nothing until it returns; p90 10 min, p99 39 min over 939 subagents
// on 2026-11-26). Capped: a child that died mid-call leaves the call open.
export const SUBAGENT_TOOL_CALL_CAP_MS = 20 * 60 * 1000;

// When the child's newest message is a tool call still waiting on its result:
// the activity stamp comes from that call and nothing has synced since (a
// result or any later message moves updated_at past it). Null otherwise.
export function openToolCallAt(c: { last_message_role?: string | null; activity?: { at: number } | null; updated_at: number }): number | null {
  return c.last_message_role === "assistant" && c.activity && c.activity.at >= c.updated_at ? c.activity.at : null;
}

/** openToolCallAt over an inbox row, which carries whose turn the newest message is rather than its role. */
export function rowToolCallOpenAt(row: { last_role_is_user?: boolean | null; activity?: { at: number } | null; updated_at: number }): number | null {
  return openToolCallAt({ last_message_role: row.last_role_is_user === false ? "assistant" : null, activity: row.activity, updated_at: row.updated_at });
}

/** An open tool call young enough to count as work, however quiet. */
export function toolCallIsWork(openAt: number | null | undefined, now: number): boolean {
  return openAt != null && now - openAt < SUBAGENT_TOOL_CALL_CAP_MS;
}

/** Recent output, or one open tool call (openToolCallAt, as the inbox child
 *  row carries it) younger than the cap. */
export function producingByOutput(c: { updated_at: number; tool_call_open_at?: number | null }, now: number): boolean {
  if (now - c.updated_at < SUBAGENT_PRODUCING_GRACE_MS) return true;
  return toolCallIsWork(c.tool_call_open_at, now);
}
