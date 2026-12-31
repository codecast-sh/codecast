// Temporary sessions: a session a person starts as temporary expires after it
// has sat idle, waits a day hidden, and is then deleted with everything derived
// from it. The state lives in temporary_sessions (temporarySessionsSchema.ts),
// the hiding on the conversation's temporary_expired_at. sessionDelete.ts holds
// the functions that call these (the person's own, and the sweep).
import { HEARTBEAT_ALIVE_MS, STATUS_TRUST_TTL_MS } from "@codecast/shared/contracts";
import { temporaryExpiresAt, type KeepAnswer } from "@codecast/shared/contracts/temporarySessions";
import type { Doc, Id } from "../_generated/dataModel";
import { PRIVATE_LOCK } from "../privacy";
import { killConversation } from "../conversations";
import { stopRunningTurn } from "../assistant/turns";
import { startDeletion } from "../regulatedDeletion";
import { patchConversationVisibility } from "./conversationVisibility";
import { isRegulatedTeam } from "./accessLog";
import { dropPrioritySession } from "./prioritySessionCount";
import { priorityOfOwnSession } from "./prioritySessionRow";
import { purgeChildren, type PurgeBudget, type PurgeCounts } from "./purgeTree";
import { foldUsage } from "./usageDaily";
import { dropDeadHeldRows, dropLeftIds, idMayBeTombstoned, makePermanent, recordRowLeftIds, restoreHidden, sessionIdsHeldBy, temporaryRowOf } from "./accessKeys";
import { holdsTurnNow } from "./temporaryHold";
import { temporaryPlan } from "./temporaryPurge";
import { scrubDerived } from "./temporaryScrub";
import { fullTraceCheck } from "./temporaryFullTrace";
import { shareTrace, teammateTrace, traceOf } from "./temporaryTraces";
import { applied, pressOrder, pressSaw, revOf, withSeq, type Press } from "./temporaryPress";
import { dropHeldStart } from "../daemonCommandUtils";

export { TEMPORARY_KEPT } from "./temporaryTables";

type Ctx = { db: any; scheduler?: any };

export const DEFAULT_IDLE_MS = 60 * 60_000;
export const MIN_IDLE_MS = 60_000;
export const MAX_IDLE_MS = 30 * 24 * 60 * 60_000;
/** How long an expired session waits, hidden, before its rows go. */
export const GRACE_MS = 24 * 60 * 60_000;
/** A message written this recently (by its own timestamp) means someone is still working in the session. */
export const RECENT_WRITE_MS = 2 * 60_000;
/** How long a purge chain holds its row against the sweep scheduling it again. */
export const PURGE_LEASE_MS = 10 * 60_000;
/** What marking a session may read looking for what already points at it: one purge pass's worth (sessionDelete's
 *  TEMPORARY_PURGE_BUDGET), which is what a mutation is known to read inside Convex's per-mutation limits when its rows are
 *  heavy (a heavy row costs HEAVY.weight of it, so 100 docs or plans of up to a few hundred KB). A session whose check does
 *  not finish in this is marked anyway, and stays correct: marking is not what protects a pointed-at session, the delete is.
 *  The delete runs the same check to its end, from the start, before it removes anything, and a pointer it finds makes the
 *  session permanent instead of deleting it. The cost is only that the person is not told at the mark. */
export const MARK_CHECK_BUDGET = 1000;

export async function idleMsFor(ctx: Ctx, userId: Id<"users">): Promise<number> {
  const row = await ctx.db.query("temporary_session_settings").withIndex("by_user", (q: any) => q.eq("user_id", userId)).first();
  return row?.idle_ms ?? DEFAULT_IDLE_MS;
}

