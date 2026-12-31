// The inbox's read of the owners model (team feature session_owners, shared
// contracts/sessionOwners). A conversation the model applies to (convex
// sessionOwners ownersModelOn: its team's flag, or for a personal session any
// team of the account that runs it) gets the fields every inbox reader
// places by: owners_model (the marker, shared underOwnersModel), its implicit
// starter and the session that owns it. A conversation the model does not
// apply to is left exactly as it was.
//
// A row carries no owner list. The scan reads this for every row of every
// execution, so it reads no session_owners rows at all: owner_user_id caches
// the primary owner exactly while rows exist (syncPrimaryOwnerCache), which is
// all the implicit starter rule needs, and whether the viewer owns it is one
// point lookup of their own row (stampInboxViewerFields' owned_by_me). Who
// hears a wait reads the full owner rows, off the hot path.
import type { Id } from "../_generated/dataModel";
import { withCtx, type MemoGet } from "./personNaming";
import { ownersOf, waitAudience, type SessionOwnerFacts, type WaitAudience } from "@codecast/shared/contracts/sessionOwners";
import { accessStampFor, authorizedFor } from "./accessKeys";
import { buildLadder, workspaceAdmins } from "./roleLadder";
import { checkConversationAccess } from "../privacy";
import { internal } from "../_generated/api";
import { finishedChild, HISTORY_IMPORT_INBOX_MS, liftsAskingSession, shouldShowInInbox, waitReachedPeople, workspaceFeatureEnabled } from "@codecast/shared/contracts";
import { deadParentAt, humanStarterUser, ownersModelOn, sessionOwnerFactsOf } from "../sessionOwners";

export type InboxOwnerFields = { owners_model: true; implicit_owner: string | null; owner_session_id: string | null };

type Memo = {
  docs: Map<string, Promise<any>>;
  get: (id: any) => Promise<any>;
  teams: Map<string, Promise<boolean>>;
  memberships: Map<string, Promise<any[]>>;
  fields: Map<string, Promise<InboxOwnerFields | null>>;
  items: Map<string, Promise<boolean>>;
};
const memos = new WeakMap<object, Memo>();

function memoOf(ctx: { db: any }): Memo {
  let m = memos.get(ctx);
  if (!m) {
    const docs = new Map<string, Promise<any>>();
    m = {
      docs,
      get: (id: any) => {
        const key = String(id);
        let hit = docs.get(key);
        if (!hit) docs.set(key, (hit = Promise.resolve(ctx.db.get(id)).catch(() => null)));
        return hit;
      },
      teams: new Map(),
      memberships: new Map(),
      fields: new Map(),
      items: new Map(),
    };
    memos.set(ctx, m);
  }
  return m;
}

/** The memoized db.get the owners read uses for one call (one ctx): an
 *  inbox recompute reads its per-row references through it too, so a doc is
 *  read once whichever asked first. Queries only: it never sees a write. */
export function inboxMemoGet(ctx: { db: any }): MemoGet {
  return withCtx(memoOf(ctx).get, ctx);
}

/** Rows a query of this call returned: inboxMemoGet answers them without a second read. */
export function holdRead(ctx: { db: any }, rows: any[]): void {
  const { docs } = memoOf(ctx);
  for (const row of rows) {
    const key = String(row._id);
    if (!docs.has(key)) docs.set(key, Promise.resolve(row));
  }
}

// A db.get memoized on the PROMISE for one recompute: rows enrich concurrently,
// and two rows asking for the same plan, task, workflow run or user must share
// one read — every duplicate counts against the system-operation budget.
export function makeMemoGet(ctx: any): MemoGet {
  const cache = new Map<string, Promise<any>>();
  return withCtx((id: any) => {
    const key = id.toString();
    let hit = cache.get(key);
    if (!hit) {
      hit = Promise.resolve(ctx.db.get(id)).catch(() => null);
      cache.set(key, hit);
    }
    return hit;
  }, ctx);
}

/** A user's team memberships, read once per call: the scan's team window
 *  (teamOwnerRowsForUser) and the personal owners check share the one read. */
