import { query } from "./functions";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { createTeamFeedFilter, isTeamMember } from "./privacy";
import { classifyWorkStates, makeMemoGet, viewerInboxRow } from "./conversations";
import { shouldShowInInbox } from "./inboxFilters";
import { INBOX_PINNED_CAP } from "./inboxProjection";
import { nestParentIdOf } from "./ccAccountsShared";
import { viewerHiddenConversationIds } from "./inboxHides";
import { humanStarterUser, listSessionOwnerIds, sessionOwnerRow } from "./sessionOwners";
import { workspaceKey } from "./lib/accessKeys";
import { HISTORY_IMPORT_INBOX_MS, INBOX_WINDOW_CAPS, WORKING_SET_RECENCY_MS, inboxEpoch } from "@codecast/shared/contracts";

export const WAITING_SCAN_CAP = 3000;
export const WAITING_ROW_CAP = 300;
const CHILD_PROBE_CAP = 20;
export const CHILD_PROBE_BUDGET = 1200;
const OWNED_WINDOW_CAP = INBOX_WINDOW_CAPS.owned;
const ROLE_DEPTH_CAP = 32;

export type WaitsOn = {
  via: "owners" | "role" | "nobody";
  user_ids: Id<"users">[];
  role_id: Id<"org_roles"> | null;
};

export type OrgWaitingRow = {
  _id: Id<"conversations">;
  workspace: string;
  waits_on: WaitsOn;
};

export type OrgWaitingTruncation = "member_rows" | "owned" | "pinned" | "waiting";

type GetDoc = (id: any) => Promise<any>;

export async function rolePeopleOf(role: any, getDoc: GetDoc): Promise<Id<"users">[]> {
  const seen = new Set<string>();
  let cur = role;
  while (cur && !seen.has(String(cur._id)) && seen.size < ROLE_DEPTH_CAP) {
    seen.add(String(cur._id));
    const to = cur.reports_to;
    if (!to) return [];
    if (to.kind === "user") return [to.user_id];
    cur = await getDoc(to.role_id);
  }
  return [];
}

export async function waitsOnOf(ctx: any, conv: any, getDoc: GetDoc): Promise<WaitsOn> {
  const owners = await listSessionOwnerIds(ctx, conv._id);
  const people = owners.length > 0
    ? owners
    : [conv.owner_user_id ?? (await humanStarterUser({ db: { get: getDoc } }, conv))?._id].filter(Boolean);
  if (people.length > 0) return { via: "owners", user_ids: [...new Set(people.map(String))] as Id<"users">[], role_id: null };
  const roleId = conv.standing_role_id ?? conv.org_role_id ?? null;
  const role = roleId ? await getDoc(roleId) : null;
  const rolePeople = role ? await rolePeopleOf(role, getDoc) : [];
  if (rolePeople.length > 0) return { via: "role", user_ids: rolePeople, role_id: role._id };
  return { via: "nobody", user_ids: [], role_id: role?._id ?? null };
}

type Budget = { left: number };

const spend = (budget: Budget, want: number) => Math.max(0, Math.min(want, budget.left));

function plainCursor(ctx: any, memberId: Id<"users">, isSubagent: false | undefined, cutoff: number) {
  let edge: number | null = null;
  let atEdge = new Set<string>();
  const cursor = {
    open: true,
    async take(budget: Budget, want: number): Promise<any[]> {
      const n = spend(budget, want);
      if (!cursor.open || n === 0) return [];
      budget.left -= n;
      const rows: any[] = await ctx.db
        .query("conversations")
        .withIndex("by_user_plain_updated", (q: any) => {
          const r = q
            .eq("user_id", memberId)
            .eq("is_subagent", isSubagent)
            .eq("inbox_pinned_at", undefined)
            .eq("inbox_dismissed_at", undefined)
            .eq("inbox_stashed_at", undefined)
            .eq("inbox_snoozed_until", undefined)
            .gte("updated_at", cutoff);
          return edge === null ? r : r.lte("updated_at", edge);
        })
        .order("desc")
        .take(n);
      budget.left += n - rows.length;
      if (rows.length < n) cursor.open = false;
      const fresh = rows.filter((c) => !atEdge.has(String(c._id)));
      if (rows.length > 0) {
        const last = rows[rows.length - 1].updated_at;
        if (last !== edge) { edge = last; atEdge = new Set(); }
        for (const c of rows) if (c.updated_at === edge) atEdge.add(String(c._id));
      }
      return fresh;
    },
  };
  return cursor;
}

