// Sharing decisions out by area (contracts/decisionAreas): the fallback for a
// decision the org chart does not route and no person of its own answers. A
// decision that climbs a reporting line (its session is or works under a
// role) goes to the person that line ends at, never to an area. A session a
// person owns asks that person: they started the work and hold its context,
// so nobody else can answer it cold (ownPersonAnswers). At ask time any other
// unaddressed decision's project picks the members covering it: its task's
// project, else its session's. The member with the
// fewest decisions waiting in their queue owns it; a tie goes to whoever was
// given one longest ago (both read from decision_inbox, memberLoad); members who are unavailable (away, or off on
// their working days), who take no decisions, and bots are skipped.
// No match leaves the ask on the chain it always had (sessionDecisions
// routeFor). A decision asked of named people (--to), a protected category,
// a hosted assistant's question and a trial's keep their own rules.
//
// askCore calls routeByArea once; the owner it names becomes the decision's
// one person asked, and is told through noticeAreaOwner. With no area owner,
// coverPeople gives a card whose first person is unavailable to their cover,
// only when the team may read it already, and keeps everyone asked. A member
// with no zone of their own reads in the team's (lib/teamDay teamTimezone).
import type { Doc, Id } from "./_generated/dataModel";
import { isHostedAgentType } from "@codecast/shared/contracts";
import { areaPool, coverFor, pickAreaOwner, takesDecisions, type AreaMember, type CoverMember } from "@codecast/shared/contracts/decisionAreas";
import { isProtectedCategory } from "./lib/decisionCategory";
import { sessionWork, taskWork } from "./lib/orgOwnership";
import { humanStarterUser, listSessionOwnerIds } from "./sessionOwners";
import { emitNotification } from "./notificationRouter";
import { teamVisibleConvTeam } from "./privacy";
import { scheduleAreasCard } from "./decisionAreas";
import { teamTimezone } from "./lib/teamDay";

type Ctx = { db: any; scheduler?: any };

/** How many of one person's queued decisions the rotation counts; past this, they are simply busy. */
const OPEN_COUNT_CAP = 500;

export type AreaMemberRow = AreaMember;

function zoneOf(ctx: Ctx, teamId: Id<"teams">): (user: Doc<"users">) => Promise<string> {
  let team: Promise<string> | undefined;
  return (user) => (user.timezone ? Promise.resolve(user.timezone) : (team ??= teamTimezone(ctx, teamId)));
}

/** The team's members who have areas, as the rotation reads them (their load is read later, for a pool only). */
export async function teamAreaMembers(ctx: Ctx, teamId: Id<"teams">): Promise<AreaMemberRow[]> {
  const memberships: Doc<"team_memberships">[] = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect();
  const out: AreaMemberRow[] = [];
  const zone = zoneOf(ctx, teamId);
  for (const m of memberships) {
    if (!m.focus_project_ids?.length) continue;
    const user: Doc<"users"> | null = await ctx.db.get(m.user_id);
    if (!user) continue;
    out.push({
      user_id: String(m.user_id),
      project_ids: m.focus_project_ids.map(String),
      takes_decisions: takesDecisions(m),
      away: user.status === "away",
      bot: !!user.is_bot,
      ...(m.working_days?.length ? { working_days: m.working_days } : {}),
      ...(m.working_days?.length ? { timezone: await zone(user) } : {}),
      open: 0,
    });
  }
  return out;
}

/**
 * A person's load, read from their queue rows (decision_inbox, ~100 bytes
 * each), never from the decisions themselves: how many wait on them now, and
 * when they were last given one (their newest queue row, open or handled).
 * Nothing is written for the rotation, so routing a decision re-runs no query
 * that reads memberships.
 */
export async function memberLoad(ctx: Ctx, userId: string): Promise<{ open: number; assigned_at?: number }> {
  const pending: Array<{ created_at: number }> = await ctx.db.query("decision_inbox").withIndex("by_user_status", (q: any) => q.eq("user_id", userId).eq("status", "pending")).order("desc").take(OPEN_COUNT_CAP);
  const done: { created_at: number } | null = await ctx.db.query("decision_inbox").withIndex("by_user_status_at", (q: any) => q.eq("user_id", userId).eq("status", "done")).order("desc").first();
  const newest = Math.max(0, ...pending.map((r) => r.created_at), done?.created_at ?? 0);
  return { open: pending.length, ...(newest ? { assigned_at: newest } : {}) };
}

