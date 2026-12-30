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

// The one-line cause a blocked FLEET is reported on — the banner headline and
// the blocked-notification title both read it here, so a push and the banner
// can never name different causes for the same incident.
//
// Two rules earn their own definition. It is computed over the WHOLE blocked
// set, the same set whose size the headline states: deriving it from the
// ACTED set (subagent workers are held out by default) named a cause nothing
// was in — 44 workers parked on a usage limit left every acted count at zero,
// and the label fell through to the first entry, "safety review". And the
// order breaks ties toward the ordinary cause, so "safety review" leads only
// when it is strictly the largest slice.
export function blockedHeadlineCause<T extends { pending_api_error_kind?: string | null }>(blocked: T[]): string {
  const of = (kind: string) => blocked.filter((c) => c.pending_api_error_kind === kind).length;
  const auth = of("auth");
  const conn = of("connection");
  const fatal = of("fatal");
  const throttle = of("throttle");
  const safety = of("safety");
  const context = of("context");
  // A park with no kind recorded is a usage limit — the original park shape.
  const limit = blocked.length - auth - conn - fatal - throttle - safety - context;
  return ([
    [limit, "usage limits"],
    [auth, "login"],
    [throttle, "rate-limit bursts"],
    [conn, "dropped connections"],
    [fatal, "api errors"],
    [context, "full context windows"],
    [safety, "safety review"],
  ] as const).reduce((best, cur) => (cur[0] > best[0] ? cur : best))[1];
}

/** A child that answers to the session or run it works for (its subagent
 *  flag or parent link), until a person takes it over (parent_released_at):
 *  from then on it is theirs, heard like any session they own. Who HEARS a
 *  child reads this; whether it has a process of its own is
 *  runsInParentProcess, a separate question. */
export function answersToParent(conv: {
  is_subagent?: boolean | null;
  parent_conversation_id?: unknown;
  parent_released_at?: number | null;
}): boolean {
  return (conv.is_subagent === true || !!conv.parent_conversation_id) && conv.parent_released_at == null;
}

/** The blocked-incident push: what parked, counted over the sessions the
 *  person answers for, and the newest park it covers, or null when none is
 *  parked. A child that answers to a parent or a run (answersToParent: a Task
 *  subagent, a `cast spawn --subagent` worker, a flow station) belongs to the
 *  session that started it, which reads its state and revives or drops it;
 *  pushing its park asked the person to act on work they never started (a
 *  Codex reviewer's safety stop read "1 needs safety review (1 subagent)" on
 *  the lock screen). The inbox still lists parked workers under their parent. */
export function blockedIncidentNotice<
  T extends { pending_api_error_kind?: string | null; updated_at?: number; is_subagent?: boolean | null; parent_conversation_id?: unknown; parent_released_at?: number | null },
>(blocked: T[]): { title: string; message: string; anchor: T; newestPark: number } | null {
  const owned = blocked.filter((c) => !answersToParent(c));
  if (owned.length === 0) return null;
  const of = (kind: string) => owned.filter((c) => c.pending_api_error_kind === kind).length;
  const auth = of("auth");
  const safety = of("safety");
  const counts: Array<[number, string]> = [
    [auth, "signed out"],
    [of("connection"), "dropped mid-response"],
    [of("fatal"), "failed on an api error"],
    [of("throttle"), "rate limited by a burst"],
    [of("context"), "filled their context"],
    [safety, "stopped for safety review"],
  ];
  const limit = owned.length - counts.reduce((n, [c]) => n + c, 0);
  const parts = [[limit, "hit a usage limit"] as [number, string], ...counts]
    .filter(([n]) => n > 0)
    .map(([n, label]) => `${n} ${label}`);
  const hint = safety > 0 ? "safety stops wait for you" : auth > 0 ? "sign in to revive them" : "revive them from the inbox";
  const anchor = [...owned].sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))[0];
  return {
    title: `${owned.length} session${owned.length === 1 ? "" : "s"} blocked on ${blockedHeadlineCause(owned)}`,
    message: `${parts.join(" · ")}. ${hint[0].toUpperCase()}${hint.slice(1)}.`,
    anchor,
    newestPark: anchor.updated_at ?? 0,
  };
}
