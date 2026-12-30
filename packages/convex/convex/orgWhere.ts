// org.where: where one session sits in the organization, for the session
// itself to read (`cast org where`, and the org context injected at session
// start). The work it is bound to, the role that answers for that work by the
// ownership rule (org-staffing.md S26, S35) with the card a role's wake
// carries and the chain above it to a person, the session that spawned it,
// and every other role with what it looks after. An agent cannot send a thing
// to whoever can act on it without seeing who that is.
//
// Folders decide nothing here either: a session bound to no task or plan sits
// under no role, whatever directory it runs in.
import { v } from "convex/values";
import { query } from "./functions";
import type { Id } from "./_generated/dataModel";
import { isWholeWorkspaceRole, ownerOf, roleManagers } from "@codecast/shared/contracts/orgLead";
import type { OrgChatRoom, OrgSeatHow, OrgWhere } from "@codecast/shared/contracts/orgWhere";
import { getAuthenticatedUserId } from "./pendingMessages";
import { computeOrgRoles, requireWorkspaceCaller } from "./org";
import { roleCardOf } from "./lib/roleRouteUp";
import { sessionWork } from "./lib/orgOwnership";
import { findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { accessJudgeFor, activeTeamMembershipFor, canAccessConversation } from "./lib/access";
import { namerFor } from "./lib/personNaming";
import { computeProjectContext, sessionProject } from "./projectContext";
import { teamHasFeature } from "./lib/teamFeatureGuard";
import { teamRooms } from "./chatAccess";
import { prioritiesOn } from "./lib/priorityPassSchedule";
import { resolveTeamForPath, type DirectoryMapping } from "./privacy";
import { prioritiesContextFor } from "./lib/prioritiesContext";
import { talkContextOf } from "./lib/cleanChat";
import { priorityOfOwnSession } from "./lib/prioritySessionRow";
import { settledTitle } from "./assistant/backfills";

type Ref = OrgWhere["work"]["task"];

export const where = query({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")), session: v.optional(v.string()), cwd: v.optional(v.string()) },
  handler: async (ctx, args): Promise<OrgWhere | null> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const conv: any = args.session
      ? await findConversationByAnyRefWhere(ctx, args.session, (c: any) => String(c.user_id) === String(userId))
      : null;
    const teamId = await orgWhereTeam(ctx, userId, args, conv);
    if (!(await requireWorkspaceCaller(ctx, args.api_token, teamId))) return null;
    return computeOrgWhere(ctx, userId, teamId, conv);
  },
});

/**
 * The org a read is about: the team named, else the session's own workspace, which its folder decided, whichever team
 * the person is looking at. A session with no team is personal, and so is one in an unmapped folder that has not
 * synced yet (`cwd`, sent at its start). Only a read from outside any session follows the person's active team.
 */
export async function orgWhereTeam(ctx: { db: any }, userId: Id<"users">, args: { team_id?: Id<"teams">; cwd?: string }, conv: { team_id?: Id<"teams"> } | null): Promise<Id<"teams"> | undefined> {
  if (args.team_id) return args.team_id;
  if (conv) return conv.team_id;
  if (!args.cwd) return (await activeTeamMembershipFor(ctx, userId))?.teamId;
  const mappings = await ctx.db.query("directory_team_mappings").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  return resolveTeamForPath(mappings as DirectoryMapping[], args.cwd, undefined).teamId;
}