/** Fills each member's load in place. */
export async function readLoads(ctx: Ctx, members: AreaMemberRow[]): Promise<void> {
  for (const m of members) Object.assign(m, await memberLoad(ctx, m.user_id));
}

/** The projects a decision is about: its task's, else its session's work. */
export async function areaProjectsOf(ctx: Ctx, a: { task?: any; conversation?: any }): Promise<string[]> {
  if (a.task) {
    const work = await taskWork(ctx, a.task);
    if (work.project_id) return [String(work.project_id)];
  }
  const work = a.conversation ? await sessionWork(ctx, a.conversation) : {};
  return work.project_id ? [String(work.project_id)] : [];
}

/**
 * Whether the team may read the decision already: its session is shared
 * with the team, or it is a run's decision about the team's problem
 * (lib/decisionAccess userMayRead). Being given a decision lets its new owner
 * read it, so a private session's question is never shared out.
 */
export function teamReadsDecision(conversation: any, task: any, workflowRunId: unknown, teamId: Id<"teams">): boolean {
  if (String(teamVisibleConvTeam(conversation) ?? "") === String(teamId)) return true;
  return !!workflowRunId && task?.workspace === `team:${teamId}`;
}

/**
 * Whether the session's own person answers its questions: someone owns it as
 * a person (its owner rows, else its human starter, unless a team owns it),
 * and they are a member of the team who takes decisions and is not away. A
 * team's session, an agent's, or one whose person is away is shared out.
 */
export async function ownPersonAnswers(ctx: Ctx, conversation: any, teamId: Id<"teams">): Promise<boolean> {
  const owners = await listSessionOwnerIds(ctx, conversation._id);
  const implicit = conversation.team_owner_team_id ? null : conversation.owner_user_id ?? (await humanStarterUser(ctx, conversation))?._id;
  for (const id of owners.length ? owners : implicit ? [implicit] : []) {
    const user: Doc<"users"> | null = await ctx.db.get(id);
    if (!user || user.is_bot || user.status === "away") continue;
    const m = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", id).eq("team_id", teamId)).first();
    if (m && takesDecisions(m)) return true;
  }
  return false;
}

export type AreaRouteArgs = {
  conversation: any;
  task: any;
  category: string;
  team_id: Id<"teams"> | undefined;
  /** Asked of named people (--to). */
  addressed: boolean;
  /** A trial's decision (routeFor's trial). */
  trial: string | null;
  /** The asking session is a role's seat or works under one, or the decision climbs a ladder: the org chart routes it, not areas. */
  charted: boolean;
  workflow_run_id?: unknown;
  /** A re-ask keeps its owner while they still cover its project. */
  keep?: Id<"users">;
  now: number;
  preview?: boolean;
};

/**
 * The person an unaddressed decision off the org chart is shared out to, or
 * null to leave it on the chain it always had. A workspace with no areas set yet asks its
 * admins who decides for which areas (decisionAreas.scheduleAreasCard) instead.
 */
export async function routeByArea(ctx: Ctx, a: AreaRouteArgs): Promise<Id<"users"> | null> {
  if (!a.team_id || a.charted || a.addressed || a.trial || isHostedAgentType(a.conversation.agent_type) || isProtectedCategory(a.category)) return null;
  if (!teamReadsDecision(a.conversation, a.task, a.workflow_run_id, a.team_id)) return null;
  if (await ownPersonAnswers(ctx, a.conversation, a.team_id)) return null;
  const members = await teamAreaMembers(ctx, a.team_id);
  if (members.length === 0) {
    if (!a.preview) await scheduleAreasCard(ctx, a.team_id, a.conversation._id, a.now);
    return null;
  }
  const pool = areaPool(members, await areaProjectsOf(ctx, a), a.now);
  if (pool.length === 0) return null;
  const kept = a.keep ? pool.find((m) => m.user_id === String(a.keep)) : undefined;
  if (kept) return a.keep!;
  await readLoads(ctx, pool);
  return pickAreaOwner(pool)!.user_id as Id<"users">;
}

