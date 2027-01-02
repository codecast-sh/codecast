// The access KEYS: the stamp a row carries, the workspace key it is filed
// under, and the pure evaluators over them. This is the leaf every module may
// import at load: the change log and the sync log build stamps from here on
// every write, and functions.ts (the base of every entry) reaches them, so
// nothing in this file may reach a module that defines functions at load
// (sessionOwnership, pendingMessages, anything importing ./functions). The
// grants that read these keys, and the visibility patch that writes them,
// live in access.ts, which re-exports this file so callers see one layer.
import { Doc, Id } from "../_generated/dataModel";
import { isExpiredTemporary, isTeamMember, teamVisibleConvTeam } from "../privacy";

// An expired temporary session is hidden from everyone, its owner included, until Keep, and no write may bring it back.
// A stamp of null (the inbox projection writes it) is none.
export { isExpiredTemporary };
import { listSessionOwnerIds, listSessionTeamOwnerIds } from "../sessionOwners";
import { mayBeTeamOwned } from "./viewerTriage";

type AccessCtx = { db: any };

// ── The access STAMP: one builder, two evaluators, zero drift ──
// The sync log stores a copy of a row's access facts on every action row
// (sync-log-cargo E4) and getRange decides delivery from it. So the stamp is
// built HERE, next to the rules it encodes, and canAccessTask/Doc/Plan/Project
// are defined as "evaluate the stamp" — the log and the byIds queries cannot
// disagree by construction. `access_owner` is user_id; `access_key` is the
// workspace key (stored, else computed; never for conversations, whose team
// rule is graduated visibility and never reaches this layer); `access_grants`
// are explicit per-user grants: a task's assignee, a doc's readers, and a conversation's
// session owners other than its runner (checkConversationAccess admits every
// owner, so the sync log must authorize and fan to them too).
export type AccessStamp = {
  access_owner?: string;
  access_key?: string;
  access_grants?: string[];
};

// Tables whose rows only their owner reads, whatever workspace they are filed under.
const OWNER_ONLY_TABLES: ReadonlySet<string> = new Set(["priority_pass_runs", "priority_pass_schedules", "priority_classifications", "thread_state_events", "priority_corrections", "priority_rechecks", "priority_unfiled"]);

/** Pure stamp from a document that already carries its stored workspace key. */
export function accessStampFromDoc(table: string, doc: any): AccessStamp | null {
  if (!doc?.user_id) return null;
  const stamp: AccessStamp = { access_owner: String(doc.user_id) };
  if (OWNER_ONLY_TABLES.has(table)) return stamp;
  if (table !== "conversations" && typeof doc.workspace === "string" && doc.workspace) {
    stamp.access_key = doc.workspace;
  }
  if (table === "tasks" && isUserGrant(doc.assignee)) stamp.access_grants = [String(doc.assignee)];
  if (table === "docs" && Array.isArray(doc.readers) && doc.readers.length) {
    stamp.access_grants = [...new Set<string>(doc.readers.map(String))].sort();
  }
  return stamp;
}

// A task's assignee is a user grant only when it names a user (`agent:<name>`
// assignees are not readers). Mirrored by the sync log's fan-out.
export function isUserGrant(assignee: unknown): assignee is string {
  return typeof assignee === "string" && assignee.length > 0 && !assignee.startsWith("agent:");
}

/**
 * Stamp with the reads the pure builder cannot do: the lazy key compute for
 * rows minted before the backfill, and a conversation's owner grants (one
 * indexed session_owners read). The owner set lives in its own table, so the
 * pure builder never sees it.
 */
export async function accessStampFor(ctx: AccessCtx, table: string, doc: any): Promise<AccessStamp | null> {
  const stamp = accessStampFromDoc(table, doc);
  if (!stamp || OWNER_ONLY_TABLES.has(table)) return stamp;
  if (table === "conversations") {
    // Person owners grant to themselves; an owning team grants to whoever
    // holds its key, so a member who joins later reads it with no re-stamp.
    const grants = [
      ...(await listSessionOwnerIds(ctx, doc._id)).map(String).filter((id) => id !== stamp.access_owner),
      ...(mayBeTeamOwned(doc) ? await listSessionTeamOwnerIds(ctx, doc._id) : []).map((id) => `team:${String(id)}`),
    ].sort();
    if (grants.length) stamp.access_grants = [...new Set(grants)];
  } else if (!stamp.access_key) {
    stamp.access_key = await resolveWorkspaceKey(ctx, doc);
  }
  return stamp;
}

