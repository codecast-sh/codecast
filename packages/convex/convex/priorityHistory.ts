// The history read behind priorities.ts `history`: a day per column of who
// typed into which priority (historyFor). No Convex functions here.

import { parseWorkspaceKey } from "./lib/accessKeys";
import { REF_JUDGE_BUDGET, featureCheck, readerFor, type Reader } from "./lib/priorityAccess";
import { getOwnerMembership } from "./privacy";
import { TEAM_VISIBILITY_RANK, effectiveMembershipVisibility } from "./teamVisibility";
import { isOpenPriority, type PriorityHistory, type PriorityHistoryLane, type PriorityLooseSession } from "@codecast/shared/contracts/priorities";
import type { Doc, Id } from "./_generated/dataModel";
import { QUARTER_MS, sessionSendDayStart } from "./lib/sessionSendDaily";
import { type Ctx, DAY, HISTORY_CONVERSATION_CAP, HISTORY_SESSION_DAYS_CAP, LOOSE_SESSIONS, MAX_HISTORY_DAYS, type Priority, HISTORY_REACH_READS, OWN_PRIORITIES_READ, STATUS_ORDER, TEAMMATE_LINKED, type LinkReads, type SessionHider, linkReads, owners, refReach, visiblePriorities } from "./priorityRead";

/**
 * The sessions each person's active priorities reach without holding them
 * (priorityRead refReach): a linked task's owning session or one of its
 * newest, or a linked plan's current session. Every one of the viewer's own
 * and the newest TEAMMATE_LINKED of teammates', newest first until the links
 * have made HISTORY_REACH_READS reads (each task, its owner and each plan
 * read once); past that a session counts only where it is held. A session two of
 * one person's priorities reach maps to null: it stays where it was, so a
 * message never counts in two lanes.
 */
async function reachedSessions(r: Reader, reads: LinkReads, priorities: Priority[]): Promise<Map<string, Map<string, Priority | null>>> {
  const active = priorities.filter(isOpenPriority).sort((a, b) => b.last_active_at - a.last_active_at);
  const isMine = (p: Priority) => String(p.user_id) === String(r.viewer);
  const reaching = [...active.filter(isMine), ...active.filter((p) => !isMine(p)).slice(0, TEAMMATE_LINKED)];
  // The reads the links make, counted once per thing read, as linkReads reads each once.
  const asked = new Set<string>();
  const once = <A extends unknown[], T>(kind: string, fn: (...a: A) => Promise<T>) => (...a: A) => {
    asked.add(`${kind}:${a.join(" ")}`);
    return fn(...a);
  };
  const counted: LinkReads = { ...reads, task: once("task", reads.task), plan: once("plan", reads.plan), owner: (t: Doc<"tasks">) => once("owner", (_id: string) => reads.owner(t))(String(t._id)) };
  const byOwner = new Map<string, Map<string, Priority | null>>();
  for (const p of reaching) {
    if (asked.size >= HISTORY_REACH_READS) break;
    const owner = String(p.user_id);
    if (!byOwner.has(owner)) byOwner.set(owner, new Map());
    const reached = byOwner.get(owner)!;
    await refReach(counted, p, await r.refsFor(p), async (cid) => {
      reached.set(cid, reached.has(cid) && String(reached.get(cid)?._id) !== String(p._id) ? null : p);
    });
  }
  return byOwner;
}

/** The lowest level a teammate's membership had at any moment of [from, to): a change inside it counts against it. */
function lowestVisibility(m: any, from: number, to: number) {
  let lowest = effectiveMembershipVisibility(m, from);
  for (const s of m?.visibility_history ?? []) {
    if (s.before <= from || s.before >= to) continue;
    const level = effectiveMembershipVisibility(m, s.before);
    if (TEAM_VISIBILITY_RANK[level] < TEAM_VISIBILITY_RANK[lowest]) lowest = level;
  }
  return lowest;
}