/** The agent is mid-turn, blocked mid-turn on a prompt, or holding background work, on any machine: its last status
 *  from a heartbeat, whatever the age of that heartbeat. A machine that went offline mid-turn (a closed laptop, a lost
 *  network) stops beating without saying it finished, so a stale heartbeat whose last status was active, "working" or
 *  "permission_blocked" counts as busy until the machine reports again (its device beat after the row's last one, lib/temporaryHold): no expiry, no kill, no delete. A stale parked
 *  or finished status ("idle", "stopped") is not. "waiting" is inferred from the transcript, trusted only while the
 *  heartbeat is fresh, and decays to idle after the status trust window (agentStatus.ts).
 *  Also running: a hosted turn (queued or running) and a session being placed on or held for a cloud machine, whose
 *  heartbeat this backend does not see. With `recentWrites`, a message written in the last couple of minutes counts
 *  too: the daemon syncs it a moment after the agent finishes, and the idle clock has not seen it yet. */
export async function agentIsRunning(ctx: Ctx, conv: Doc<"conversations">, now: number, opts: { recentWrites?: boolean; queued?: boolean } = {}): Promise<boolean> {
  const rows = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv._id)).collect();
  const waitingStale = now - (conv.updated_at ?? 0) > STATUS_TRUST_TTL_MS;
  for (const m of rows) {
    const s = m.agent_status as string | undefined;
    if (s === "waiting" ? now - (m.last_heartbeat ?? 0) < HEARTBEAT_ALIVE_MS && !waitingStale : await holdsTurnNow(ctx, conv, m, now)) return true;
  }
  if (conv.agent_type === "codecast") {
    for (const status of opts.queued === false ? ["running"] : ["running", "queued"]) {
      if (await ctx.db.query("assistant_turns").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", status)).first()) return true;
    }
  }
  if ((conv as any).cloud_placement === "pending") return true;
  const machines = await ctx.db.query("cast_machines").withIndex("by_user", (q: any) => q.eq("user_id", conv.user_id)).collect();
  if (machines.some((m: any) => m.held_conversation_ids?.some((id: unknown) => String(id) === String(conv._id)))) return true;
  if (opts.recentWrites) {
    const last = await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id)).order("desc").first();
    if (last && now - (last.timestamp ?? 0) < RECENT_WRITE_MS) return true;
  }
  return false;
}

/** Start a session as temporary: owner only, and only a session that is private right now. Temporary means nobody else
 *  sees it, so a session that is shared, on a team's board or reachable by anyone but its runner is refused, not marked
 *  and left for a sweep to make permanent later. Everything else that already points at it is refused too. */
export type MarkAnswer = { phase: string; rev?: number; ignored?: true; reason?: "replay" | "kept" };

export async function markTemporary(ctx: Ctx, userId: Id<"users">, conv: Doc<"conversations">, press?: Press): Promise<MarkAnswer> {
  if (conv.user_id !== userId) throw new Error("Only the session's owner can make it temporary");
  if (conv.persistent || conv.parent_conversation_id) throw new Error("Only a session of its own can be temporary");
  if (await priorityOfOwnSession(ctx, conv)) throw new Error("A priority's own session cannot be temporary");
  const existing = await temporaryRowOf(ctx, conv._id);
  if (existing) {
    // A press this row applied (the same seq), or one its own window has passed since (a Keep that comes after the Make temporary
    // pressed next): it undoes nothing and the person is not told.
    if (pressOrder(existing, press) !== "new") return { phase: existing.phase, rev: revOf(existing), ignored: true, reason: "replay" };
    const kept = existing.phase === "permanent" && existing.permanent_reason === "kept";
    // The session was kept (again) since the person looked: ignored and told, and not remembered, so the same press sent again gets
    // the same answer. Their next press names the revision the answer carries.
    if (kept && !pressSaw(existing, press)) return { phase: existing.phase, rev: revOf(existing), ignored: true, reason: "kept" };
    if (!kept && existing.phase !== "permanent") {
      // Already temporary (or expired, or being deleted): nothing to do. On an active row the press is remembered, so an older one of its
      // window that arrives after it is passed over (a Keep, then the Make temporary pressed next). On an expired row it is not: it
      // changed nothing, and a Keep of the same window that arrives after it must still apply, or the session is deleted a day later.
      if (press && existing.phase === "active") await ctx.db.patch(existing._id, { seqs: withSeq(existing, press) });
      return { phase: existing.phase, rev: revOf(existing) };
    }
  }
  // Something made it permanent (a decision, a commit, a share): that is not undone by asking again. Only the person's own Keep is.
  if (existing && existing.permanent_reason !== "kept") throw new Error(`Something already points at this session (${existing.permanent_reason}), so it cannot be temporary`);
  if ((await shareTrace(ctx, conv)) || (await teammateTrace(ctx, conv))) throw new Error("Only a private session can be temporary: this one is shared or someone else can reach it");
  // Everything else that points at it, indexed or not, as the delete will check it: a decision or a task that predates the mark counts.
  const check = await fullTraceCheck(ctx, conv, await sessionIdsHeldBy(ctx, conv, existing ? [existing.session_id, ...(existing.earlier_session_ids ?? [])] : []), { left: MARK_CHECK_BUDGET }, undefined);
  if (check.trace) throw new Error(`Something already points at this session (${check.trace}), so it cannot be temporary`);
  // A session with no team and no privacy set is private by default, and is locked here so a later change goes through the visibility chokepoint (a legacy row with a team and no flag is not private: shareTrace refused it above).
  if (conv.is_private !== true || conv.team_visibility !== "private") await patchConversationVisibility(ctx, conv, PRIVATE_LOCK);
  const next = applied(existing, press);
  const fields = {
    user_id: userId, conversation_id: conv._id, session_id: conv.session_id, phase: "active" as const, created_at: Date.now(),
    ...(existing?.revived_rev !== undefined ? { revived_rev: existing.revived_rev } : {}), ...next,
  };
  if (existing) {
    // The replace below drops the row's earlier ids, so they are recorded as left first.
    await recordRowLeftIds(ctx, existing, conv);
    await ctx.db.replace(existing._id, fields);
  } else await ctx.db.insert("temporary_sessions", fields);
  return { phase: "active", rev: next.rev };
}

