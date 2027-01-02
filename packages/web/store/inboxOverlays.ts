// DECLARED OVERLAYS — the ONLY local adjustments a replica may make to the
// shared inbox projection (docs/architecture/sync-convergence.md C5).
//
// Every client-side deviation from "place the replicated rows with the shared
// module" is enumerated HERE, named, and bounded. The digest compare (C6)
// drops overlay-affected ids from its diff instead of reporting them as
// drift, so an overlay that is not on this list is, by definition, a bug the
// compare will catch. Presentation lenses (chip filters, label lenses,
// schedule grouping) are NOT overlays — they narrow rendered rows and can
// never change headline tallies or membership.
//
// This module is a LEAF: it must not import from inboxStore (the store
// imports it), only types and pure helpers.
import { TRIAGE_CONVERSATION_FIELDS, deriveLiveAt, isPollResponsePayload, underOwnersModel, withSafetyBlock } from "@codecast/shared/contracts";
import { isConvexId } from "../lib/entityLinks";
import { settingsDataKey } from "../lib/settingsData";
import { sendHeldReason } from "@codecast/shared/contracts/inboxPlacement";
import { liveFactsOf } from "../lib/liveness";

// The exact overlay alphabet, per the pinned contract:
//
// | overlay        | effect                          | bound                                    |
// |----------------|---------------------------------|------------------------------------------|
// | create_stub    | appears in Working              | until the server row supersedes (altKey) |
// | triage_gesture | moves or removes the row        | until ack or HIDDEN_OVERRIDE_SETTLE_MS   |
// | focused        | stays visible while open        | while focused; never counted outside WS  |
// | pending_send   | Needs You → Working           | while the queue/outbox holds the send    |
// | revive         | Needs You → Working           | BLOCKED_REVIVE_TTL_MS (120s) after the   |
// |                |                                 | ask, or a machine's last word it queues  |
// | draft_blank    | renders a `new` row locally     | rendering only, never counts             |
export const DECLARED_INBOX_OVERLAYS = [
  "create_stub",
  "triage_gesture",
  "focused",
  "pending_send",
  "revive",
  "draft_blank",
] as const;

export type DeclaredInboxOverlay = (typeof DECLARED_INBOX_OVERLAYS)[number];