/**
 * Pure evaluator: may `userId` read what the stamp guards, given the keys they
 * hold (`user:<id>` plus every `team:<id>` membership)? A stamp with no owner
 * grants NOTHING (fail closed, CLAUDE.md); unknown key variants match no held
 * key and grant nothing either.
 */
export function authorizedFor(
  stamp: AccessStamp | null | undefined,
  userId: string,
  heldKeys: ReadonlySet<string>,
): boolean {
  if (!stamp?.access_owner) return false;
  if (stamp.access_owner === userId) return true;
  if (stamp.access_grants?.some((g) => g === userId || heldKeys.has(g))) return true;
  if (stamp.access_key && heldKeys.has(stamp.access_key)) return true;
  return false;
}

/** The keys a user holds: their own personal key plus one per team membership. */
export async function heldKeysFor(ctx: AccessCtx, userId: Id<"users">): Promise<Set<string>> {
  const memberships = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  return new Set([`user:${String(userId)}`, ...memberships.map((m: any) => `team:${String(m.team_id)}`)]);
}

/**
 * One caller judging MANY rows (a scope's tasks, a project's plans): the keys
 * the caller holds are read once, and each row goes through the pure
 * evaluator. canAccessTask per row costs a membership read per row that the
 * caller does not own, which on a project with 860 tasks filed by teammates
 * was 860 reads for one answer. Same stamp, same rule as canAccess*.
 */
export async function accessJudgeFor(ctx: AccessCtx, userId: Id<"users">): Promise<(table: string, doc: any) => Promise<boolean>> {
  const held = await heldKeysFor(ctx, userId);
  return async (table, doc) => authorizedFor(await accessStampFor(ctx, table, doc), String(userId), held);
}

export type AuthorizedWorkspace =
  | { type: "personal"; userId: Id<"users"> }
  | { type: "team"; teamId: Id<"teams"> };

/**
 * The conversation a record inherits workspace visibility from, if any.
 * This is THE canonical linkage rule — teamScopeSweep and the workspace
 * compute both use it. Explicit creation links win over association links.
 * Note `created_from_conversation_id`: the PLAN spelling of the same edge —
 * omitting it made plans silently skip inheritance entirely.
 */
export function linkedConversationId(record: any): string | undefined {
  if (record.created_from_conversation) return String(record.created_from_conversation);
  if (record.created_from_conversation_id) return String(record.created_from_conversation_id);
  if (record.conversation_id) return String(record.conversation_id);
  if (record.related_conversation_ids?.[0]) return String(record.related_conversation_ids[0]);
  if (record.conversation_ids?.[0]) return String(record.conversation_ids[0]);
  return undefined;
}

// Convex cannot index into an array, so the array links above (a doc's
// related_conversation_ids, a task's conversation_ids) carry their first id in
// an indexed scalar, `first_linked_conversation`. A visibility change finds the
// rows it re-keys through that index instead of scanning the owner's work
// items. The change-feed interceptor stamps it on every write that sets the
// array; this returns the stamp a write's fields call for, or null.
const ARRAY_LINK_FIELD: Record<string, string> = { tasks: "conversation_ids", docs: "related_conversation_ids" };

export function firstLinkedConversationStamp(
  table: string,
  fields: Record<string, any>,
): { first_linked_conversation: any } | null {
  const field = ARRAY_LINK_FIELD[table];
  if (!field || !(field in fields)) return null;
  return { first_linked_conversation: fields[field]?.[0] ?? undefined };
}