export type ScanResult = { rows: any[]; ownerRows: Map<string, any>; ownerWindowComplete: boolean };

export async function scanWorkspaceCandidates(
  ctx: any,
  userId: Id<"users">,
  memberIds: Id<"users">[],
  teamId: Id<"teams"> | undefined,
  now: number,
  truncated: Set<OrgWaitingTruncation>,
  cap: number = WAITING_SCAN_CAP,
): Promise<ScanResult> {
  const budget: Budget = { left: cap };
  const cutoff = now - WORKING_SET_RECENCY_MS;
  const inWorkspace = (c: any) =>
    (teamId ? String(c.team_id ?? "") === String(teamId) : !c.team_id) &&
    (c.status === "active" || c.status === "completed");
  const recentEnough = (c: any) => c.history_import !== true || c.updated_at >= now - HISTORY_IMPORT_INBOX_MS;
  const out = new Map<string, any>();
  const admit = (rows: any[], needsRecency: boolean) => {
    for (const c of rows) if (c && inWorkspace(c) && (!needsRecency || recentEnough(c))) out.set(String(c._id), c);
  };

  const ownedRows: any[] = await ctx.db
    .query("session_owners")
    .withIndex("by_user", (q: any) => q.eq("user_id", userId))
    .order("desc")
    .take(OWNED_WINDOW_CAP + 1);
  const ownerWindowComplete = ownedRows.length <= OWNED_WINDOW_CAP;
  if (!ownerWindowComplete) truncated.add("owned");
  const ownerRows = new Map<string, any>(ownedRows.slice(0, OWNED_WINDOW_CAP).map((r) => [String(r.conversation_id), r]));
  const ownedIds = [...ownerRows.keys()];
  const hydrate = ownedIds.slice(0, spend(budget, ownedIds.length));
  if (hydrate.length < ownedIds.length) truncated.add("owned");
  budget.left -= hydrate.length;
  admit(await Promise.all(hydrate.map((id) => ctx.db.get(ownerRows.get(id).conversation_id))), false);

  const pinTake = spend(budget, Math.floor(budget.left / Math.max(1, memberIds.length) / 4));
  const pins = await Promise.all(memberIds.map((memberId) => {
    const n = Math.min(INBOX_PINNED_CAP + 1, pinTake);
    budget.left -= n;
    return n === 0 ? Promise.resolve([] as any[]) : ctx.db
      .query("conversations")
      .withIndex("by_user_pinned", (q: any) => q.eq("user_id", memberId).gt("inbox_pinned_at", 0))
      .order("desc")
      .take(n)
      .then((rows: any[]) => {
        budget.left += n - rows.length;
        if (rows.length === n) truncated.add("pinned");
        return rows.slice(0, INBOX_PINNED_CAP);
      });
  }));
  for (const rows of pins) admit(rows, false);

  const cursors = memberIds.flatMap((memberId) => ([undefined, false] as const).map((isSubagent) => plainCursor(ctx, memberId, isSubagent, cutoff)));
  const firstShare = Math.floor(budget.left / Math.max(1, cursors.length));
  for (const rows of await Promise.all(cursors.map((c) => c.take(budget, firstShare)))) admit(rows, true);
  const open = cursors.filter((c) => c.open);
  if (open.length > 0) {
    const secondShare = Math.floor(budget.left / open.length);
    for (const rows of await Promise.all(open.map((c) => c.take(budget, secondShare)))) admit(rows, true);
    if (open.some((c) => c.open)) truncated.add("member_rows");
  }
  return { rows: [...out.values()], ownerRows, ownerWindowComplete };
}

async function nestedChildrenOf(ctx: any, parent: any, take: number): Promise<any[]> {
  const pid = String(parent._id);
  const [byParent, bySpawner] = await Promise.all([
    ctx.db.query("conversations").withIndex("by_parent_conversation_id", (q: any) => q.eq("parent_conversation_id", parent._id))
      .order("desc").take(take),
    ctx.db.query("conversations").withIndex("by_spawned_by", (q: any) => q.eq("spawned_by_conversation_id", parent._id))
      .order("desc").take(take),
  ]);
  const seen = new Map<string, any>();
  for (const c of [...byParent, ...bySpawner]) if (c.status === "active" && nestParentIdOf(c) === pid) seen.set(String(c._id), c);
  return [...seen.values()];
}