/** The row a Keep that changed nothing found, for its answer. */
const found = (row: Doc<"temporary_sessions">, ignored?: true): KeepAnswer => ({
  phase: row.phase, rev: revOf(row), ...(ignored ? { ignored } : {}), created_at: row.created_at,
  ...(row.phase === "expired" ? { expired_at: row.expired_at, delete_at: row.delete_at } : {}),
  ...(row.phase === "permanent" ? { permanent_reason: row.permanent_reason ?? "other" } : {}),
});

/** Keep: the session is ordinary from now on, whether it was idle, inside its day after expiry, or marked by a press that has not
 *  landed yet (no row: the Keep writes the kept row itself, with a revision, so that Make temporary arriving later is passed over
 *  or told). A Keep always applies, except as a replay or a press its own window has passed since. */
export async function keepTemporary(ctx: Ctx, userId: Id<"users">, conversationId: Id<"conversations">, row: Doc<"temporary_sessions"> | null, press?: Press): Promise<KeepAnswer> {
  const now = Date.now();
  if (row && row.user_id !== userId) throw new Error("Not a temporary session of yours");
  if (!row) {
    // No mark has landed: a session with no row is ordinary, and only a press (which can be ordered against the mark) writes one.
    const conv = await ctx.db.get(conversationId) as Doc<"conversations"> | null;
    if (!conv || conv.user_id !== userId || !press) throw new Error("Not a temporary session of yours");
    if (conv.persistent || conv.parent_conversation_id) throw new Error("Only a session of its own can be temporary");
    const next = applied(null, press);
    await ctx.db.insert("temporary_sessions", { user_id: userId, conversation_id: conv._id, session_id: conv.session_id, phase: "permanent", created_at: now, permanent_at: now, permanent_reason: "kept", notice_seen_at: now, kept_at: now, ...next });
    return { phase: "permanent", rev: next.rev };
  }
  if (pressOrder(row, press) !== "new") return found(row, true);
  if (row.phase === "deleting") throw new Error("This session is already being deleted");
  // A session something points at keeps the trace as its reason: only the person's own Keep moves it, and this one has nothing to move.
  if (row.phase === "permanent" && row.permanent_reason !== "kept") {
    if (press) await ctx.db.patch(row._id, { seqs: withSeq(row, press) });
    return found(row);
  }
  const next = applied(row, press, pressSaw(row, press));
  if (row.phase === "permanent") {
    // Kept already (its feed order is its first Keep): this Keep only moves the revision and the window's seq.
    await ctx.db.patch(row._id, next);
    return { phase: "permanent", rev: next.rev };
  }
  await ctx.db.patch(row._id, { kept_at: now, ...next });
  await makePermanent(ctx, row.conversation_id, "kept");
  return { phase: "permanent", rev: next.rev };
}