/**
 * Typed messages per local day: one lane per priority the viewer can read and
 * one ("unassigned") for the viewer's sessions no priority holds. A lane counts
 * its owner's typing, in the sessions each priority holds and the ones only it
 * reaches (reachedSessions; the viewer's own judged over their active
 * priorities in every workspace, so a workspace's read agrees with the
 * all-workspace one): the viewer's own for their priorities; a teammate's for
 * theirs, each message only in a session listed to that team
 * (lib/prioritySessionVisibility) and only if the teammate shared at least
 * their activity with the team throughout the quarter hour they typed it in.
 * Option picks on a decision card are not typing. Typing is read as each
 * person's count per session per day (lib/sessionSendDaily), never message by
 * message. `sessions` splits the same counts by session, for sessions listed
 * to the viewer. The reads share one budget (HISTORY_SESSION_DAYS_CAP session
 * days, HISTORY_CONVERSATION_CAP sessions): the viewer's own takes at most
 * half when there are teammates' lanes, all of it when not; the teammates
 * split the rest. When a person's share runs out, every visible lane of theirs
 * (and the viewer's unassigned) says `truncated`. Each priority lane names its
 * workspace and the unassigned lane is split by workspace too, so one answer
 * over every workspace serves a per-workspace view (the web's "Where your
 * messages went") without a read per workspace.
 */