// ── Stored workspace key (the ACCESS axis) ──────────────────────────────────
//
// One stored value per row answers "who may read this": `team:<teamId>` or
// `user:<userId>`. It is INDEPENDENT state, not a projection of team_id:
//   • team_id stays ROUTING (which team's surfaces/feeds/notifications the row
//     shows in) and no access path may consult it.
//   • workspace is ACCESS and no routing path may consult it.
// The split is what makes "routed to team T but readable only by its owner"
// expressible (team_id: T, workspace: user:<owner>) — a product requirement,
// not a migration convenience.
//
// The key is written at WRITE time by computeWorkspaceKey (below) and
// recomputed ONLY when a linked conversation's visibility changes
// (recomputeWorkspaceForConversation). Reads are a single equality against
// the viewer's active workspace key. The format is a discriminated string so
// a future `restricted:<ref>` variant (subset sharing, session_owners-style
// join table behind it) is additive; parseWorkspaceKey returns null for
// unknown variants so every reader fails CLOSED on them.

export type WorkspaceKey = string;

/** The one constructor for a workspace key. */
export function workspaceKey(ws: AuthorizedWorkspace): WorkspaceKey {
  return ws.type === "team" ? `team:${ws.teamId}` : `user:${ws.userId}`;
}

/** Null for unknown/absent variants — callers must treat null as NO access. */
export function parseWorkspaceKey(key: string | null | undefined): AuthorizedWorkspace | null {
  if (!key) return null;
  if (key.startsWith("team:")) return { type: "team", teamId: key.slice(5) as Id<"teams"> };
  if (key.startsWith("user:")) return { type: "personal", userId: key.slice(5) as Id<"users"> };
  return null;
}

/**
 * WRITE-time compute of a row's workspace key from today's effective-access
 * rules. Pure: the caller supplies the linked conversation row (or null).
 * A linked conversation decides: team-visible → its team, otherwise the row is
 * personal TO ITS OWNER (user_id — never the caller running the compute).
 * Without a link, the raw team tag decides. This is the ONLY place the access
 * axis may read team_id — it is the writer, not a reader.
 */
export function computeWorkspaceKey(
  record: { user_id: Id<"users">; team_id?: Id<"teams"> },
  linkedConv:
    | { team_id?: Id<"teams">; is_private?: boolean; auto_shared?: boolean; team_visibility?: string }
    | null
    | undefined,
): WorkspaceKey {
  if (linkedConv) {
    const teamId = teamVisibleConvTeam(linkedConv);
    return teamId ? `team:${teamId}` : `user:${record.user_id}`;
  }
  return record.team_id ? `team:${record.team_id}` : `user:${record.user_id}`;
}

/** Whether a row only lists sessions in `field` and was made in none. */
function onlyListsSessions(record: any, field: "related_conversation_ids" | "conversation_ids"): boolean {
  const { related_conversation_ids, conversation_ids, ...made } = record;
  return !!record[field]?.[0] && !linkedConversationId(made);
}

/** Whether a key names another team than the row's own team_id, or any team when it has none. */
function namesAnotherTeam(record: { team_id?: Id<"teams"> }, key: string | undefined): boolean {
  const held = parseWorkspaceKey(key);
  return held?.type === "team" && String(held.teamId) !== String(record.team_id ?? "");
}

/**
 * A stored team key a row has only through a listed session: it names another
 * team than the row's own, and every row is made with both from one workspace.
 * Whatever replaces it, it is kept (rewriteWorkspaceKey).
 */
export function strayWorkspaceKey(record: { team_id?: Id<"teams">; workspace?: string }): string | null {
  const listed = onlyListsSessions(record, "related_conversation_ids") || onlyListsSessions(record, "conversation_ids");
  return listed && namesAnotherTeam(record, record.workspace) ? record.workspace! : null;
}

/**
 * The key a row should hold NOW, for the writers that rewrite a stored one
 * (recomputeWorkspaceForConversation, teamScopeSweep). A conversation the row
 * was made in keeps deciding. One listed on a doc afterwards never does: the
 * doc's workspace was settled when it was made, so its key stays as stored,
 * whatever that session's visibility becomes. A task follows a session listed
 * on it, but never into a team that is not its own. A stray key goes back to
 * the owner; only a task without a team keeps one, for as long as its session
 * is in that very team.
 */
