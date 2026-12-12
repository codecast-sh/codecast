// The history read behind priorities.ts `history`: a day per column of who
// typed into which priority (historyFor). No Convex functions here.

import { parseWorkspaceKey } from "./lib/accessKeys";
import { REF_JUDGE_BUDGET, featureCheck, readerFor, type Reader } from "./lib/priorityAccess";
import { getOwnerMembership } from "./privacy";
import { TEAM_VISIBILITY_RANK, effectiveMembershipVisibility } from "./teamVisibility";
import type { PriorityHistory, PriorityHistoryLane, PriorityLooseSession } from "@codecast/shared/contracts/priorities";
import type { Doc, Id } from "./_generated/dataModel";
import { type Ctx, DAY, HISTORY_CONVERSATION_CAP, HISTORY_SENDS_CAP, LOOSE_SESSIONS, MAX_HISTORY_DAYS, type Priority, HISTORY_REACH_REFS, OWN_LINKED, STATUS_ORDER, TEAMMATE_LINKED, type LinkReads, linkReads, owners, stepReach, visiblePriorities } from "./priorityRead";

/**
 * The sessions each person's active priorities reach without holding them,
 * the way a row draws its links (priorityRead stepReach): a milestone names
 * the session or a task it worked, or the session is its plan's current one.
 * Bounded as a list bounds full links: the newest OWN_LINKED of the viewer's
 * own and TEAMMATE_LINKED of teammates', together spending at most
 * HISTORY_REACH_REFS milestone refs; past that a session counts only where it
 * is held. A session two of one person's priorities reach maps to null: it
 * stays where it was, so a message never counts in two lanes.
 */