export function userMembershipsMemo(ctx: { db: any }, userId: Id<"users">): Promise<any[]> {
  const m = memoOf(ctx);
  let hit = m.memberships.get(String(userId));
  if (!hit) {
    hit = ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect() as Promise<any[]>;
    m.memberships.set(String(userId), hit);
  }
  return hit;
}

/** Drops the plan and the task from an inbox row whose viewer may not open them (canAccessPlan, canAccessTask), whatever
 *  they are shown of the session. The viewer's teams are the shared read, and each plan or task is judged once per call. */
export async function stampWorkItems(row: any, session: { active_plan_id?: unknown; active_task_id?: unknown }, viewer: Id<"users">, getDoc: MemoGet): Promise<void> {
  const ctx = getDoc.ctx;
  const reads = (table: "plans" | "tasks", id: unknown): Promise<boolean> => {
    const { items } = memoOf(ctx!);
    const key = `${viewer}|${id}`;
    let hit = items.get(key);
    if (!hit) items.set(key, (hit = Promise.all([getDoc(id).then((item) => accessStampFor(ctx!, table, item)), userMembershipsMemo(ctx!, viewer)])
      .then(([stamp, teams]) => authorizedFor(stamp, String(viewer), new Set([`user:${viewer}`, ...teams.map((m: any) => `team:${m.team_id}`)])))));
    return hit;
  };
  if (row.active_plan && !(ctx && await reads("plans", session.active_plan_id))) row.active_plan = undefined;
  if (row.active_task && !(ctx && await reads("tasks", session.active_task_id))) row.active_task = undefined;
}

/** ownersModelOn for a conversation, read once per team (or per runner, for
 *  a personal session: workspaceHasFeature's personal rule over the
 *  memoized memberships) per call. */
export function ownersModelOnMemo(ctx: { db: any }, conv: { team_id?: Id<"teams">; user_id?: Id<"users"> }): Promise<boolean> {
  const m = memoOf(ctx);
  const key = conv.team_id ? `team:${conv.team_id}` : `user:${conv.user_id}`;
  let hit = m.teams.get(key);
  if (!hit) m.teams.set(key, (hit = conv.team_id || !conv.user_id
    ? ownersModelOn(ctx, { team_id: conv.team_id, user_id: conv.user_id })
    : userMembershipsMemo(ctx, conv.user_id)
      .then((ms) => Promise.all(ms.map((x: any) => m.get(x.team_id))))
      .then((teams) => workspaceFeatureEnabled(teams, null, "session_owners"))));
  return hit;
}

/** The owner fields of a conversation under the model, else null: the
 *  shared rule over what the row itself says (whether owner rows exist, its
 *  role, its parent link and the human who started it), with no owner read. */
export function inboxOwnersOf(ctx: { db: any }, conv: any): Promise<InboxOwnerFields | null> {
  const m = memoOf(ctx);
  const key = String(conv._id);
  let hit = m.fields.get(key);
  if (!hit) {
    hit = (async () => {
      if (!(await ownersModelOnMemo(ctx, conv))) return null;
      const starter = await humanStarterUser({ db: { get: m.get } }, conv);
      const o = ownersOf({
        // Some person owns it exactly while owner_user_id is set; who does is
        // the owners read's to say.
        rows: conv.owner_user_id ? [{ user_id: String(conv.owner_user_id), added_at: 0 }] : [],
        starter: starter ? String(starter._id) : null,
        user_id: conv.user_id,
        org_role_id: conv.org_role_id,
        parent_conversation_id: conv.parent_conversation_id,
        // A deleted or killed parent no longer owns it (sessionOwnerFactsOf's rule).
        parent_released_at: conv.parent_released_at ?? await deadParentAt({ db: { get: m.get } }, conv),
        role_started: conv.role_started ?? null,
      });
      return { owners_model: true as const, implicit_owner: o.implicitStarter, owner_session_id: o.parentSession };
    })();
    m.fields.set(key, hit);
  }
  return hit;
}

/** The conversation with its owner fields laid on when the model applies, so
 *  the shared membership and placement (which read the row) see them; the
 *  same doc when it does not. */
export async function withInboxOwners<T extends { _id: any }>(ctx: { db: any }, conv: T): Promise<T> {
  const fields = await inboxOwnersOf(ctx, conv);
  return fields ? { ...conv, ...fields } : conv;
}