export async function collectOrgWaiting(
  ctx: any,
  userId: Id<"users">,
  teamId: Id<"teams"> | undefined,
  now: number,
  opts: { scanCap?: number } = {},
): Promise<{ workspace: string; rows: OrgWaitingRow[]; sessions: any[]; truncated: OrgWaitingTruncation[] }> {
  const truncated = new Set<OrgWaitingTruncation>();
  const workspace = workspaceKey(teamId ? { type: "team", teamId } : { type: "personal", userId });
  const [teamFilter, hidden] = await Promise.all([
    teamId ? createTeamFeedFilter(ctx, teamId) : Promise.resolve(null),
    viewerHiddenConversationIds(ctx, userId),
  ]);
  const memberIds: Id<"users">[] = teamFilter ? teamFilter.memberships.map((m) => m.user_id) : [userId];
  const members = new Set(memberIds.map(String));
  const me = String(userId);
  const scan = await scanWorkspaceCandidates(ctx, userId, memberIds, teamId, now, truncated, opts.scanCap);
  const ownerRowOf = (c: any): Promise<any | null> => {
    const held = scan.ownerRows.get(String(c._id));
    return held || scan.ownerWindowComplete ? Promise.resolve(held ?? null) : sessionOwnerRow(ctx, c._id, userId);
  };
  const readable = scan.rows.filter((c) => {
    if (!shouldShowInInbox(c) || c.inbox_dismissed_at || c.inbox_stashed_at) return false;
    if (String(c.user_id) === me) return true;
    if (scan.ownerRows.has(String(c._id))) return true;
    if (!members.has(String(c.user_id)) || hidden.has(String(c._id))) return false;
    return !!teamFilter && teamFilter.isVisible(c);
  });

  const states = await classifyWorkStates(ctx, userId, readable, new Map(), now);
  let waiting = readable.filter((c) => states.get(String(c._id)) === "needs_input");
  waiting.sort((a, b) => b.updated_at - a.updated_at || String(a._id).localeCompare(String(b._id)));
  if (waiting.length > WAITING_ROW_CAP) {
    truncated.add("waiting");
    waiting = waiting.slice(0, WAITING_ROW_CAP);
  }

  const childTake = Math.min(CHILD_PROBE_CAP, Math.floor(CHILD_PROBE_BUDGET / Math.max(1, 2 * waiting.length)));
  const kidsByParent = new Map<string, any[]>();
  await Promise.all(waiting.map(async (c) => {
    const kids = await nestedChildrenOf(ctx, c, childTake);
    if (kids.length > 0) kidsByParent.set(String(c._id), kids);
  }));
  if (kidsByParent.size > 0) {
    const parents = waiting.filter((c) => kidsByParent.has(String(c._id)));
    const kids = [...kidsByParent.values()].flat();
    const rolled = await classifyWorkStates(ctx, userId, [...parents, ...kids], kidsByParent, now);
    waiting = waiting.filter((c) => !kidsByParent.has(String(c._id)) || rolled.get(String(c._id)) === "needs_input");
  }

  const getDoc = makeMemoGet(ctx);
  // The team board's rule for a row's children (scanInboxConversations).
  const listed = async (c: any) => !teamFilter || String(c.user_id) === me || teamFilter.isVisible(c) || !!(await ownerRowOf(c));
  const built = await Promise.all(waiting.map(async (c) => {
    const ownerRow = await ownerRowOf(c);
    const redact = !!teamFilter && String(c.user_id) !== me && !ownerRow && !teamFilter.contentVisible(c);
    const [waitsOn, session] = await Promise.all([
      waitsOnOf(ctx, c, getDoc),
      viewerInboxRow(ctx, redact ? { ...c, team_summary_only: true } : c, userId, ownerRow, now, getDoc, listed),
    ]);
    return { row: { _id: c._id, workspace, waits_on: waitsOn } as OrgWaitingRow, session };
  }));
  return {
    workspace,
    rows: built.map((b) => b.row),
    sessions: built.map((b) => b.session),
    truncated: [...truncated].sort(),
  };
}

export const list = query({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    if (args.team_id && !(await isTeamMember(ctx, userId, args.team_id))) return null;
    const now = inboxEpoch(Date.now());
    return { ...(await collectOrgWaiting(ctx, userId, args.team_id, now)), generated_at: now };
  },
});