async function reachedSessions(r: Reader, reads: LinkReads, priorities: Priority[]): Promise<Map<string, Map<string, Priority | null>>> {
  const active = priorities.filter((p) => p.status === "active").sort((a, b) => b.last_active_at - a.last_active_at);
  const isMine = (p: Priority) => String(p.user_id) === String(r.viewer);
  const reaching = [...active.filter(isMine).slice(0, OWN_LINKED), ...active.filter((p) => !isMine(p)).slice(0, TEAMMATE_LINKED)];
  const byOwner = new Map<string, Map<string, Priority | null>>();
  let refsLeft = HISTORY_REACH_REFS;
  for (const p of reaching) {
    if (refsLeft <= 0) break;
    const steps = (await r.stepsFor(p)).map((s) => {
      const refs = s.refs.slice(0, Math.max(0, refsLeft));
      refsLeft -= refs.length;
      return { ...s, refs };
    });
    const owner = String(p.user_id);
    if (!byOwner.has(owner)) byOwner.set(owner, new Map());
    const reached = byOwner.get(owner)!;
    await stepReach(reads, p, steps, async (_key, c) => {
      if (!c) return;
      const cid = typeof c === "string" ? c : String(c._id);
      reached.set(cid, reached.has(cid) && String(reached.get(cid)?._id) !== String(p._id) ? null : p);
    });
  }
  return byOwner;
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
 * their activity with the team when they typed it. Option picks on a decision
 * card are not typing. `sessions` splits the same counts by session, for
 * sessions listed to the viewer. The reads share one budget (HISTORY_SENDS_CAP
 * messages, HISTORY_CONVERSATION_CAP sessions): the viewer's own takes at most
 * half when there are teammates' lanes, all of it when not; the teammates
 * split the rest. When a person's share runs out, every visible lane of theirs
 * (and the viewer's unassigned) says `truncated`. Each priority lane names its
 * workspace and the unassigned lane is split by workspace too, so one answer
 * over every workspace serves a per-workspace view (the web's "Where your
 * messages went") without a read per workspace.
 */
export async function historyFor(ctx: Ctx, viewer: Id<"users">, args: { days?: number; workspace?: string; tz_offset_minutes?: number }): Promise<PriorityHistory> {
  const days = Math.min(MAX_HISTORY_DAYS, Math.max(1, Math.floor(args.days ?? 15)));
  const shift = (args.tz_offset_minutes ?? 0) * 60_000;
  const firstLocal = Math.floor((Date.now() - shift) / DAY) * DAY - (days - 1) * DAY;
  const dayKeys = Array.from({ length: days }, (_, i) => new Date(firstLocal + i * DAY).toISOString().slice(0, 10));
  const dayOf = (ts: number) => Math.floor((ts - shift - firstLocal) / DAY);

  // Teammates' refs are judged within the list's budget (REF_JUDGE_BUDGET).
  const r = await readerFor(ctx, viewer, { refBudget: REF_JUDGE_BUDGET });
  const featureOn = featureCheck(ctx);
  const { rows: visible } = await visiblePriorities(ctx, r, args.workspace, undefined, false);
  const own = new Map(visible.filter((p) => String(p.user_id) === String(viewer)).map((p) => [String(p._id), p]));
  const byOwner = new Map<string, Priority[]>();
  for (const p of visible) if (String(p.user_id) !== String(viewer)) byOwner.set(String(p.user_id), [...(byOwner.get(String(p.user_id)) ?? []), p]);
  // A workspace's read follows the viewer's own reach over their active priorities in every workspace, as the
  // all-workspace read does, so a session two of them reach counts the same in both (one indexed read a workspace).
  const ownActive = (key: string): Promise<Priority[]> => ctx.db.query("priorities")
    .withIndex("by_user_workspace_status_active", (q: any) => q.eq("user_id", viewer).eq("workspace", key).eq("status", "active"))
    .order("desc").take(OWN_LINKED);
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

  let sendsLeft = HISTORY_SENDS_CAP;
  let convsLeft = HISTORY_CONVERSATION_CAP;
  /** One person's typed messages in the window, newest first, each with its session, within the share given. */
  const typedBy = async (user: Id<"users">, share: { sends: number; convs: number }) => {
    const rows: Doc<"user_sends">[] = share.sends > 0 ? await ctx.db
      .query("user_sends")
      .withIndex("by_user_timestamp", (q: any) => q.eq("user_id", user).gte("timestamp", firstLocal + shift))
      .order("desc")
      .take(share.sends) : [];
    let truncated = share.sends <= 0 || rows.length === share.sends;
    sendsLeft -= rows.length;
    const read = new Set<string>();
    const out: Array<{ send: Doc<"user_sends">; day: number; conv: Doc<"conversations"> }> = [];
    for (const send of rows) {
      const day = dayOf(send.timestamp);
      if (send.decision?.picked || day < 0 || day >= days) continue;
      const cid = String(send.conversation_id);
      if (!read.has(cid)) {
        if (read.size >= share.convs) { truncated = true; continue; }
        read.add(cid);
        convsLeft--;
      }
      if (!convs.has(cid)) convs.set(cid, ctx.db.get(send.conversation_id));
      const conv = await convs.get(cid);
      if (conv) out.push({ send, day, conv });
    }
    return { typed: out, truncated };
  };
  /** One message into a priority's lane, and into its session's row when the session is listed to the viewer. */
  const countInto = async (p: Priority, owner: string | null, conv: Doc<"conversations">, day: number) => {
    laneFor(p.short_id, p, owner).counts[day]++;
    const cid = String(conv._id);
    if (!shown.has(cid)) shown.set(cid, r.listed(conv));
    if (await shown.get(cid)) (sessions[conv.short_id ?? cid] ??= new Array(days).fill(0))[day]++;
  };

  // The viewer's own typing, at most half the budget when teammates' lanes share it: their priorities' lanes, and unassigned.
  const half = byOwner.size ? 2 : 1;
  /** Today's unassigned sessions, by conversation; typed newest first, so the first send seen is the session's last. */
  const loose = new Map<string, PriorityLooseSession>();
  const unassignedBy: Record<string, number[]> = {};
  const mine = await typedBy(viewer, { sends: HISTORY_SENDS_CAP / half, convs: HISTORY_CONVERSATION_CAP / half });
  const reached = reachOf(String(viewer));
  for (const { send, day, conv } of mine.typed) {
    if (conv.priority_id) {
      const p = own.get(String(conv.priority_id));
      if (p) await countInto(p, null, conv, day);
      continue;
    }
    // Reached by a priority in another workspace, it is that priority's typing, not this workspace's unassigned.
    const via = reached.get(String(conv._id));
    if (via) {
      const p = own.get(String(via._id));
      if (p) await countInto(p, null, conv, day);
      continue;
    }
    const key = await r.vis.workspaceOf(conv);
    if (!r.held.has(key) || (args.workspace && key !== args.workspace)) continue;
    if (!(await featureOn(key))) continue;
    laneFor("unassigned", null, null).counts[day]++;
    (unassignedBy[key] ??= new Array(days).fill(0))[day]++;
    if (day !== days - 1) continue;
    const cid = String(conv._id);
    const had = loose.get(cid);
    if (had) had.count++;
    else loose.set(cid, { short_id: conv.short_id ?? cid, conversation_id: cid, title: conv.title ?? "", last_active_at: send.timestamp, count: 1 });
  }
  if (mine.truncated) {
    for (const p of own.values()) laneFor(p.short_id, p, null).truncated = true;
    laneFor("unassigned", null, null).truncated = true;
  }

  // Teammates' priorities they let the viewer read, each owner's own typing in an even share of what is left.
  const names = await owners(ctx, [...byOwner.values()].map((owned) => owned[0]));
  const share = { sends: Math.floor(sendsLeft / Math.max(1, byOwner.size)), convs: Math.floor(convsLeft / Math.max(1, byOwner.size)) };
  for (const [ownerId, owned] of byOwner) {
    const owner = names.get(ownerId)?.name ?? "";
    const byId = new Map(owned.map((p) => [String(p._id), p]));
    const memberships = new Map<string, Promise<any>>();
    const typed = await typedBy(owned[0].user_id, share);
    const reached = reachOf(ownerId);
    for (const { send, day, conv } of typed.typed) {
      const via = conv.priority_id ? undefined : reached.get(String(conv._id));
      const p = conv.priority_id ? byId.get(String(conv.priority_id)) : via ? byId.get(String(via._id)) : undefined;
      const ws = p && parseWorkspaceKey(p.workspace);
      if (!p || ws?.type !== "team" || !(await r.vis.listedTo(conv, ws.teamId))) continue;
      if (!memberships.has(ws.teamId)) memberships.set(ws.teamId, getOwnerMembership(ctx, p.user_id, ws.teamId));
      const level = effectiveMembershipVisibility(await memberships.get(ws.teamId), send.timestamp);
      if (TEAM_VISIBILITY_RANK[level] >= TEAM_VISIBILITY_RANK.activity) await countInto(p, owner, conv, day);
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