/** The agent accounts among these people (never anyone's audience). */
export async function botsAmong(ctx: { db: any }, ids: ReadonlyArray<string>): Promise<string[]> {
  const m = memoOf(ctx);
  const docs = await Promise.all(ids.map((id) => m.get(id)));
  return ids.filter((_, i) => !!docs[i]?.is_bot);
}

/** The person can open the session (checkConversationAccess, the
 *  conversation page's own rule): the only people a wait may reach. */
async function canOpen(ctx: { db: any }, userId: string, conv: any): Promise<boolean> {
  return (await checkConversationAccess(ctx, userId as Id<"users">, conv)) !== "denied";
}

/** The person a wait reaches when nobody owns the session and no human
 *  started it: where its role's line ends, else a workspace admin, else the
 *  account that runs it when a person does. Only someone who can open the
 *  session, and never one of `exclude` (agent accounts, people who left its
 *  team). */
export async function fallbackPersonFor(ctx: { db: any }, conv: any, exclude: ReadonlyArray<string> = []): Promise<string | null> {
  const out = new Set(exclude.map(String));
  const m = memoOf(ctx);
  const reaches = async (id: unknown) => !!id && !out.has(String(id)) && (await canOpen(ctx, String(id), conv));
  const role = conv.org_role_id ? await m.get(conv.org_role_id) : null;
  const ladder = role ? await buildLadder({ db: { get: m.get } }, role, Date.now()) : null;
  if (await reaches(ladder?.firstPersonId)) return String(ladder!.firstPersonId);
  for (const admin of await workspaceAdmins(ctx, conv.team_id)) if (await reaches(admin)) return String(admin);
  const runner = await m.get(conv.user_id);
  return runner && !runner.is_bot && !out.has(String(conv.user_id)) ? String(conv.user_id) : null;
}

/** The shared waitAudience for a conversation under the model, else null:
 *  its full owner rows, agent accounts never hearing it, nobody who cannot
 *  open the session, and the fallback person resolved only when the rule
 *  gets that far. An owner row grants access, and so does running it; a
 *  starter who is neither (its author, before a move) is checked. */
export async function waitAudienceOf(ctx: { db: any }, conv: any, opts: { agentReachable: boolean; exclude?: ReadonlyArray<string> }): Promise<WaitAudience | null> {
  if (!(await ownersModelOnMemo(ctx, conv))) return null;
  const facts: SessionOwnerFacts = await sessionOwnerFactsOf(ctx, conv);
  const owners = new Set(facts.rows.map((r) => String(r.user_id)));
  const starterShut = !!facts.starter && facts.starter !== String(conv.user_id) && !owners.has(facts.starter) && !(await canOpen(ctx, facts.starter, conv));
  const exclude = [...(opts.exclude ?? []).map(String), ...(await botsAmong(ctx, [...owners])), ...(starterShut ? [facts.starter!] : [])];
  const first = waitAudience(facts, { agentReachable: opts.agentReachable, fallbackPerson: null, exclude });
  if (first.agent || first.people.length) return first;
  return waitAudience(facts, { agentReachable: opts.agentReachable, fallbackPerson: await fallbackPersonFor(ctx, conv, exclude), exclude });
}

/** A child no inbox window seats for its person, so its waits escalate
 *  (wait_up_person) and the escalated window lists it:
 *  - its parent died (killed or deleted) and the release is not written yet
 *    (notifications.releaseDeadParentChildren writes it);
 *  - a released subagent its runner did not start (one moved to another
 *    account): the nested seat is its runner's, and the runner is not who
 *    owns it;
 *  - a released subagent that reads finished (shared finishedChild), which
 *    the nested seat leaves out until its wait is stamped. */
export async function unseatedChild(ctx: { db: any }, conv: any): Promise<boolean> {
  if (conv.parent_released_at == null) return (await deadParentAt(ctx, conv)) != null;
  if (conv.is_subagent !== true) return false;
  if (finishedChild(conv)) return true;
  const owners = await inboxOwnersOf(ctx, conv);
  return !!owners?.implicit_owner && owners.implicit_owner !== String(conv.user_id);
}