/** The reading behind org.where, for a caller already let into the workspace. */
export async function computeOrgWhere(ctx: { db: any }, userId: Id<"users">, teamId: Id<"teams"> | undefined, conv: any): Promise<OrgWhere | null> {
  const org = await computeOrgRoles(ctx, userId, teamId, Date.now());
  const roles: any[] = org.roles.filter((r: any) => r.status !== "retired");
  const work = conv ? await sessionWork(ctx, conv) : {};
  const bound = !!(work.project_id || work.plan_id);
  // The project the session works in, read exactly as forSession reads it
  // (projectContext.sessionProject). A workspace with no roles still hands a
  // session in a project its project (SP6).
  const project: any = await sessionProject(ctx, userId, conv);
  const project_context = await computeProjectContext(ctx, userId, project, conv);
  const byId = new Map(roles.map((r) => [String(r._id), r]));

  // The session may be bound to work its person can no longer open, and started by a session never shared with them:
  // each is named only when they may open it.
  const mayRead = await accessJudgeFor(ctx, userId);
  const readable = async (table: "tasks" | "plans", id: any) => {
    const row: any = id ? await ctx.db.get(id) : null;
    return row && (await mayRead(table, row)) ? row : null;
  };
  const [task, plan]: any[] = await Promise.all([readable("tasks", conv?.active_task_id), readable("plans", work.plan_id)]);

  let how: OrgSeatHow = "none";
  let seatRoles: any[] = [];
  const standing = conv?.standing_role_id && byId.get(String(conv.standing_role_id));
  const filed = conv?.org_role_id && byId.get(String(conv.org_role_id));
  if (standing) { how = "standing"; seatRoles = [standing]; }
  else if (filed) { how = "filed"; seatRoles = [filed]; }
  // A priority's own session answers to its owner, whatever team plan it binds (holdChangeFor keeps it the same way).
  else if (bound && !(await priorityOfOwnSession(ctx, conv))) {
    const owner = ownerOf(work, roles);
    if (owner.kind === "owner") { how = "owner"; seatRoles = [owner.role]; }
    else if (owner.kind === "watchers") { how = "shared"; seatRoles = owner.roles; }
  }

  const reportsToName = async (to: any): Promise<string> => {
    if (to?.kind === "role") { const r = byId.get(String(to.role_id)); return r ? `@${r.handle}` : ""; }
    if (to?.kind === "user") return namerFor(ctx, userId).name(await ctx.db.get(to.user_id));
    return "";
  };
  // Everyone a role reports to, all equal (org-people.md P3), in one name.
  const managersName = async (role: any): Promise<string> =>
    (await Promise.all(roleManagers(role).map(reportsToName))).filter(Boolean).join(" and ");
  // The chain follows the drawn line up; each step names every manager there.
  const chain: string[] = [];
  if (seatRoles.length === 1) {
    const seen = new Set<string>();
    let at = seatRoles[0];
    while (at && !seen.has(String(at._id))) {
      seen.add(String(at._id));
      const name = await managersName(at);
      if (name) chain.push(name);
      at = at.reports_to?.kind === "role" ? byId.get(String(at.reports_to.role_id)) : null;
    }
  }

  const parent: any = conv?.parent_conversation_id ? await ctx.db.get(conv.parent_conversation_id) : null;
  const lead: any = parent && (await canAccessConversation(ctx, userId, parent)) ? parent : null;
  const person: any = conv ? await ctx.db.get(conv.owner_user_id ?? conv.user_id) : null;
  const ref = (row: any): Ref => (row ? { short_id: row.short_id ?? null, title: row.title ?? "" } : null);
  const seatIds = new Set(seatRoles.map((r) => String(r._id)));
  const chat = await chatRoomsFor(ctx, teamId, conv, seatRoles.length === 1 ? seatRoles[0] : null);
  // Where the session's `cast priorities create` writes (its team, as `cast task create` files), else the workspace asked about.
  const filesIn = conv ? conv.team_id : teamId;
  const priorities = await prioritiesOn(ctx, filesIn ? `team:${filesIn}` : `user:${conv?.user_id ?? userId}`);
  const talk_context = await talkContextOf(ctx, conv);
  if (!roles.length && !project_context && !chat && !priorities && !talk_context) return null;
  // The <priorities> text, built for the session's owner (the caller when there is no session), never anyone else.
  const owner: Id<"users"> = conv ? (conv.owner_user_id ?? conv.user_id) : userId;
  const context = priorities ? await prioritiesContextFor(ctx, userId, owner, filesIn ? `team:${filesIn}` : `user:${owner}`) : null;

  return {
    workspace: org.workspace,
    ...(talk_context ? { talk_context } : {}),
    // Agents read this as instructions: a brief's cut opening ("call neither X nor Y", its end lost) forbade more than the brief did.
    session: conv
      ? { short_id: conv.short_id ?? null, title: settledTitle(conv), person: person ? await namerFor(ctx, userId).name(person) : null, lead: lead ? { short_id: lead.short_id ?? null, title: settledTitle(lead) } : null }
      : null,
    work: { task: ref(task), plan: ref(plan), project: ref(project) },
    seat: { how, handles: seatRoles.map((r) => r.handle) },
    card: seatRoles.length === 1 ? await roleCardOf(ctx, seatRoles[0]._id, userId) : null,
    chain,
    roles: await Promise.all(roles.map(async (r) => ({
      handle: r.handle,
      name: r.name,
      reports_to: await managersName(r),
      scope: [...r.scope_names.projects, ...r.scope_names.plans].map((s: any) => s.title).filter(Boolean),
      whole_workspace: isWholeWorkspaceRole(r),
      seat: seatIds.has(String(r._id)),
    }))),
    people: org.people.map((p: any) => ({
      name: p.name, handle: p.handle, role: p.role, is_me: p.is_me,
      ...(p.title ? { title: p.title } : {}),
      ...(p.focus ? { focus: p.focus } : {}),
      ...(p.labels?.length ? { labels: p.labels } : {}),
      ...(p.managers?.length ? { reports_to: p.managers.map((m: any) => m.kind === "role"
        ? (byId.get(String(m.role_id)) ? `@${byId.get(String(m.role_id)).handle}` : "a role")
        : org.people.find((x: any) => String(x.user_id) === String(m.user_id))?.name ?? "a teammate").join(", ") } : {}),
    })),
    project_context,
    chat,
    ...(priorities ? { priorities } : {}),
    ...(context ? { priorities_context: context.text, ...(context.for_other ? { priorities_context_for_other: true } : {}) } : {}),
  };
}