export function currentWorkspaceKey(
  record: { user_id: Id<"users">; team_id?: Id<"teams">; workspace?: string },
  linkedConv: Parameters<typeof computeWorkspaceKey>[1],
): WorkspaceKey {
  const computed = computeWorkspaceKey(record, linkedConv);
  const listsOnTask = onlyListsSessions(record, "conversation_ids");
  const stays = onlyListsSessions(record, "related_conversation_ids") || (listsOnTask && namesAnotherTeam(record, computed));
  if (!record.workspace || !stays) return computed;
  if (!strayWorkspaceKey(record)) return record.workspace;
  return listsOnTask && !record.team_id && computed === record.workspace ? computed : `user:${record.user_id}`;
}

/** computeWorkspaceKey with the linked conversation fetched from the db. */
export async function computeWorkspaceKeyDb(ctx: AccessCtx, record: any): Promise<WorkspaceKey> {
  const cid = linkedConversationId(record);
  const conv = cid ? await ctx.db.get(cid) : null;
  return computeWorkspaceKey(record, conv);
}

/**
 * The stored key when present, else the lazy compute — migration scaffolding
 * for rows minted before the backfill. Once the backfill has run, the stored
 * branch is the only one taken.
 */
export async function resolveWorkspaceKey(ctx: AccessCtx, record: any): Promise<WorkspaceKey> {
  if (typeof record.workspace === "string" && record.workspace) return record.workspace;
  return computeWorkspaceKeyDb(ctx, record);
}

/**
 * Does this user belong to the workspace the key names? The ONE access
 * predicate for key-carrying rows: personal keys match only that user; team
 * keys require membership; unknown variants (future `restricted:`) and absent
 * keys grant NOTHING here — fail closed.
 */
export async function workspaceGrantsAccess(
  ctx: AccessCtx,
  userId: Id<"users">,
  key: WorkspaceKey | null | undefined,
): Promise<boolean> {
  const ws = parseWorkspaceKey(key);
  if (!ws) return false;
  if (ws.type === "personal") return String(ws.userId) === String(userId);
  return await isTeamMember(ctx, userId, ws.teamId);
}

/**
 * Whether a workspace may hand work to this account's machine, or take its
 * word: a person in it, or the team's own agent account, which is the team's by
 * its team_id and may have no membership row. Asked at every use, so work stops
 * going to someone who left. It never says what the account may read.
 */
export async function runsForWorkspace(ctx: AccessCtx, userId: Id<"users">, key: WorkspaceKey | null | undefined): Promise<boolean> {
  if (await workspaceGrantsAccess(ctx, userId, key)) return true;
  const ws = parseWorkspaceKey(key);
  if (ws?.type !== "team") return false;
  const account = await ctx.db.get(userId);
  return !!account?.is_bot && String(account.team_id ?? "") === String(ws.teamId);
}

/** Whether a team's run is driven by the account of someone who left the team: it is over for that machine. */
export async function runnerLeft(ctx: AccessCtx, run: { workspace?: string; user_id?: any } | null): Promise<boolean> {
  return !!run && parseWorkspaceKey(run.workspace)?.type === "team" && !(await runsForWorkspace(ctx, run.user_id, run.workspace as WorkspaceKey));
}
export const RUNNER_LEFT = "The person whose machine drove this run left the team. Start it again from a member's machine.";

/**
 * Whether everyone who reads rows of `key` may be told of another row: the two are in one workspace, or `key` is one
 * person's and they read the other too. For a row that names another: a task may move after a run or a deploy named it,
 * and those keep the readers they had (docs/architecture/changes.md CH14).
 */
export async function readersMayRead(ctx: AccessCtx, key: WorkspaceKey, record: any): Promise<boolean> {
  const its = await resolveWorkspaceKey(ctx, record);
  if (its === key) return true;
  const ws = parseWorkspaceKey(key);
  return ws?.type === "personal" && (await workspaceGrantsAccess(ctx, ws.userId, its));
}

// A temporary session that something outside it now points at becomes
// permanent: nothing may ever point at a deleted session. These live in this
// leaf so the write paths that leave such a trace (a commit trailer, a share,
// a decision) can call them without joining a heavy import cycle or adding a
// file to a closure that is at its budget.
//
// An active session stops its idle clock for good. An expired one, inside its
// day of grace, comes back too: the trace outlived the hiding, so the hiding
// ends. Both leave the reason on the row, for the one-line notice.
type Ctx = { db: any };