export function isInterruptControlMessage(raw: string | null | undefined): boolean {
  return /^(?:\[Request (?:interrupted|cancelled)|<turn_aborted>)/.test(raw?.trimStart() ?? "");
}

// How long a blocked-banner revive request keeps its sessions rendered as
// WORKING before the (still-set) server blocked flag is allowed to resurface.
// A switch revive is kill + account swap + restart + resume + first output
// sync — tens of seconds on a healthy daemon. Past this window with the flag
// still set, the revive evidently failed and hiding the blocked state would
// lie. This is the `revive` overlay's bound.
export const BLOCKED_REVIVE_TTL_MS = 120_000;

// How long a triage field override keeps outranking authoritative rows. The
// override exists to protect an IN-FLIGHT local change; its dispatch settles
// within seconds, and its acknowledgement retires it at the write's log
// position (stampSyncAck / retireAckedPending). This bound covers the lock
// with no acknowledgement to come — a bridge-planted retained value, a write
// superseded elsewhere before its echo — which would otherwise re-assert its
// value over every authoritative row forever (ct-36973). This is the
// `triage_gesture` overlay's bound.
export const HIDDEN_OVERRIDE_SETTLE_MS = 5 * 60 * 1000;

// The triage fields whose in-flight pending locks make a row overlay-affected:
// exactly the coupled set the hide/pin gestures stamp (hideSessionInDraft and
// the gesture bridge), plus the park/defer twins that move a row between rest
// buckets.
export const TRIAGE_PENDING_FIELDS: readonly string[] = TRIAGE_CONVERSATION_FIELDS;

// An owners change's stamps on the inbox row (sessionOwnersSlice) move a row
// under the owners model the same way while their locks live, bounded the
// same. Off the model these fields are no gesture of this kind (a role filing
// locks org_role_id there, as on main), so they darken nothing.
export const OWNERS_PENDING_FIELDS: readonly string[] = ["owned_by_me", "implicit_owner", "org_role_id", "owner_session_id", "parent_conversation_id", "adopted_at", "parent_released_at", "owners_changed_at"];

// How long an unconfirmed send keeps its session placed as WORKING. A send's
// receipt lands within seconds, but only in the window that dispatched it:
// every window boots from the host's persisted pendingMessages, so a window
// can hold a send it never dispatched and whose transcript it never opens,
// and that copy never settles. Unbounded, it kept a finished session in
// Working for days (2026-11-04: 42 rows in a desktop window, one 5 days old).
// One send outlives the bound: a card answer (a poll) to the session's open
// prompt that the server still holds for a live agent (answerHeldSince). The
// agent cannot go on until it lands and the person has done their part, so the
// session reads Working however long delivery takes, never Needs you (Jason,
// 2026-12-18). Typed text is not such an answer: the daemon holds it behind
// the open dialog (assertPromptAbsent) until the person answers the card or
// sends it anyway, so past the bound that session needs them again. The bound applies to placement only; the bubble, its redrive
// and the composer still read the entry as unsent. This is the `pending_send`
// overlay's bound.
export const PENDING_SEND_WORKING_TTL_MS = 10 * 60 * 1000;

type PendingSendRow = { _isFailed?: boolean; _isSettled?: boolean; _isLocalQueue?: boolean; content?: string; timestamp?: number };

// A queued/optimistic outbound message is a "pending send" until the server
// echoes it back (which prunes it) or it fails. This is the durable,
// persisted, local-first signal that we've sent something and are waiting to
// confirm delivery — independent of whether ConversationView is mounted.
// With `now`, only sends inside PENDING_SEND_WORKING_TTL_MS count, and a card
// answer made since `answerSince` (answerHeldSince: the open prompt it answers): the
// question placement asks ("is my send still landing?").
export function convHasPendingSend(pending?: PendingSendRow[], now?: number, answerSince: number | null = null): boolean {
  return !!pending?.some((m) =>
    !m._isFailed && !m._isSettled && !m._isLocalQueue && !isInterruptControlMessage(m.content) &&
    (now == null || m.timestamp == null || now - m.timestamp < PENDING_SEND_WORKING_TTL_MS ||
      (answerSince != null && m.timestamp >= answerSince && isPollResponsePayload(m.content))));
}

// When the session's open prompt (an AskUserQuestion, a permission dialog)
// opened, while the server still holds a queued message for it and an agent
// is alive to take it; else null. A card answer the person made since then is their
// answer on its way. A send older than the prompt answers nothing (a stale
// copy beside someone else's queued message), and a dead agent's row reads as
// the failure it is (the person must restart it), so neither is lifted.
export function answerHeldSince(row: Parameters<typeof liveFactsOf>[0] | undefined, now: number): number | null {
  if (!row?.has_pending || row.agent_status_updated_at == null) return null;
  const live = deriveLiveAt(liveFactsOf(row), now);
  if (live.is_unresponsive || !live.daemon_alive) return null;
  if (!live.awaiting_input && live.agent_status !== "permission_blocked") return null;
  return row.agent_status_updated_at;
}

// Whether the row's queued message waits on the person (sendHeldReason): the
// machine answered this window's send, so it is on nobody's way and moves no placement.
export function sendIsHeld(row: Parameters<typeof liveFactsOf>[0] | undefined, now: number): boolean {
  if (!row?.send_held && !row?.pending_hold_reason) return false;
  const facts = liveFactsOf(row);
  return sendHeldReason(facts, deriveLiveAt(facts, now).agent_status, now) !== null;
}

// Whether a conversation still holds a row this window alone knows about: an
// unsent, in-flight or failed send. A settled row is on the server already,
// so dropping the conversation's cache loses nothing. The prunes that skip a
// conversation with pending input gate on this, not on the map's length.
export function pendingRowsUnsettled(pending?: Array<{ _isSettled?: boolean }>): boolean {
  return !!pending?.some((m) => !m._isSettled);
}

// Every conversation the person already sent into and is waiting to confirm:
// a queued (Ctrl+Enter) send or an optimistic outbox entry.
export function pendingSendIdsOf(state: {
  sessionsWithQueuedMessages?: ReadonlySet<string>;
  pendingMessages?: Record<string, PendingSendRow[]>;
  sessions?: Record<string, any>;
}, now: number): Set<string> {
  return new Set([...(state.sessionsWithQueuedMessages ?? []), ...sessionsWithPendingSend(state.pendingMessages ?? {}, now, state.sessions)]);
}

// Conversation ids with an outbound message not yet confirmed: sent inside
// the placement bound, or an answer to an open prompt still on its way
// (answerHeldSince over `sessions`).
export function sessionsWithPendingSend(
  pendingMessages: Record<string, PendingSendRow[]>,
  now: number,
  sessions?: Record<string, any>,
): Set<string> {
  const ids = new Set<string>();
  for (const id in pendingMessages) {
    if (sendIsHeld(sessions?.[id], now)) continue;
    if (convHasPendingSend(pendingMessages[id], now, answerHeldSince(sessions?.[id], now))) ids.add(id);
  }
  return ids;
}

// The sessions online machines report as waiting for room to restart
// (accountSwitch.listAccountProfiles, fed by useSyncSettings), memoized on the
// rows it reads because every card asks on every store publish.
type RestartQueueState = {
  settingsData?: Record<string, { value?: any } | undefined>;
  currentUser?: { _id?: unknown } | null;
};
/** Session id and when its machine last reported it waiting, by id. */
type QueuedRestart = readonly [id: string, seenAt: number];
const NO_QUEUE: readonly QueuedRestart[] = [];
let queueMemo: { value: unknown; queue: readonly QueuedRestart[] } = { value: undefined, queue: NO_QUEUE };
function queuedRestarts(state: RestartQueueState): readonly QueuedRestart[] {
  const me = state.currentUser?._id;
  const value = me ? state.settingsData?.[settingsDataKey("accountProfiles", String(me)) ?? ""]?.value : undefined;
  if (value === queueMemo.value) return queueMemo.queue;
  const devices: Array<{ waiting_for_restart?: string[]; waiting_seen_at?: number }> = value?.devices ?? [];
  const seen = new Map<string, number>();
  for (const d of devices) {
    for (const id of d.waiting_for_restart ?? []) seen.set(id, Math.max(seen.get(id) ?? 0, d.waiting_seen_at ?? 0));
  }
  queueMemo = { value, queue: seen.size ? [...seen].sort(([a], [b]) => (a < b ? -1 : 1)) : NO_QUEUE };
  return queueMemo.queue;
}

let stampsMemo: {
  raw: Record<string, number>;
  queue: readonly QueuedRestart[];
  sessions: Record<string, any> | undefined;
  queued: readonly QueuedRestart[];
  out: Record<string, number>;
} | null = null;
const NO_STAMPS: Record<string, number> = {};
/**
 * When each session's restart was asked for: THE input of every "restart in
 * flight" reader (placement, the counts, the blocked chip, the banner). A
 * person's own continue is a stamp that ages out after BLOCKED_REVIVE_TTL_MS;
 * a machine working through its restart queue can take longer, so a blocked
 * session it still holds reads as asked for when the machine last reported it.
 * Each heartbeat renews that, and a machine that stops beating lets it age out
 * by the reader's own clock, with no server push needed. A safety stop is a person's to
 * review whatever is queued. Returns the store's own stamps while nothing is
 * queued, and the same object until an answer changes, so it can be subscribed.
 * Every card asks on every store publish, so the inputs are compared by
 * reference first and the queue is read once per change, not once per card.
 */
export function reviveStampsOf(
  state: RestartQueueState & {
    blockedReviveRequestedAt?: Record<string, number>;
    sessions?: Record<string, any>;
  },
): Record<string, number> {
  const raw = state.blockedReviveRequestedAt ?? NO_STAMPS;
  const queue = queuedRestarts(state);
  if (queue.length === 0) return raw;
  const { sessions } = state;
  const memo = stampsMemo;
  if (memo && memo.raw === raw && memo.queue === queue && memo.sessions === sessions) return memo.out;
  const queued = queue.filter(([id]) => {
    const row = sessions?.[id];
    return !!row?.pending_api_error && withSafetyBlock(row).pending_api_error_kind !== "safety";
  });
  let out = raw;
  if (memo && memo.raw === raw && memo.queued.length === queued.length && memo.queued.every(([id, at], i) => id === queued[i][0] && at === queued[i][1])) {
    out = memo.out;
  } else if (queued.length > 0) {
    out = { ...raw };
    for (const [id, at] of queued) out[id] = Math.max(raw[id] ?? 0, at);
  }
  stampsMemo = { raw, queue, sessions, queued, out };
  return out;
}

// Session ids whose blocked-banner revive request is still inside the trust
// window — the `revive` overlay's member set. The chokepoint folds these into
// the in-flight set (the same "the user already acted" forcing a queued send
// gets) and the banner/pill excludes them, so clicking continue/switch moves
// the fleet instantly.
export function freshReviveRequestIds(
  reviveRequestedAt: Record<string, number> | undefined,
  now: number,
): Set<string> {
  const ids = new Set<string>();
  if (!reviveRequestedAt) return ids;
  for (const id in reviveRequestedAt) {
    if (now - reviveRequestedAt[id] < BLOCKED_REVIVE_TTL_MS) ids.add(id);
  }
  return ids;
}

// The store state the overlay predicates read. Structural (never the store
// type itself) so the compare module and tests can hand in plain objects.
export type InboxOverlayState = {
  sessions: Record<string, { _id: string; _hasDraft?: boolean } & Record<string, any>>;
  pending: Record<string, { type: string; ts?: number } & Record<string, any>>;
  pendingMessages?: Record<string, Array<{ _isFailed?: boolean }>>;
  pendingSessionCreates: Record<string, unknown>;
  currentSessionId: string | null;
  sessionsWithQueuedMessages: ReadonlySet<string>;
  /** reviveStampsOf(state), never the raw stamps. */
  blockedReviveRequestedAt: Record<string, number>;
};

// Deps snapshot: the resolved per-id sets the predicates below consume. Built
// once per compare/placement pass (collectInboxOverlayDeps), then O(1) per id.
export type InboxOverlayDeps = {
  now: number;
  focusedId: string | null;
  /** Ids with an in-flight create (stub ids themselves are also create_stub). */
  pendingCreateIds: ReadonlySet<string>;
  /** Ids with a live pending lock on a triage field (bounded by HIDDEN_OVERRIDE_SETTLE_MS). */
  triagePendingIds: ReadonlySet<string>;
  /** Queued (Ctrl+Enter) or optimistic pending sends still unconfirmed. */
  pendingSendIds: ReadonlySet<string>;
  /** Restarts in flight: a fresh revive stamp, or a machine's queue (reviveStampsOf). */
  reviveIds: ReadonlySet<string>;
  /** Kept-draft blank stubs (`_hasDraft`) rendered as local `new` rows. */
  draftIds: ReadonlySet<string>;
};

// Ids with a live (unexpired) pending lock on a triage field. Keys follow the
// pending-protection convention `${collection}:${id}:${field}` for the two
// collections a triage gesture writes (sessions + conversations).
export function collectTriagePendingIds(
  pending: Record<string, { type: string; ts?: number } & Record<string, any>>,
  now: number,
  sessions?: Record<string, Record<string, any> | undefined>,
): Set<string> {
  const ids = new Set<string>();
  for (const key in pending) {
    const entry = pending[key];
    if (!entry || entry.type !== "field") continue;
    const parts = key.split(":");
    if (parts.length < 3) continue;
    const [coll, id, field] = [parts[0], parts[1], parts.slice(2).join(":")];
    if (coll !== "sessions" && coll !== "conversations") continue;
    if (!(TRIAGE_PENDING_FIELDS as readonly string[]).includes(field)
      && !(OWNERS_PENDING_FIELDS.includes(field) && underOwnersModel(sessions?.[id] ?? {}))) continue;
    // An undated entry cannot be aged — keep protecting it (same rule as the
    // reconcile's lockedLocal).
    if (entry.ts != null && now - entry.ts >= HIDDEN_OVERRIDE_SETTLE_MS) continue;
    ids.add(id);
  }
  return ids;
}

export function collectInboxOverlayDeps(
  state: InboxOverlayState,
  now: number,
  opts?: { pendingSendIds?: ReadonlySet<string> },
): InboxOverlayDeps {
  const draftIds = new Set<string>();
  for (const id in state.sessions) {
    if (state.sessions[id]?._hasDraft) draftIds.add(id);
  }
  // The pending_send members: a queued (Ctrl+Enter) send and an optimistic
  // outbox entry are the same "the user already acted" signal.
  const pendingSendIds = opts?.pendingSendIds ?? pendingSendIdsOf(state, now);
  return {
    now,
    focusedId: state.currentSessionId ?? null,
    pendingCreateIds: new Set(Object.keys(state.pendingSessionCreates ?? {})),
    triagePendingIds: collectTriagePendingIds(state.pending ?? {}, now, state.sessions),
    pendingSendIds,
    reviveIds: freshReviveRequestIds(state.blockedReviveRequestedAt, now),
    draftIds,
  };
}

// Which declared overlays currently touch this id. Order matches the alphabet.
// THE predicate list: the compare's carve-out and the chokepoint's keep /
// in-flight rules all derive from this one function, so an overlay cannot be
// honored by the renderer and missed by the compare (or the reverse).
export function overlaysAffecting(id: string, deps: InboxOverlayDeps): DeclaredInboxOverlay[] {
  const out: DeclaredInboxOverlay[] = [];
  if (!isConvexId(id) || deps.pendingCreateIds.has(id)) out.push("create_stub");
  if (deps.triagePendingIds.has(id)) out.push("triage_gesture");
  if (deps.focusedId != null && id === deps.focusedId) out.push("focused");
  if (deps.pendingSendIds.has(id)) out.push("pending_send");
  if (deps.reviveIds.has(id)) out.push("revive");
  if (deps.draftIds.has(id)) out.push("draft_blank");
  return out;
}

// The compare's carve-out predicate (C6): an id any declared overlay touches
// is dropped from the per-row diff — local deviation there is intentional,
// bounded, and self-healing, never drift.
export function isOverlayAffected(id: string, deps: InboxOverlayDeps): boolean {
  return overlaysAffecting(id, deps).length > 0;
}

// True while ANY declared overlay is active — the digest short-circuit gate:
// with no overlay active a matching digest proves convergence outright; with
// one active the compare must fall through to the per-row diff so it can drop
// exactly the affected ids. Derived from the deps sizes: every per-id set in
// overlaysAffecting, plus the focused id.
export function anyOverlayActive(deps: InboxOverlayDeps): boolean {
  return (
    deps.focusedId != null ||
    deps.pendingCreateIds.size > 0 ||
    deps.triagePendingIds.size > 0 ||
    deps.pendingSendIds.size > 0 ||
    deps.reviveIds.size > 0 ||
    deps.draftIds.size > 0
  );
}
