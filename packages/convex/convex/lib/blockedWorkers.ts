import { UNREVIVABLE_BANNER_KINDS } from "@codecast/shared/contracts";
import { runsInParentProcess, type RunsInParentFacts } from "@codecast/shared/contracts/runsInParent";

// The rows a fleet revive acts on, those with a process of their own first.
// A worker that runs inside its parent's process (runsInParentProcess) joins
// ONLY on an explicit opt-in — never because workers are all that is
// blocked: a "continue" cannot reach it, and the delivery rail resumes it as
// a standalone copy that runs its brief again with nobody collecting the
// result. A worker with its own process (`cast spawn --subagent`, a flow
// station) is revived as itself. Shared by the server selection and the web
// banner so the acted count is one number.
export function actedBlockedConversations<T extends { _id?: unknown; pending_api_error_kind?: string | null } & RunsInParentFacts>(blocked: T[], includeSubagents: boolean): T[] {
  const recoverable = blocked.filter((c) => !UNREVIVABLE_BANNER_KINDS.has(c.pending_api_error_kind ?? ""));
  const topLevel = recoverable.filter((c) => !runsInParentProcess(c));
  if (!includeSubagents) return topLevel;
  const revivedParents = new Set(topLevel.map((c) => String(c._id)));
  return [...topLevel, ...recoverable.filter((c) => runsInParentProcess(c) && !revivedByParent(c, revivedParents))];
}

// A worker inside a parent's process resumes with that parent: the parent's
// own continue picks its workflow back up. A second continue addressed to the
// worker cannot reach it there, so the server hands the worker its own
// process, and it then runs beside the parent as a separate session (on
// 2026-12-16 one revive split twenty workers of one calendar workflow into
// twenty inbox cards while their parent resumed the same work). So a revive
// that reaches the parent leaves its in-process workers to it.
function revivedByParent(c: RunsInParentFacts, revivedParents: ReadonlySet<string>): boolean {
  return c.parent_conversation_id != null && revivedParents.has(String(c.parent_conversation_id));
}

// The complement of the acted set: the workers a revive leaves out when the
// caller did not opt them in. Leaving a worker out is a DECISION, not a
// deferral — nobody comes back for it — so the revive dismisses these from
// the blocked set in the same gesture and the count drops to what was acted
// on. Safety stops and full context windows never appear here: they wait for
// a review or a /compact, not a revive.
// Shared by the server (which clears the flag) and the web banner (which
// paints the clear and names the count on the button), so both agree on
// exactly which rows go.
export function skippedBlockedWorkers<T extends { _id?: unknown; pending_api_error_kind?: string | null } & RunsInParentFacts>(blocked: T[], includeSubagents: boolean): T[] {
  const workers = blocked.filter((c) => !UNREVIVABLE_BANNER_KINDS.has(c.pending_api_error_kind ?? "") && runsInParentProcess(c));
  if (!includeSubagents) return workers;
  const acted = new Set(actedBlockedConversations(blocked, true).map((c) => String(c._id)));
  return workers.filter((c) => !acted.has(String(c._id)));
}

/** What a session on a machine kept for its records shows beside its stop reason, as session_error (recordsHold.ts). */
export const RECORDS_KEPT_NOTE =
  "Its machine is kept for its records, so nothing wakes this session by itself. Once that ends, a stop of the last 8 days is picked up again. A message to it gets through at any time.";

/** Takes that note off again. Part of every patch that ends the stop. */
export const withoutKeptNote = (conv: { session_error?: string | null }): { session_error?: undefined } =>
  conv.session_error === RECORDS_KEPT_NOTE ? { session_error: undefined } : {};