/** Why a temporary session stopped being temporary. "kept" is the person's own press, which needs no notice. */
export type PermanentReason =
  | "kept"
  | "subagent"
  | "child_session"
  | "task"
  | "plan"
  | "doc"
  | "decision"
  | "page"
  | "share"
  | "commit"
  | "fork"
  | "chat"
  | "message"
  | "schedule"
  | "queued"
  | "pull_request"
  | "project"
  | "workflow"
  | "teammate"
  | "seat"
  | "priority";

export async function temporaryRowOf(ctx: Ctx, conversationId: unknown): Promise<Doc<"temporary_sessions"> | null> {
  if (!conversationId) return null;
  return await ctx.db
    .query("temporary_sessions")
    .withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId))
    .first();
}

/** Make a session permanent. Returns true when it was temporary and now is not; a session that was never temporary is left alone.
 *  During phase "deleting" nothing changes at once: the reason is recorded on the row and the delete's next pass keeps the
 *  session instead of finishing (rows its scrub already took out of other rows stay gone), and this returns false.
 *  A session already permanent because the person kept it takes the new trace as its reason, so a later "make it temporary"
 *  is refused (a Keep is no licence to delete what has since been pointed at); that returns false, as it was permanent already.
 *  A session whose delete has started (phase "deleting") cannot be kept by its owner: the person's Keep is refused. */
export async function makePermanent(ctx: Ctx, conversationId: unknown, reason: PermanentReason): Promise<boolean> {
  if (typeof ctx.db?.patch !== "function") return false;
  const row = await temporaryRowOf(ctx, conversationId);
  if (!row) return false;
  // A delete in flight cannot be kept now, but it must not finish over a pointer: the delete reads this before it removes the session.
  if (row.phase === "deleting") {
    if (reason !== "kept" && !row.rescue_reason) await ctx.db.patch(row._id, { rescue_reason: reason });
    return false;
  }
  if (row.phase === "permanent") {
    if (row.permanent_reason === "kept" && reason !== "kept") await ctx.db.patch(row._id, { permanent_reason: reason });
    return false;
  }
  // From here the session is ordinary: the ids its row carried are recorded as left before the row stops being read as the temporary one.
  await recordRowLeftIds(ctx, row);
  const now = Date.now();
  await ctx.db.patch(row._id, {
    phase: "permanent",
    delete_requested: undefined,
    permanent_at: now,
    permanent_reason: reason,
    expired_at: undefined,
    delete_at: undefined,
    status_before: undefined,
    inbox_killed_before: undefined,
    trace_scan: undefined,
    device_back_at: undefined,
    // Only a trace the person did not press themselves has a notice to show.
    ...(reason === "kept" ? { notice_seen_at: now } : {}),
  });
  await restoreHidden(ctx, row);
  await dropDeadHeldRows(ctx, row.conversation_id);
  return true;
}

/** A doc, a plan or a task is about to store a session's id where no index reaches (an entry, a doc's writer, a verdict). The session is made
 *  permanent, and the fact stays on the session: the row can later move to a team or workspace the delete's check does not read, so the
 *  check asks the session first (traceOf). `conv` is what the reference resolved to; a short id resolves to nothing, so the person's own
 *  sessions holding it are looked up. */
export async function nameOutside(ctx: Ctx, userId: unknown, ref: string | undefined, conv: { _id: unknown } | null | undefined, reason: "doc" | "plan" | "task"): Promise<void> {
  const named = conv ? [conv] : !ref ? [] : (await ctx.db.query("conversations").withIndex("by_short_id", (q: any) => q.eq("short_id", ref)).take(50)).filter((c: any) => String(c.user_id) === String(userId));
  for (const { _id } of named) {
    await makePermanent(ctx, _id, reason);
    const row = await ctx.db.get(_id);
    if (row && !row.named_outside) await ctx.db.patch(_id, { named_outside: reason });
  }
}