const CHAT_ROOMS_MAX = 6;

/** The team chat rooms that touch this session: the team's default rooms, the
 *  rooms it sits in as a member, and the rooms its role follows or sits in.
 *  Null when the team has chat off; the whole picture stays a few names. */
async function chatRoomsFor(ctx: { db: any }, teamId: Id<"teams"> | undefined, conv: any, seat: any): Promise<OrgWhere["chat"]> {
  if (!teamId || !(await teamHasFeature(ctx, teamId, "chat"))) return null;
  const why = new Map<string, OrgChatRoom["why"]>();
  const add = (id: unknown, w: OrgChatRoom["why"]) => { if (id && !why.has(String(id))) why.set(String(id), w); };
  if (conv) {
    for (const row of await ctx.db.query("chat_channel_agents").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv._id)).take(20)) add(row.channel_id, "member");
  }
  if (seat) {
    for (const row of await ctx.db.query("chat_channel_agents").withIndex("by_role", (q: any) => q.eq("role_id", seat._id)).take(20)) add(row.channel_id, "role");
    for (const id of seat.follow_channel_ids ?? []) add(id, "role");
  }
  const team: any[] = await teamRooms(ctx, teamId, 200);
  for (const c of team) if (c.is_default) add(c._id, "default");
  const rooms: OrgChatRoom[] = [];
  for (const [id, w] of why) {
    const c: any = await ctx.db.get(id as Id<"chat_channels">);
    if (!c || c.archived_at || String(c.team_id) !== String(teamId)) continue;
    const link: any = await ctx.db.query("slack_channel_links").withIndex("by_chat_channel", (q: any) => q.eq("chat_channel_id", c._id)).first();
    rooms.push({
      name: c.kind === "dm" ? "" : c.name,
      own: c.kind === "dm",
      why: w,
      slack: !!link && link.kind !== "dm" && link.direction !== "slack_to_codecast",
    });
    if (rooms.length >= CHAT_ROOMS_MAX) break;
  }
  return { rooms, handle: conv?.short_id ?? null };
}