export async function historyFor(ctx: Ctx, viewer: Id<"users">, args: { days?: number; workspace?: string; tz_offset_minutes?: number; leftOut?: SessionHider }): Promise<PriorityHistory> {
  const days = Math.min(MAX_HISTORY_DAYS, Math.max(1, Math.floor(args.days ?? 15)));
  const shift = (args.tz_offset_minutes ?? 0) * 60_000;
  const firstLocal = Math.floor((Date.now() - shift) / DAY) * DAY - (days - 1) * DAY;
  const dayKeys = Array.from({ length: days }, (_, i) => new Date(firstLocal + i * DAY).toISOString().slice(0, 10));
  const dayOf = (ts: number) => Math.floor((ts - shift - firstLocal) / DAY);

  // Teammates' refs are judged within the list's budget (REF_JUDGE_BUDGET).
  const r = await readerFor(ctx, viewer, { refBudget: REF_JUDGE_BUDGET, leftOut: args.leftOut });
  const featureOn = featureCheck(ctx);
  const { rows: visible } = await visiblePriorities(ctx, r, args.workspace, undefined, false);
  const own = new Map(visible.filter((p) => String(p.user_id) === String(viewer)).map((p) => [String(p._id), p]));
  const byOwner = new Map<string, Priority[]>();
  for (const p of visible) if (String(p.user_id) !== String(viewer)) byOwner.set(String(p.user_id), [...(byOwner.get(String(p.user_id)) ?? []), p]);
  // A workspace's read follows the viewer's own reach over their active priorities in every workspace, as the
  // all-workspace read does, so a session two of them reach counts the same in both (one indexed read a workspace).
  // Open ones: an evaluating priority's sessions still count to it.
  const ownOf = (key: string, status: "active" | "evaluating"): Promise<Priority[]> => ctx.db.query("priorities")
    .withIndex("by_user_workspace_status_active", (q: any) => q.eq("user_id", viewer).eq("workspace", key).eq("status", status))
    .order("desc").take(OWN_PRIORITIES_READ);
  const ownActive = async (key: string): Promise<Priority[]> => (await Promise.all([ownOf(key, "active"), ownOf(key, "evaluating")])).flat();
  const reachFrom = !args.workspace ? visible : [
    ...(await Promise.all([...r.held].map(async (key) => ((await featureOn(key)) ? ownActive(key) : [])))).flat(),
    ...visible.filter((p) => String(p.user_id) !== String(viewer)),
  ];
  const reach = await reachedSessions(r, linkReads(ctx, r), reachFrom);
  const reachOf = (owner: string) => reach.get(owner) ?? new Map<string, Priority | null>();

  const convs = new Map<string, Promise<Doc<"conversations"> | null>>();
  const shown = new Map<string, Promise<boolean>>();
  const sessions: Record<string, number[]> = {};
  const lanes = new Map<string, { p: Priority | null; owner: string | null; counts: number[]; truncated: boolean }>();
  const laneFor = (key: string, p: Priority | null, owner: string | null) => {
    if (!lanes.has(key)) lanes.set(key, { p, owner, counts: new Array(days).fill(0), truncated: false });
    return lanes.get(key)!;
  };

  let rowsLeft = HISTORY_SESSION_DAYS_CAP;
  let convsLeft = HISTORY_CONVERSATION_CAP;
  /**
   * One person's typing in the window, newest day first, within the share
   * given: a piece per session and quarter hour they typed in, its local day
   * and count, and when in it they last typed.
   */
  const typedBy = async (user: Id<"users">, share: { rows: number; convs: number }) => {
    const rows: Doc<"session_send_daily">[] = share.rows > 0 ? await ctx.db
      .query("session_send_daily")
      .withIndex("by_user_day", (q: any) => q.eq("user_id", user).gte("day_start", sessionSendDayStart(firstLocal + shift)))
      .order("desc")
      .take(share.rows) : [];
    let truncated = share.rows <= 0 || rows.length === share.rows;
    rowsLeft -= rows.length;
    const read = new Set<string>();
    const out: Array<{ conv: Doc<"conversations">; day: number; n: number; from: number; last_at: number }> = [];
    for (const row of rows) {
      const cid = String(row.conversation_id);
      if (!read.has(cid)) {
        if (read.size >= share.convs) { truncated = true; continue; }
        read.add(cid);
        convsLeft--;
      }
      if (!convs.has(cid)) convs.set(cid, ctx.db.get(row.conversation_id));
      const conv = await convs.get(cid);
      if (!conv) continue;
      for (let at = 0; at < row.quarters.length; at++) {
        const n = row.quarters[at];
        const from = row.day_start + at * QUARTER_MS;
        const day = dayOf(from);
        if (!n || day < 0 || day >= days) continue;
        out.push({ conv, day, n, from, last_at: Math.min(row.last_at, from + QUARTER_MS - 1) });
      }
    }
    return { typed: out, truncated };
  };
  /** A piece of typing into a priority's lane, and into its session's row when the session is listed to the viewer. */
  const countInto = async (p: Priority, owner: string | null, conv: Doc<"conversations">, day: number, n: number) => {
    laneFor(p.short_id, p, owner).counts[day] += n;
    const cid = String(conv._id);
    if (!shown.has(cid)) shown.set(cid, r.listed(conv));
    if (await shown.get(cid)) (sessions[conv.short_id ?? cid] ??= new Array(days).fill(0))[day] += n;
  };

  // The viewer's own typing, at most half the budget when teammates' lanes share it: their priorities' lanes, and unassigned.
  const half = byOwner.size ? 2 : 1;
  /** Today's unassigned sessions, by conversation, with when each was last typed in. */
  const loose = new Map<string, PriorityLooseSession>();
  const unassignedBy: Record<string, number[]> = {};
  const mine = await typedBy(viewer, { rows: HISTORY_SESSION_DAYS_CAP / half, convs: HISTORY_CONVERSATION_CAP / half });
  const reached = reachOf(String(viewer));
  for (const { conv, day, n, last_at } of mine.typed) {
    if (conv.priority_id) {
      const p = own.get(String(conv.priority_id));
      if (p) await countInto(p, null, conv, day, n);
      continue;
    }
    // Reached by a priority in another workspace, it is that priority's typing, not this workspace's unassigned.
    const via = reached.get(String(conv._id));
    if (via) {
      const p = own.get(String(via._id));
      if (p) await countInto(p, null, conv, day, n);
      continue;
    }
    const key = await r.vis.workspaceOf(conv);
    if (!r.held.has(key) || (args.workspace && key !== args.workspace)) continue;
    if (!(await featureOn(key))) continue;
    laneFor("unassigned", null, null).counts[day] += n;
    (unassignedBy[key] ??= new Array(days).fill(0))[day] += n;
    // Its typing counts in the lane; its title is told only where the viewer's reader lists it (a session an agent is not told of is not).
    if (day !== days - 1 || !(await r.listed(conv))) continue;
    const cid = String(conv._id);
    const had = loose.get(cid);
    if (!had) loose.set(cid, { short_id: conv.short_id ?? cid, conversation_id: cid, title: conv.title ?? "", last_active_at: last_at, count: n });
    else {
      had.count += n;
      had.last_active_at = Math.max(had.last_active_at, last_at);
    }
  }
  if (mine.truncated) {
    for (const p of own.values()) laneFor(p.short_id, p, null).truncated = true;
    laneFor("unassigned", null, null).truncated = true;
  }

  // Teammates' priorities they let the viewer read, each owner's own typing in an even share of what is left.
  const names = await owners(ctx, [...byOwner.values()].map((owned) => owned[0]));
  const share = { rows: Math.floor(rowsLeft / Math.max(1, byOwner.size)), convs: Math.floor(convsLeft / Math.max(1, byOwner.size)) };
  for (const [ownerId, owned] of byOwner) {
    const owner = names.get(ownerId)?.name ?? "";
    const byId = new Map(owned.map((p) => [String(p._id), p]));
    const memberships = new Map<string, Promise<any>>();
    const typed = await typedBy(owned[0].user_id, share);
    const reached = reachOf(ownerId);
    for (const { conv, day, n, from } of typed.typed) {
      const via = conv.priority_id ? undefined : reached.get(String(conv._id));
      const p = conv.priority_id ? byId.get(String(conv.priority_id)) : via ? byId.get(String(via._id)) : undefined;
      const ws = p && parseWorkspaceKey(p.workspace);
      if (!p || ws?.type !== "team" || !(await r.vis.listedTo(conv, ws.teamId))) continue;
      if (!memberships.has(ws.teamId)) memberships.set(ws.teamId, getOwnerMembership(ctx, p.user_id, ws.teamId));
      const level = lowestVisibility(await memberships.get(ws.teamId), from, from + QUARTER_MS);
      if (TEAM_VISIBILITY_RANK[level] >= TEAM_VISIBILITY_RANK.activity) await countInto(p, owner, conv, day, n);
    }
    if (typed.truncated) for (const p of owned) laneFor(p.short_id, p, owner).truncated = true;
  }

  const ordered = [...lanes.entries()].sort(([ka, a], [kb, b]) => {
    if (!a.p || !b.p) return a.p ? -1 : b.p ? 1 : 0;
    const mineFirst = (p: Priority) => (String(p.user_id) === String(viewer) ? 0 : 1);
    return mineFirst(a.p) - mineFirst(b.p) || STATUS_ORDER[a.p.status] - STATUS_ORDER[b.p.status] || b.p.last_active_at - a.p.last_active_at || ka.localeCompare(kb);
  });
  return {
    days: dayKeys,
    lanes: ordered.map(([key, { p, owner, counts, truncated }]): PriorityHistoryLane => ({
      key,
      short_id: p?.short_id ?? null,
      title: p?.title ?? "Unassigned",
      status: p?.status ?? null,
      ...(p ? { workspace: p.workspace } : {}),
      counts,
      total: counts.reduce((a, b) => a + b, 0),
      ...(owner !== null ? { owner } : {}),
      ...(truncated ? { truncated: true } : {}),
    })),
    sessions,
    unassigned_by_workspace: unassignedBy,
    unassigned_today: [...loose.values()].sort((a, b) => b.last_active_at - a.last_active_at).slice(0, LOOSE_SESSIONS),
  };
}