/** The reaper (managedSessions.reapStaleManagedSessions) keeps a dead row of a temporary session that was mid-turn (lib/temporaryHold) and
 *  does not look at it again once its scan has passed it. When the session stops being temporary that hold has no reason left, so the
 *  rows the reaper would have taken, a daemon's rows with no beat for its hour, go here: one indexed read, only where a session turns permanent. */
export async function dropDeadHeldRows(ctx: Ctx, conversationId: unknown, now: number = Date.now()): Promise<void> {
  const rows = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conversationId)).take(20);
  for (const s of rows) if (s.hosted === undefined && s.agent_status !== "hibernated" && now - (s.last_heartbeat ?? 0) >= DEAD_ROW_MS) await ctx.db.delete(s._id);
}
const DEAD_ROW_MS = 60 * 60 * 1000;

// The history of session ids, and the one rule that decides whether an id may be tombstoned. A tombstone tells a daemon that the files
// named by the id may go and that the id stops syncing, so an id any other conversation of the person holds or ever held (a resumed or
// reused id, one a session was wrongly linked to, one a kept session used) must never be on one. The server cannot know that from who
// holds an id now, so every conversation that leaves an id records it (left_session_ids), and a purge and a listing ask the same
// question: idMayBeTombstoned. Here, and not in a file of their own, because rememberSessionId needs them and every Convex entry
// already loads this file: a new one would grow each entry's static closure.

/** Rows a purge reads of one id (holders now, and records of conversations that left it) before it counts the id as held. */
export const HOLDER_READ_CAP = 100;
/** The same for a listing: a page lists up to a hundred ids, so the cap is lower, and past it the id counts as held. */
export const LIST_HOLDER_READ_CAP = 20;
/** Ids one conversation's own record is read up to. A conversation that changed id more often than this is not recorded again for the
 *  ids past it being found, and an id past it is simply written twice, which the rule does not mind. */
const OWN_RECORD_READ_CAP = 200;

const peopleOf = (conv: { user_id: unknown; author_user_id?: unknown }): unknown[] => {
  const out: unknown[] = [];
  for (const u of [conv.user_id, conv.author_user_id]) if (u && !out.some((p) => String(p) === String(u))) out.push(u);
  return out;
};

/** A conversation leaves a session id: record it for the person it belongs to, and for its author when that is another (a conversation
 *  moved to another account keeps its author). Idempotent. Every id change of every conversation, temporary or not, passes here. */
export async function recordLeftId(ctx: Ctx, conv: { _id: unknown; user_id: unknown; author_user_id?: unknown }, leaving: string): Promise<void> {
  const own = String(conv._id);
  const mine = await ctx.db.query("left_session_ids").withIndex("by_conversation", (q: any) => q.eq("conversation_id", own)).take(OWN_RECORD_READ_CAP);
  for (const user of peopleOf(conv)) {
    if (mine.some((r: any) => r.session_id === leaving && String(r.user_id) === String(user))) continue;
    await ctx.db.insert("left_session_ids", { user_id: user, session_id: leaving, conversation_id: own, left_at: Date.now() });
  }
}

/** The ids a temporary row carries from before left_session_ids existed (`earlier_session_ids`, and the id the session was marked under when it has
 *  moved on since) are recorded as left, for the people the conversation belongs to. Called wherever a temporary session stops being temporary
 *  (kept, pointed at, a delete rescued, marked again) or leaves its account, since the row's array is the only place those ids are, and no index
 *  reaches an id inside an array: the purge of another session could not find it there. Idempotent. */
export async function recordRowLeftIds(ctx: Ctx, row: Doc<"temporary_sessions">, conv?: { _id: unknown; user_id: unknown; author_user_id?: unknown; session_id?: string } | null): Promise<void> {
  const held = conv ?? (await ctx.db.get(row.conversation_id));
  if (!held) return;
  for (const id of new Set([...(row.earlier_session_ids ?? []), row.session_id])) if (id && id !== held.session_id) await recordLeftId(ctx, held, id);
}

/** A conversation is about to change accounts: the id it holds, and the ones its temporary row carries, are recorded for the account it leaves. */
export async function recordIdsLeavingAccount(ctx: Ctx, conv: { _id: unknown; user_id: unknown; author_user_id?: unknown; session_id?: string }): Promise<void> {
  if (conv.session_id) await recordLeftId(ctx, conv, conv.session_id);
  const row = await temporaryRowOf(ctx, conv._id);
  if (row) await recordRowLeftIds(ctx, row, conv);
}