/**
 * An open card moving again (a re-ask, a reroute): whether a queue held it,
 * whether it now belongs to a teammate's area owner, and that owner when new to
 * its queue. Such an owner is told through noticeAreaOwner, under their area
 * switch, never by the queue's Decisions ring, as at a first ask.
 */
export async function areaHandoff(ctx: Ctx, decisionId: Id<"session_decisions">, areaOwner: Id<"users"> | null, askerUser: Id<"users">): Promise<{ queued: boolean; byArea: boolean; newOwner?: Id<"users"> }> {
  const inQueue = (await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", decisionId)).collect()).map((r: any) => String(r.user_id));
  const byArea = !!areaOwner && String(areaOwner) !== String(askerUser);
  return { queued: inQueue.length > 0, byArea, ...(byArea && !inQueue.includes(String(areaOwner)) ? { newOwner: areaOwner! } : {}) };
}

type SharedDecision = { _id: Id<"session_decisions">; question: string; short_id?: string; conversation_id: Id<"conversations">; task_id?: Id<"tasks"> };

/** The title of the project a decision was shared out by, so its notice says why it reached this person. */
async function areaTitleOf(ctx: Ctx, d: SharedDecision): Promise<string | null> {
  const task = d.task_id ? await ctx.db.get(d.task_id) : null;
  const conversation = await ctx.db.get(d.conversation_id);
  const [projectId] = await areaProjectsOf(ctx, { task, conversation });
  const project = projectId ? await ctx.db.get(projectId as Id<"projects">) : null;
  return project?.title ?? null;
}

export async function coverMembers(ctx: Ctx, teamId: Id<"teams">): Promise<CoverMember[]> {
  const memberships: Doc<"team_memberships">[] = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect();
  const out: CoverMember[] = [];
  const zone = zoneOf(ctx, teamId);
  for (const m of memberships) {
    const user: Doc<"users"> | null = await ctx.db.get(m.user_id);
    if (!user) continue;
    out.push({
      user_id: String(m.user_id),
      role: m.role,
      away: user.status === "away",
      bot: !!user.is_bot,
      working_days: m.working_days,
      ...(m.working_days?.length ? { timezone: await zone(user) } : {}),
      manager_id: m.reports_to_user_id ? String(m.reports_to_user_id) : null,
    });
  }
  return out;
}

export type CoverArgs = Pick<AreaRouteArgs, "conversation" | "task" | "category" | "team_id" | "addressed" | "trial" | "workflow_run_id" | "now">;

export async function coverPeople(ctx: Ctx, people: Id<"users">[], a: CoverArgs): Promise<{ people: Id<"users">[]; covering_for?: Id<"users"> }> {
  if (!a.team_id || a.addressed || a.trial === "owner" || isHostedAgentType(a.conversation.agent_type) || isProtectedCategory(a.category) || people.length === 0) return { people };
  if (!teamReadsDecision(a.conversation, a.task, a.workflow_run_id, a.team_id)) return { people };
  const covered = coverFor(people.map(String), await coverMembers(ctx, a.team_id), a.now);
  return { people: covered.people as Id<"users">[], ...(covered.covering_for ? { covering_for: covered.covering_for as Id<"users"> } : {}) };
}

/** Tells the people decisions were shared out to: one notice each, never the person whose session asked. */
export async function noticeAreaOwner(
  ctx: Ctx,
  to: Id<"users">,
  d: SharedDecision,
  actor: Id<"users"> | undefined,
  count = 1,
): Promise<void> {
  const question = d.question.length > 120 ? `${d.question.slice(0, 117)}...` : d.question;
  const area = count > 1 ? null : await areaTitleOf(ctx, d);
  const single = area ? `asked "${question}", in ${area}, one of your areas` : `asked "${question}", in your areas`;
  await emitNotification(ctx as any, {
    event_type: "decision_assigned",
    ...(actor ? { actor_user_id: actor } : {}),
    entity_type: "conversation",
    entity_id: String(d.conversation_id),
    conversation_id: d.conversation_id,
    decision_id: String(d._id),
    message: count > 1 ? `shared ${count} decisions in your areas with you, first "${question}"` : single,
    link: count > 1 ? "/decisions" : d.short_id ? `/decisions/${d.short_id}` : "/decisions",
    recipient_ids: [to],
  });
}