export type ExpireOutcome = "expired" | "permanent" | "busy" | "not_due" | "gone";

/** Expire one idle session, or make it permanent when something points at it, or leave it while its agent runs.
 *  `force` is Delete now: it skips the idle wait and the recent-write check, and stops a hosted runner first.
 *  The sweep never stops anything: a running hosted turn, or a quiet long tool call, is busy and the session stays.
 *  Nothing a Keep would need is cancelled: a queued message or an armed schedule is a trace, so a session that has
 *  one is made permanent above and the kill below finds nothing to cancel. */
export async function expireTemporary(ctx: Ctx, row: Doc<"temporary_sessions">, now: number, opts: { force?: boolean } = {}): Promise<ExpireOutcome> {
  const conv = await ctx.db.get(row.conversation_id);
  if (!conv) { await ctx.db.delete(row._id); return "gone"; }
  if (conv.temporary_expired_at !== undefined) return "not_due";
  // The idle clock starts no earlier than the mark, the rule the countdown on the screens shows (temporaryExpiresAt).
  if (!opts.force && now < temporaryExpiresAt(conv.updated_at, row.created_at, await idleMsFor(ctx, conv.user_id))) return "not_due";
  const trace = await traceOf(ctx, conv, await sessionIdsHeldBy(ctx, conv, [row.session_id, ...(row.earlier_session_ids ?? [])]));
  if (trace) { await makePermanent(ctx, conv._id, trace); return "permanent"; }
  if (opts.force && conv.agent_type === "codecast") {
    // Stopping a turn lets the next one start (typed words, a queued turn): the hiding goes on first, and no turn starts in a
    // hidden session (assistant/turns leaseTurn). A turn that still runs after the stop is a busy session, and the hiding is
    // lifted with every queued turn still in place: they go only once the expiry is committed.
    await ctx.db.patch(conv._id, { temporary_expired_at: now });
    await stopRunningTurn(ctx as any, conv._id);
    // A queued turn waits behind the hiding, so only a running one makes the session busy.
    if (await agentIsRunning(ctx, { ...conv, temporary_expired_at: now }, now, { queued: false })) {
      await ctx.db.patch(conv._id, { temporary_expired_at: undefined });
      return "busy";
    }
    for (const queued of await ctx.db.query("assistant_turns").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "queued")).collect()) await ctx.db.delete(queued._id);
  } else if (await agentIsRunning(ctx, conv, now, { recentWrites: !opts.force })) return "busy";
  await killConversation(ctx, conv.user_id, { conversation_id: conv._id, mark_completed: true }, { cause: "temporary_expired" });
  await ctx.db.patch(conv._id, { temporary_expired_at: now });
  // The conversation may hold another session id than the one marked (a web or phone start carries a stub until the
  // daemon links the real one), so the row follows it and remembers the old one: the tombstone covers both.
  const earlier = [...new Set([...(row.earlier_session_ids ?? []), ...(row.session_id !== conv.session_id ? [row.session_id] : [])])];
  await ctx.db.patch(row._id, {
    phase: "expired", expired_at: now, delete_at: now + GRACE_MS, status_before: conv.status, inbox_killed_before: conv.inbox_killed_at,
    session_id: conv.session_id, ...(earlier.length ? { earlier_session_ids: earlier } : {}),
  });
  return "expired";
}

/** A delete that has started, stopped by a trace written while it ran (makePermanent records `rescue_reason` and nothing else):
 *  the session is permanent again, hidden no more, and nothing more is removed. */