/** A question of the session's own is open in front of a person: a pending card that lifts it into Questions (shared
 *  liftsAskingSession), whatever its pin says. */
export async function askingCard(ctx: { db: any }, conv: any): Promise<boolean> {
  const cards: any[] = await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "pending")).take(50);
  return cards.some((d) => liftsAskingSession(d) && (d.asked_user_ids === undefined || d.asked_user_ids.length > 0));
}

// A wait stands on the child: one it told its parent (hand_wake_notified_key,
// "<message_count>:<state>") with no message since, or one that already
// reached its people.
export function standingWait(child: any): boolean {
  const told = typeof child.hand_wake_notified_key === "string" && Number(child.hand_wake_notified_key.split(":")[0]) === (child.message_count ?? 0);
  return told || waitReachedPeople(child);
}

/** The wait reaches its people (waitAudienceOf, never one of `exclude`):
 *  stamped on the row, so the inbox lists it for them in Needs You, and on
 *  `conv` in memory, for the push that follows. The stamped person is the
 *  one no other window lists: the audience's fallback, or the person of a
 *  child no window seats (unseatedChild). */
export async function escalateWait(ctx: { db: any }, conv: any, opts: { now?: number; exclude?: ReadonlyArray<string> } = {}): Promise<WaitAudience | null> {
  const audience = await waitAudienceOf(ctx, conv, { agentReachable: false, exclude: opts.exclude });
  const person = audience?.person ?? (audience?.people.length === 1 && await unseatedChild(ctx, conv) ? audience.people[0] : null);
  // The episode key stays: it is stamped only when this episode's people
  // were rung, and a wait its agent owner answered rang nobody, so the check
  // that follows rings them once and stamps it.
  const stamp = { wait_up_at: opts.now ?? Date.now(), wait_up_count: conv.message_count ?? 0, wait_up_person: (person ?? undefined) as Id<"users"> | undefined };
  await ctx.db.patch(conv._id, stamp);
  Object.assign(conv, stamp);
  return audience;
}

/** A standing escalation whose person can no longer open the session (its
 *  visibility changed, or they left: `exclude`) goes on to whom its audience
 *  names now, never back to them, and the needs-input check rings that
 *  person: their push is a new episode. False when the person still can,
 *  and always off the model. */
export async function rerouteEscalatedWait(ctx: { db: any; scheduler?: any }, conv: any, opts: { exclude?: ReadonlyArray<string> } = {}): Promise<boolean> {
  if (!conv.wait_up_person || !waitReachedPeople(conv)) return false;
  // Off the model a stamp left from before the flag went off means nothing:
  // the main rule decides who hears its waits, and the key is main's.
  if (!(await ownersModelOnMemo(ctx, conv))) return false;
  const person = String(conv.wait_up_person);
  const gone = (opts.exclude ?? []).map(String);
  if (!gone.includes(person) && (await canOpen(ctx, person, conv))) return false;
  await escalateWait(ctx, conv, { exclude: [...new Set([person, ...gone])] });
  // The person who was rung is gone; the episode's new people were not.
  const again = { needs_input_notified_key: undefined, dialog_route: undefined };
  await ctx.db.patch(conv._id, again);
  Object.assign(conv, again);
  if (ctx.scheduler) await ctx.scheduler.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: conv._id });
  return true;
}

/** A session handed to a new agent owner (an adopt, or its undo): the wait
 *  it stands in was settled for the owners it had. Its escalation and the old
 *  parent's ask (hand_wake_notified_key) come off, and the needs-input check
 *  runs again, so the new owner hears it, or its people do when it cannot.
 *  The episode key stays: the agent path never reads it, and a wait that
 *  already rang its people does not ring them again (the check's `dup`). */
export async function rehandWait(ctx: { db: any; scheduler?: any }, conv: any): Promise<void> {
  const stale = ["wait_up_at", "wait_up_count", "wait_up_person", "hand_wake_notified_key", "dialog_route"].filter((k) => conv[k] !== undefined);
  if (stale.length) {
    await ctx.db.patch(conv._id, Object.fromEntries(stale.map((k) => [k, undefined])));
    for (const k of stale) conv[k] = undefined;
  }
  if (ctx.scheduler) await ctx.scheduler.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: conv._id });
}