/** A conversation takes another session id (a web or phone start's stub, then the daemon's real one, then a resume's): the id it leaves
 *  is recorded. Whether the conversation is temporary decides nothing here, and the record is the only home of its history. */
export async function rememberSessionId(ctx: { db: any }, conversationId: unknown, leaving: string | undefined, arriving: string): Promise<void> {
  if (!leaving || leaving === arriving || !conversationId) return;
  const conv = await ctx.db.get(conversationId);
  if (conv) await recordLeftId(ctx, conv, leaving);
}

/** Every session id a conversation has held: the one it holds, `extra`, and each one it left. */
export async function sessionIdsHeldBy(ctx: Ctx, conv: { _id: unknown; session_id?: string }, extra: ReadonlyArray<string | undefined> = []): Promise<string[]> {
  const left = await ctx.db.query("left_session_ids").withIndex("by_conversation", (q: any) => q.eq("conversation_id", String(conv._id))).take(OWN_RECORD_READ_CAP);
  return [...new Set([conv.session_id, ...extra, ...left.map((r: any) => r.session_id)].filter((s): s is string => !!s))];
}

/** The one rule: may `sessionId` be tombstoned for the temporary session `own` of this person. No other conversation of the person holds
 *  it now (a conversation moved to another account keeps its author, so author_user_id counts), and no other conversation is recorded as
 *  having held it. A conversation's own records never block it, so a session that was ordinary, changed ids and was then made temporary
 *  cleans up after itself. More rows than `cap` counts as held: fail closed. */
export async function idMayBeTombstoned(ctx: Ctx, userId: unknown, sessionId: string, own: unknown, cap = HOLDER_READ_CAP): Promise<boolean> {
  const holders = await ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", sessionId)).take(cap + 1);
  if (holders.length > cap) return false;
  if (holders.some((c: any) => (String(c.user_id) === String(userId) || String(c.author_user_id) === String(userId)) && String(c._id) !== String(own))) return false;
  const left = await ctx.db.query("left_session_ids").withIndex("by_user_session", (q: any) => q.eq("user_id", userId).eq("session_id", sessionId)).take(cap + 1);
  if (left.length > cap) return false;
  return !left.some((r: any) => r.conversation_id !== String(own));
}

/** A temporary session's purge takes its own records away, so an id two temporary sessions used in turn goes with the last of the two.
 *  An ordinary delete leaves them, its local files stay. Returns true when more are left to take (the caller's pass ends and goes on). */
export async function dropLeftIds(ctx: Ctx, conversationId: unknown): Promise<boolean> {
  const rows = await ctx.db.query("left_session_ids").withIndex("by_conversation", (q: any) => q.eq("conversation_id", String(conversationId))).take(OWN_RECORD_READ_CAP);
  for (const r of rows) await ctx.db.delete(r._id);
  return rows.length === OWN_RECORD_READ_CAP;
}

/** A chat line that names a session: its mentions, the session that wrote it, the one it gives context from, a fork it
 *  started, or one it binds. Each such session stops being temporary. */
export async function makePermanentFromChat(ctx: Ctx, row: { mentions?: unknown[]; origin_session_id?: unknown; context_session_id?: unknown; fork_conversation_id?: unknown; bound_session_id?: unknown }): Promise<void> {
  const named = [row.origin_session_id, row.context_session_id, row.fork_conversation_id, row.bound_session_id];
  for (const m of row.mentions ?? []) if ((m as any)?.kind === "session") named.push((m as any).conversation_id);
  for (const id of named) if (id) await makePermanent(ctx, id, "chat");
}

/** Undo exactly what expiry did to the conversation row: the hiding stamp, and the two fields the kill changed
 *  (back to what they were, which for inbox_killed_at may be nothing). The agent itself stays down, as after any close. */