async function rescueDeleting(ctx: Ctx, row: Doc<"temporary_sessions">): Promise<void> {
  await recordRowLeftIds(ctx, row);
  await ctx.db.patch(row._id, {
    phase: "permanent", delete_requested: undefined, permanent_at: Date.now(), permanent_reason: row.rescue_reason, rescue_reason: undefined,
    expired_at: undefined, delete_at: undefined, status_before: undefined, inbox_killed_before: undefined, trace_scan: undefined, scrub_scan: undefined,
  });
  await restoreHidden(ctx, row);
  await dropDeadHeldRows(ctx, row.conversation_id);
}

/** Message rows the server writes itself, in the server's time (sessionTransfer.ts keeps the same list). */
const SERVER_MINTED_SUBTYPES = new Set(["machine_switch", "agent_switch"]);
const NEWEST_LOOK_ROWS = 500;

/** The workspace a session ran in, for whether its records are being kept: its team, private or not, or else its own person. */
export const ranIn = (conv: Pick<Doc<"conversations">, "team_id">, row: Pick<Doc<"temporary_sessions">, "user_id">): string => (conv.team_id ? `team:${conv.team_id}` : `user:${row.user_id}`);

export type DeleteOutcome = "done" | "more" | "permanent" | "busy";

/** The one function that deletes a temporary session's rows, called at the end of its day and by Delete now once
 *  the day is up, a budgeted pass at a time, until it says "done". While the row is "expired" a pass runs the last check
 *  that nothing points at the session (lib/temporaryFullTrace: indexed pointers, then the tables no index finds, paged,
 *  resuming from `trace_scan`) and that no agent runs; a pointer makes the session permanent instead and nothing is
 *  deleted. When the check ends clean the row goes to phase "deleting" in the same pass, before anything is removed:
 *  from there no Keep and no revive can take the session back. Then the rows that outlive it are scrubbed (resuming
 *  from `scrub_scan`), its spend is folded into the owner's day rows, every session id it ever held is tombstoned, its
 *  priority hears of it, a regulated team gets its deletion record, the conversation row goes, and the rest purges
 *  every table derived from it through the shared plan (lib/temporaryPurge). */