// The scan's recent window (conversations scanInboxConversations): which unfiled
// rows may take a seat, the person's own rows read apart from the agents', and
// the cut once non-members have left.

/** The filter every recent read applies: live or completed, and not a stale
 *  history import (isStaleHistoryImport, as the replica's inWorkingSet reads it). */
export const recentEligible = (now: number) => (q: any) => q.and(
  q.or(q.eq(q.field("status"), "active"), q.eq(q.field("status"), "completed")),
  q.or(q.neq(q.field("history_import"), true), q.gte(q.field("updated_at"), now - HISTORY_IMPORT_INBOX_MS)),
);

/** A row that can be the person's own: listed at all, with no person owner and
 *  no role that started it. One the viewer owns by an owner row has the owned
 *  window, and one another person owns must take no seat here. */
const ownRow = (now: number) => (q: any) => q.and(
  recentEligible(now)(q),
  q.or(q.eq(q.field("status"), "active"), q.gt(q.field("message_count"), 0)),
  q.eq(q.field("owner_user_id"), undefined),
  q.neq(q.field("role_started"), true),
  q.eq(q.field("temporary_expired_at"), undefined),
);

/** The person's own unfiled rows. Under the owners model most of what runs on
 *  a busy account is an agent's (a role's runs, a lead's workers), and those
 *  rows leave the scan only after the shared recent window has given them its
 *  seats: with 200 of them fresher, a session waiting on the person was in no
 *  list at all. A workflow run's own log is never listed either, and a machine
 *  that deploys and tests all day writes hundreds. Here the index leaves both
 *  out, so none of them can take a seat. Two ranges: rows that never had a
 *  parent, by activity, and top-level rows released from theirs, by release.
 *  Rows off the model are all the runner's, whatever their role or parent, so
 *  the shared window serves those, and one whose parent died unreleased. */
export async function ownPlainRows(ctx: { db: any }, userId: Id<"users">, isSubagent: false | undefined, at: { now: number; cutoff: number; take: number }): Promise<any[]> {
  const [plain, released] = await Promise.all([
    ctx.db
      .query("conversations")
      .withIndex("by_user_own_unlogged_updated", (q: any) => q
        .eq("user_id", userId)
        .eq("is_subagent", isSubagent)
        .eq("org_role_id", undefined)
        .eq("parent_conversation_id", undefined)
        .eq("is_workflow_primary", undefined)
        .eq("inbox_killed_at", undefined)
        .eq("inbox_pinned_at", undefined)
        .eq("inbox_dismissed_at", undefined)
        .eq("inbox_stashed_at", undefined)
        .eq("inbox_snoozed_until", undefined)
        .gte("updated_at", at.cutoff))
      .order("desc")
      .filter(ownRow(at.now))
      .take(at.take),
    ctx.db
      .query("conversations")
      .withIndex("by_user_subagent_released", (q: any) => q.eq("user_id", userId).eq("is_subagent", isSubagent).gte("parent_released_at", at.cutoff))
      .order("desc")
      .filter((q: any) => q.and(
        ownRow(at.now)(q),
        q.gte(q.field("updated_at"), at.cutoff),
        q.eq(q.field("org_role_id"), undefined),
        q.eq(q.field("inbox_killed_at"), undefined),
        q.eq(q.field("inbox_pinned_at"), undefined),
        q.eq(q.field("inbox_dismissed_at"), undefined),
        q.eq(q.field("inbox_stashed_at"), undefined),
        q.eq(q.field("inbox_snoozed_until"), undefined),
      ))
      .take(at.take),
  ]);
  return [...plain, ...released];
}

/** The two recent reads together can hold more than the window: the ids past
 *  its newest `cap` members, as the shared selection cuts it. `kept` names the
 *  rows that hold a seat of another kind. */
export function recentPastCap(read: any[], byId: ReadonlyMap<string, any>, cap: number, kept: (id: string) => boolean): string[] {
  return [...new Set(read.map((c) => String(c._id)))]
    .filter((id) => byId.has(id) && shouldShowInInbox(byId.get(id)) && !kept(id))
    .sort((a, b) => byId.get(b).updated_at - byId.get(a).updated_at)
    .slice(cap);
}