export async function restoreHidden(ctx: Ctx, row: Pick<Doc<"temporary_sessions">, "conversation_id" | "status_before" | "inbox_killed_before">): Promise<void> {
  const conv = await ctx.db.get(row.conversation_id);
  if (!conv || conv.temporary_expired_at === undefined) return;
  await ctx.db.patch(conv._id, {
    temporary_expired_at: undefined,
    inbox_killed_at: row.inbox_killed_before,
    ...(row.status_before ? { status: row.status_before } : {}),
  });
}

/** A write into an expired session during its day of grace. A message newer than the expiry is the person working in
 *  it: the session is a live temporary one again, hidden no more, its idle clock starting over from that write. An older
 *  one (a turn the laptop had not synced before the expiry, or a re-scan of the transcript) is stored without reviving
 *  anything: it stays hidden with the session, so a Keep restores a whole transcript and the delete purges it with the
 *  rest. Only a session whose delete has begun takes nothing. Returns whether the write may go on. */
export async function reviveOnActivity(ctx: Ctx, conv: { _id: unknown; temporary_expired_at?: number }, newestTimestamp: number): Promise<boolean> {
  if (!isExpiredTemporary(conv)) return true;
  const row = await temporaryRowOf(ctx, conv._id);
  if (!row || row.phase === "deleting") return false;
  if (row.phase !== "expired" || !(newestTimestamp > (conv.temporary_expired_at as number))) return true;
  await ctx.db.patch(row._id, { phase: "active", delete_requested: undefined, expired_at: undefined, delete_at: undefined, status_before: undefined, inbox_killed_before: undefined, trace_scan: undefined, revived_at: Date.now(), rev: (row.rev ?? 1) + 1, revived_rev: (row.rev ?? 1) + 1 });
  await restoreHidden(ctx, row);
  return true;
}

/** The conversation a message write goes on with: an expired temporary session revives on a write newer than its expiry
 *  (reviveOnActivity) and is read again, and one whose delete has begun refuses the write. Any other row comes back as is. */
export async function reviveForWrite<C extends { _id: any; temporary_expired_at?: number }>(ctx: Ctx, conv: C, newestTimestamp: number): Promise<C> {
  if (!isExpiredTemporary(conv)) return conv;
  if (!(await reviveOnActivity(ctx, conv, newestTimestamp))) throw new Error("Session deleted by its owner");
  return ((await ctx.db.get(conv._id)) as C | null) ?? conv;
}

// The rule Delete now's message check stands on: at one `transcript_revision` a conversation's `message_count` only ever grows. A press
// names the count and the revision its window saw, so an equal count at an equal revision means no row came and none went. A removal
// beside as many additions leaves the count where it was and, when everything it touched sits outside the tail the press signs,
// nothing else moves, so every write that takes a message row away from a conversation that lives on raises the revision in the same
// patch. Those writers are the banner supersession (the single message path and the batch path) and deleteMessagesByUuid, and each
// builds its count through this. A reading window already refetches its snapshot when the revision moves
// (hooks/useConversationMessages), so a raised revision costs each open window one page read, which writes nothing.
// Here rather than in a leaf of its own, because messages.ts loads this file already and a new file would grow its static closure.
export function messageCountPatch(conversation: { transcript_revision?: number }, count: number, removed: number): { message_count: number; transcript_revision?: number } {
  return removed > 0 ? { message_count: Math.max(0, count - removed), transcript_revision: (conversation.transcript_revision ?? 0) + 1 } : { message_count: count };
}

// The short ids of tasks (`ct-`) and plans (`pl-`) a person's words name. messages.addMessage appends the session to any
// task or plan a user message names (and makes it permanent), and the delete's last check (lib/temporaryFullTrace) reads
// the session's own words for the same ids, so both use one pattern. Here rather than in a leaf of their own, because
// messages.ts loads this file already and a new file would grow its static closure.
export const PLAN_MENTION = /\bpl-[a-z0-9]{3,8}\b/gi;
export const TASK_MENTION = /\bct-[a-z0-9]{3,8}\b/gi;

/** The distinct ids `re` finds in `content`, lowercased. */
export function mentionsOf(content: string, re: RegExp): string[] {
  return [...new Set((content.match(re) ?? []).map((m) => m.toLowerCase()))];
}

// Loaded by functions.ts on every entry; keep this file free of function definitions.