export async function deleteTemporarySessionRows(ctx: Ctx, row: Doc<"temporary_sessions">, budget: PurgeBudget): Promise<DeleteOutcome> {
  const counts: PurgeCounts = {};
  const conv = await ctx.db.get(row.conversation_id);
  // Every id the session held: the one it holds, the first, the ones a purge already froze onto the row, and the ones it left (left_session_ids).
  const ids = await sessionIdsHeldBy(ctx, { _id: row.conversation_id, session_id: conv?.session_id ?? row.session_id }, [row.session_id, ...(row.earlier_session_ids ?? [])]);
  if (row.phase !== "deleting") {
    // A busy session is looked at first: the check reads everything the person owns, and a session held by a quiet machine would
    // otherwise repeat it from the start on every pass.
    if (conv && (await agentIsRunning(ctx, conv, Date.now()))) { if (row.trace_scan) await ctx.db.patch(row._id, { trace_scan: undefined }); return "busy"; }
    if (conv) {
      const check = await fullTraceCheck(ctx, conv, ids, budget, row.trace_scan, row.created_at);
      if (check.trace) { await makePermanent(ctx, conv._id, check.trace); return "permanent"; }
      if (check.more) { await ctx.db.patch(row._id, { trace_scan: check.scan }); return "more"; }
      // The pass that ends the check runs the indexed pointers again: one that has no write hook (a child, a fork, a doc, a page,
      // a pull request) may have appeared since the first pass, and the flip below is what nothing can take back.
      const late = await traceOf(ctx, conv, ids);
      if (late) { await makePermanent(ctx, conv._id, late); return "permanent"; }
      // The agent may have started during a long check: the flip below is what nothing can take back, so look once more.
      if (await agentIsRunning(ctx, conv, Date.now())) { await ctx.db.patch(row._id, { trace_scan: undefined }); return "busy"; }
    }
    await ctx.db.patch(row._id, { phase: "deleting", session_id: ids[0], earlier_session_ids: ids.slice(1), trace_scan: undefined });
  }
  // A pointer written while the delete ran: stop before the conversation goes. Rows the scrub already took out of others stay gone.
  if (conv && row.rescue_reason) {
    await rescueDeleting(ctx, row);
    return "permanent";
  }
  if (conv) {
    const scrub = await scrubDerived(ctx, conv, budget, counts, row.scrub_scan);
    if (scrub.outcome !== "done") { await ctx.db.patch(row._id, { scrub_scan: scrub.place }); return "more"; }
  }
  await foldUsage(ctx, row.conversation_id);
  // The check that ran before the flip to "deleting" can be stale by now: a machine that reports during the delete holds the conversation.
  // It comes before the tombstones: they tell a daemon its local files may go, and a session that stays must not be listed.
  if (conv && (await agentIsRunning(ctx, conv, Date.now()))) return "busy";
  // The newest message the server holds, by the time the agent wrote it (a message's own timestamp, the machine's clock): one indexed read. The
  // rows the server writes itself (the machine and agent switch dividers) carry the server's clock and are in no transcript, so they are skipped.
  // The time is one for the whole session and names no machine, so the message's id goes with it: only the transcript that ends at it is known to be here in full.
  // It reads past the dividers, newest first, up to NEWEST_LOOK_ROWS rows: a session whose newest rows are all dividers still has a last message. None
  // within that many rows leaves the field unset, and the daemon then keeps the files.
  let newest: { at: number; uuid?: string } | undefined;
  if (conv) {
    let looked = 0;
    for await (const m of ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id)).order("desc")) {
      if (!SERVER_MINTED_SUBTYPES.has(m.subtype ?? "")) { newest = { at: m.timestamp, uuid: m.message_uuid }; break; }
      if (++looked >= NEWEST_LOOK_ROWS) break;
    }
  }
  for (const sessionId of ids) {
    // One rule for every id: no other conversation of the person holds it or is recorded as having held it (a resumed or reused id, one a
    // session was wrongly linked to, one a kept session used). A tombstone for it would tell a daemon to erase that conversation's files.
    if (!(await idMayBeTombstoned(ctx, row.user_id, sessionId, row.conversation_id))) continue;
    // A tombstone the id already has stays as it was written. An ordinary one promised to leave local files. A temporary one keeps the times of the
    // session it was written for, so a daemon leaves what a later session wrote under the id.
    const known = await ctx.db.query("deleted_sessions").withIndex("by_user_session", (q: any) => q.eq("user_id", row.user_id).eq("session_id", sessionId)).first();
    if (known) continue;
    const fields = { deleted_at: Date.now(), ...(conv?.agent_type ? { agent_type: conv.agent_type } : {}), ...(row.expired_at !== undefined ? { expired_at: row.expired_at } : {}), ...(newest !== undefined ? { last_message_at: newest.at, ...(newest.uuid ? { last_message_uuid: newest.uuid } : {}) } : {}) };
    await ctx.db.insert("deleted_sessions", { user_id: row.user_id, session_id: sessionId, conversation_id: String(row.conversation_id), temporary: true, ...fields });
  }
  if (conv) {
    await dropPrioritySession(ctx, conv);
    const team = conv.team_id && (await isRegulatedTeam(ctx, conv.team_id)) ? await ctx.db.get(conv.team_id) : null;
    if (team) {
      await startDeletion(ctx, { team, actorId: row.user_id, kind: "session", targetId: String(conv._id), targetLabel: conv.title ?? undefined, shortId: conv.short_id, roots: [{ plan: "conversation" as const, id: String(conv._id) }] });
    }
    await dropHeldStart(ctx, conv);
    await ctx.db.patch(row._id, { ran_in: ranIn(conv, row) });
    await ctx.db.delete(conv._id);
  }
  // The session's own records of the ids it left go with it. A pass that left some behind ends here and goes on, the ids are on the row.
  if (await dropLeftIds(ctx, row.conversation_id)) return "more";
  const outcome = await purgeChildren(ctx, temporaryPlan(ids), { _id: row.conversation_id, user_id: row.user_id }, budget, counts);
  if (outcome !== "done") return "more";
  await ctx.db.delete(row._id);
  return "done";
}
