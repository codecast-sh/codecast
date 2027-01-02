// Handing an open decision to someone else, and taking it back.
//
// Pass: a person gives the decision to a teammate (it leaves the current
// people's queues and enters theirs; on a card that can Ship, a reader who did
// not hold it only joins them) or to a role (the role is woken on it and
// may answer it; its people keep the card, held by the role). A note rides on
// `passed_to` and reaches the teammate as a notification.
//
// Escalate: a person sends the decision up, to the owner's manager
// (team_memberships.reports_to_user_id), else the workspace's admins, with a
// note they must write. The row is flagged `escalated` (who, why, when, to
// whom), so it sorts first in the queues of the people it went to. A later
// pass clears the flag: the decision has a deliberately chosen owner again.
//
// Both leave an entry in the decision's thread (decisionThread.ts): who
// handed it to whom, with the note.
//
// Unassign: a pass or an escalation taken back; the decision returns to the
// people it was asked of before the first hand-off.
//
// The cores return a refusal; the CLI prints it, and dispatch (the web's
// passDecision / escalateDecision / unassignDecision) throws it, so the
// client takes its paint back and says why.
//
// Party: whom the web's pass picker offers for a card from a workspace other
// than the one the viewer has open. A card can be triaged from any workspace,
// and only its own team's people can take it (passCore refuses the rest).
import { emailFor, personNamer, publicPersonName, teamViewer } from "./lib/personNaming";
import { mutation, query } from "./functions";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import { isTeamMember } from "./privacy";
import { isHostedAgentType } from "@codecast/shared/contracts";
import { escalationTargetIds } from "@codecast/shared/contracts/decisionEscalation";
import type { Doc, Id } from "./_generated/dataModel";
import { emitNotification } from "./notificationRouter";
import { userCanAccessRole } from "./lib/orgAccess";
import { answerOwners, askedAfter, canShip, findDecision, markedHops, mayHandOn, userMayRead } from "./lib/decisionAccess";
import { heldToAnswer } from "./lib/stackAuthority";
import { resolveAskedPeople } from "./lib/decisionAudience";
import { recordHandoffEntry } from "./decisionThread";
import { approvalHandoffRefusal } from "./lib/changeApprovalRows";
import { isPriorityCard, PRIORITY_CARD_HANDOFF_REFUSED } from "./lib/priorityCardAccess";
import { managersMap, type OrgParty } from "./orgPeople";
import { peopleAboveRole } from "@codecast/shared/contracts/orgLead";
import { tellRole } from "./pendingMessages";
import { workspaceHasFeature } from "./lib/teamFeatureGuard";
import { HOSTED_ANSWER_REFUSED, refreshHolder, rerouteRow, syncDecisionInbox, tellHearingRole } from "./sessionDecisions";

type Ctx = { db: any; scheduler?: any };
type DecisionRow = Doc<"session_decisions">;
export type PassTarget = { kind: "user" | "role"; id: string };

const NOTE_MAX = 2000;
export const ESCALATE_NOTE_REQUIRED = "Say why it goes up: escalating needs a note";

function cleanNote(note: string | undefined): string | undefined {
  const t = note?.trim();
  return t ? t.slice(0, NOTE_MAX) : undefined;
}

// The checks every hand-off shares: the row is open, the caller may read it,
// and a hosted assistant's question stays with its owner. Returns the row and
// the team it belongs to (a line decision's is its problem's when the asking
// session is nobody's team's, a station run on a host).
async function openForHandoff(ctx: Ctx, userId: Id<"users">, decisionId: string): Promise<{ row: DecisionRow; teamId: Id<"teams"> | undefined } | { error: string }> {
  const row: DecisionRow | null = await findDecision(ctx, decisionId);
  if (!row) return { error: "Decision not found" };
  if (row.status !== "pending") return { error: `Decision is already ${row.status}` };
  if (!(await userMayRead(ctx, userId, row))) return { error: "Unauthorized: not your decision" };
  // A priority card stays with its person whoever asks to hand it on (lib/priorityCardAccess, the rule).
  if (isPriorityCard(row)) return { error: PRIORITY_CARD_HANDOFF_REFUSED };
  const conversation = await ctx.db.get(row.conversation_id);
  if (conversation && isHostedAgentType(conversation.agent_type)) return { error: HOSTED_ANSWER_REFUSED };
  // The card's team (lib/decisionTeam.ts), the one whose Decisions page lists it
  // and whose people the web's pass picker offers (handoffPartyCore); a row
  // stamped before that field existed falls back to its session's, then its task's.
  if (row.team_id) return { row, teamId: row.team_id };
  const task = !conversation?.team_id && row.task_id ? await ctx.db.get(row.task_id) : null;
  return { row, teamId: conversation?.team_id ?? task?.team_id };
}

// The people it was asked of before anyone handed it on: taking the hand-off back returns it to them.
// A hand-off by someone who did not hold the card (`byHolder` false) leaves the Ship with everyone it was with until
// then, someone it had been handed to included: they are named apart (`owners`), since taking it back is not to them.
function handedOn(row: DecisionRow, byHolder: boolean): Pick<NonNullable<DecisionRow["passed_to"]>, "from" | "owners"> {
  const from = row.passed_to ? row.passed_to.from : row.asked_user_ids;
  return { ...(from ? { from } : {}), ...(row.passed_to && !byHolder ? { owners: answerOwners(row) } : {}) };
}

async function noticeHandoff(ctx: Ctx, row: DecisionRow, type: "decision_passed" | "decision_escalated", by: Id<"users">, to: Id<"users">[], note: string | undefined) {
  const question = row.question.length > 120 ? `${row.question.slice(0, 117)}...` : row.question;
  const verb = type === "decision_escalated" ? "escalated" : "passed you";
  await emitNotification(ctx as any, {
    event_type: type,
    actor_user_id: by,
    entity_type: "conversation",
    entity_id: String(row.conversation_id),
    conversation_id: row.conversation_id,
    decision_id: String(row._id),
    message: note ? `${verb} "${question}": ${note}` : `${verb} "${question}"`,
    ...(row.short_id ? { link: `/decisions/${row.short_id}` } : {}),
    recipient_ids: to,
  });
}

export async function passCore(ctx: Ctx, userId: Id<"users">, decisionId: string, to: PassTarget, rawNote?: string): Promise<{ passed: true } | { error: string }> {
  const open = await openForHandoff(ctx, userId, decisionId);
  if ("error" in open) return open;
  const { row, teamId } = open;
  // A trial's question may be given to a teammate (the team's decision inbox assigns it); it never climbs a role's line.
  if (row.trial && to.kind === "role") return { error: "A trial run's question stays with its trial" };
  const by_holder = await mayHandOn(ctx, userId, row, teamId);
  const alone = row.asked_user_ids?.length === 1 || row.passed_to?.by_holder === false;
  if (row.holder?.kind === to.kind && row.holder.id === to.id && (to.kind === "role" || alone)) {
    // Theirs by a reader's pass alone, or a role's under nothing it can answer by: whoever has the card to give still
    // makes it theirs to answer.
    const gives = by_holder && (to.kind === "role" ? !(await heldToAnswer(ctx, row)) : canShip(row) && !answerOwners(row).some((id) => String(id) === to.id));
    if (!gives) return { error: "It is already theirs" };
  }
  const approvalRefusal = approvalHandoffRefusal(row as any);
  if (approvalRefusal) return { error: approvalRefusal };
  const now = Date.now();
  const note = cleanNote(rawNote);
  const passed_to = { ...to, by: userId, at: now, by_holder, ...handedOn(row, by_holder), ...(note ? { note } : {}) };
  if (to.kind === "user") {
    const target = await ctx.db.get(to.id as Id<"users">);
    if (!target || target.is_bot) return { error: "Pass it to a person or a role" };
    if (String(target._id) !== String(userId) && !(teamId && (await isTeamMember(ctx, target._id, teamId)))) {
      return { error: `${target.name ?? "They"} is not on this decision's team` };
    }
    const asked_user_ids = askedAfter(row, [target._id], by_holder);
    await ctx.db.patch(row._id, { passed_to, escalated: undefined, covering_for: undefined, holder: { kind: "user", id: to.id }, holder_key: `user:${to.id}`, asked_user_ids, ...(row.hops ? { hops: markedHops(row) } : {}), updated_at: now });
    await syncDecisionInbox(ctx, row._id, asked_user_ids, now, true, { announce: false });
    await noticeHandoff(ctx, row, "decision_passed", userId, [target._id], note);
    await recordHandoffEntry(ctx, row, { event: "passed", by: userId, to: { kind: "user", ids: [String(target._id)] }, note, at: now });
    return { passed: true };
  }
  const role = await ctx.db.get(to.id as Id<"org_roles">);
  if (!role || role.status === "retired") return { error: "No such role" };
  if (!(await userCanAccessRole(ctx, userId, role))) return { error: "Unauthorized: not your role" };
  if (role.team_id && teamId && String(role.team_id) !== String(teamId)) return { error: `${role.name} is on another team` };
  const woken = await tellHearingRole(ctx, role, row, now);
  if (woken.length === 0) return { error: `${role.name} has no running session to hear it` };
  // A role such a pass alone brought here is marked, until someone who holds the card hands it over.
  const before = markedHops(row);
  const hops = before.some((h) => String(h.role_id) === String(role._id))
    ? before.map((h) => (by_holder && h.by_reader && String(h.role_id) === String(role._id) ? { ...h, by_reader: undefined } : h))
    : [...before, { role_id: role._id, at: now, ...(by_holder ? {} : { by_reader: true }) }];
  await ctx.db.patch(row._id, { passed_to, escalated: undefined, covering_for: undefined, holder: { kind: "role", id: to.id }, holder_key: `role:${to.id}`, hops, updated_at: now });
  await recordHandoffEntry(ctx, row, { event: "passed", by: userId, to: { kind: "role", ids: [String(role._id)] }, note, at: now });
  return { passed: true };
}

// Who an escalation reaches (org-people.md P3): every one of the owner's
// managers at once, all equal. A person manager gets the card in their queue;
// a role manager is told (escalationRoles) and the person above it gets the
// card, so a person can always answer. No manager: the workspace's admins
// (escalationTargetIds). The owner is escalationOwner's.
export async function escalationTargets(ctx: Ctx, teamId: Id<"teams">, ownerId: Id<"users">, byId?: Id<"users">, org?: TeamOrg): Promise<Id<"users">[]> {
  const { memberships, users, roles } = org ?? (await teamOrg(ctx, teamId));
  const members = [];
  for (const m of memberships) {
    const u = users.get(String(m.user_id));
    if (u) members.push({ user_id: String(m.user_id), role: m.role, is_bot: !!u.is_bot });
  }
  const managerIds: string[] = [];
  for (const p of escalationManagers({ memberships, users, roles }, ownerId)) {
    for (const id of p.kind === "user" ? [String(p.user_id)] : peopleAboveRole(roles, p.role_id)) {
      if (!managerIds.includes(id)) managerIds.push(id);
    }
  }
  return escalationTargetIds(String(ownerId), managerIds, members, byId ? String(byId) : undefined) as Id<"users">[];
}

// Whose managers an escalation climbs to: the person holding the card, else the caller. The web and the phone work out the
// same person by themselves (web hooks/useHandoffParty, the store's escalateDecision), so a panel names whom the note reaches.
const escalationOwner = (row: DecisionRow, userId: Id<"users">) => (row.holder?.kind === "user" ? row.holder.id : userId) as Id<"users">;

// A team's people and roles, read once for an escalation and its panel.
type TeamOrg = { memberships: any[]; users: Map<string, any>; roles: any[] };
async function teamOrg(ctx: Ctx, teamId: Id<"teams">): Promise<TeamOrg> {
  const memberships: any[] = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect();
  const users = new Map<string, any>();
  for (const m of memberships) {
    const u = await ctx.db.get(m.user_id);
    if (u) users.set(String(m.user_id), u);
  }
  const roles: any[] = await ctx.db.query("org_roles").withIndex("by_team", (q: any) => q.eq("team_id", teamId)).collect();
  return { memberships, users, roles };
}

function escalationManagers(org: TeamOrg, ownerId: Id<"users">): OrgParty[] {
  return managersMap(org.memberships, new Set(org.roles.filter((r) => r.status !== "retired").map((r) => String(r._id))), org.roles).get(String(ownerId)) ?? [];
}

// The role an escalation is handed to first: the owner's one manager when that
// is a role, not already holding the card (a role that handed it up sends it on
// to the people above), with a standing session to hear it. escalateCore passes
// it there; the pass can still fall through (its runner machine away), and the
// card then shows where it went. The standing check is reachableRole's short of
// loading the standing conversation, which moves at streaming rate and would
// re-run the web's pass panel query (handoffPartyCore) on every streamed token.
async function escalationRole(ctx: Ctx, managers: OrgParty[], holder: DecisionRow["holder"]): Promise<any | null> {
  const sole = managers.length === 1 && managers[0].kind === "role" ? managers[0].role_id : null;
  if (!sole || (holder?.kind === "role" && String(holder.id) === String(sole))) return null;
  const role: any = await ctx.db.get(sole);
  if (!role || role.status === "retired" || !role.anchor_id) return null;
  if (!(await workspaceHasFeature(ctx as any, { team_id: role.team_id, user_id: role.scope_user_id }, "org"))) return null;
  const anchor: any = await ctx.db.get(role.anchor_id);
  return anchor?.conversation_id && anchor.status !== "decommissioned" ? role : null;
}


export async function escalateCore(ctx: Ctx, userId: Id<"users">, decisionId: string, rawNote: string | undefined): Promise<{ escalated: true; to: Id<"users">[]; roles?: Array<{ id: Id<"org_roles">; handle: string }> } | { error: string }> {
  const note = cleanNote(rawNote);
  if (!note) return { error: ESCALATE_NOTE_REQUIRED };
  const open = await openForHandoff(ctx, userId, decisionId);
  if ("error" in open) return open;
  const { row, teamId } = open;
  if (!teamId) return { error: "A personal session's decision has no one above it to escalate to" };
  const ownerId = escalationOwner(row, userId);
  const approvalRefusal = approvalHandoffRefusal(row as any);
  if (approvalRefusal) return { error: approvalRefusal };
  // A person whose one manager is a role escalates to that role: it is
  // passed to the role's thread with the note, and the role answers or hands
  // it up its chain. A role with no running session to hear it falls through
  // to the person above the role.
  const org = await teamOrg(ctx, teamId);
  const managers = escalationManagers(org, ownerId);
  const first = await escalationRole(ctx, managers, row.holder);
  if (first) {
    const passed = await passCore(ctx, userId, decisionId, { kind: "role", id: String(first._id) }, note);
    if ("passed" in passed) return { escalated: true, to: [], roles: [{ id: first._id, handle: first.handle }] };
  }
  const to = await escalationTargets(ctx, teamId, ownerId, userId, org);
  if (to.length === 0) return { error: String(ownerId) === String(userId) ? "Nobody is above you: no manager and no other admin in this workspace" : "Nobody else is above the owner: take it yourself instead" };
  const now = Date.now();
  // The server picks whom it climbs to from the owner, so it counts as the owner's own hand-off when the card is theirs to give.
  const by_holder = answerOwners(row).some((id) => String(id) === String(ownerId)) || (await mayHandOn(ctx, userId, row, teamId));
  // A pass to the first of them, so ownership moves and re-asks keep it where it was sent; the others share the card.
  const passed_to = { kind: "user" as const, id: String(to[0]), by: userId, at: now, note, by_holder, ...handedOn(row, by_holder) };
  const asked_user_ids = askedAfter(row, to, by_holder);
  await ctx.db.patch(row._id, {
    passed_to,
    escalated: { by: userId, at: now, note, to },
    covering_for: undefined,
    holder: { kind: "user", id: String(to[0]) },
    holder_key: `user:${to[0]}`,
    asked_user_ids,
    ...(row.hops ? { hops: markedHops(row) } : {}),
    updated_at: now,
  });
  await syncDecisionInbox(ctx, row._id, asked_user_ids, now, true, { announce: false });
  await noticeHandoff(ctx, row, "decision_escalated", userId, to, note);
  await recordHandoffEntry(ctx, row, { event: "escalated", by: userId, to: { kind: "user", ids: to.map(String) }, note, at: now });
  // Each role among several equal managers hears it and may recommend; the
  // people above them hold the card (escalationTargets).
  const roles: Array<{ id: Id<"org_roles">; handle: string }> = [];
  for (const p of managers.length === 1 ? [] : managers) {
    if (p.kind !== "role") continue;
    const role: any = await ctx.db.get(p.role_id);
    const told = await tellRole(ctx, p.role_id, { content: `A person who reports to you escalated ${row.short_id ?? "a decision"}: "${row.question.split("\n")[0].slice(0, 160)}". Their note: ${note}. Read it with cast decide show ${row.short_id ?? ""}; recommend with cast decide recommend. The first answer settles it.`, from_conversation_id: row.conversation_id });
    if (told && role) roles.push({ id: p.role_id, handle: role.handle });
  }
  return { escalated: true, to, ...(roles.length ? { roles } : {}) };
}

// A person takes back a pass or an escalation: the decision returns to the
// people it was asked of, or (a pass from before it recorded them) is routed
// as its asking session would route it now.
export async function unassignCore(ctx: Ctx, userId: Id<"users">, decisionId: string): Promise<{ unassigned: true } | { error: string }> {
  const row: DecisionRow | null = await findDecision(ctx, decisionId);
  if (!row) return { error: "Decision not found" };
  if (row.status !== "pending") return { error: `Decision is already ${row.status}` };
  if (!(await userMayRead(ctx, userId, row))) return { error: "Unauthorized: not your decision" };
  if (!row.passed_to) return { unassigned: true };
  const now = Date.now();
  const from = row.passed_to.from;
  await ctx.db.patch(row._id, { passed_to: undefined, escalated: undefined, ...(row.hops ? { hops: markedHops(row) } : {}), updated_at: now });
  if (from) {
    // Back to the people it was asked of; a trial owner's question (no ladder) goes back to nobody's queue.
    await ctx.db.patch(row._id, { asked_user_ids: from });
    // Taking a pass back is the person's own act, and the card was theirs before: nobody's phone rings for it.
    await syncDecisionInbox(ctx, row._id, from, now, !(row.trial && !row.hops?.length), { announce: false });
    const fresh = await ctx.db.get(row._id);
    if (fresh) await refreshHolder(ctx, fresh, now);
    return { unassigned: true };
  }
  const conversation = await ctx.db.get(row.conversation_id);
  if (!conversation) return { error: "The session that asked is gone" };
  const fresh = await ctx.db.get(row._id);
  if (fresh) await rerouteRow(ctx, conversation, fresh, now);
  return { unassigned: true };
}

export type HandoffPerson = { _id: string; name: string | null; email: string | null; image: string | null; github_avatar_url: string | null; github_username: string | null };
export type HandoffParty = { _id: string; team_id: string | null; people: HandoffPerson[]; escalate_to: string[]; escalate_role: { _id: string; name: string; handle: string } | null };

// The card's team (session_decisions.team_id, as openForHandoff reads it), its
// people and whom Escalate would reach now: the owner's one manager when that
// is a role with a session to hear it (escalateCore passes it there first),
// else the people above them. Gated as every hand-off is (userMayRead), then
// on membership of the card's team. The access check can read the asking
// conversation, which moves at streaming rate, so the web subscribes only
// while a picker is open (useHandoffParty).
export async function handoffPartyCore(ctx: Ctx, userId: Id<"users">, decisionId: string): Promise<HandoffParty | null> {
  const row: DecisionRow | null = await findDecision(ctx, decisionId);
  if (!row || row.status !== "pending") return null;
  // Whoever cannot read the card learns nothing of it, its own team's members included (a private session's).
  if (!(await userMayRead(ctx, userId, row))) return null;
  const teamId = row.team_id;
  if (!teamId) return { _id: String(row._id), team_id: null, people: [], escalate_to: [], escalate_role: null };
  if (!(await isTeamMember(ctx, userId, teamId))) return null;
  const org = await teamOrg(ctx, teamId);
  const people: HandoffPerson[] = [];
  const viewer = await teamViewer(ctx, userId, teamId); // a member of the card's team (checked above), and so on its roster
  for (const u of org.users.values()) {
    if (u.is_bot) continue;
    people.push({ _id: String(u._id), name: publicPersonName(u) ?? null, email: emailFor(u, viewer), image: u.image ?? null, github_avatar_url: u.github_avatar_url ?? null, github_username: u.github_username ?? null });
  }
  const owner = escalationOwner(row, userId);
  const escalate_to = (await escalationTargets(ctx, teamId, owner, userId, org)).map(String);
  const role = await escalationRole(ctx, escalationManagers(org, owner), row.holder);
  const escalate_role = role ? { _id: String(role._id), name: role.name, handle: role.handle } : null;
  return { _id: String(row._id), team_id: String(teamId), people, escalate_to, escalate_role };
}

export const handoffParty = query({
  args: { decision_id: v.string() },
  handler: async (ctx, args): Promise<HandoffParty | null> => {
    const userId = await getAuthUserId(ctx);
    return userId ? handoffPartyCore(ctx, userId, args.decision_id) : null;
  },
});

// ── CLI: `cast decide pass <sd-N> --to <person> --note` and `cast decide escalate <sd-N> --note` ──

export const passForCli = mutation({
  args: { api_token: v.string(), decision_id: v.string(), to: v.string(), note: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    const row = await findDecision(ctx, args.decision_id);
    if (!row) return { error: "Decision not found" };
    const conversation = await ctx.db.get(row.conversation_id);
    if (!conversation) return { error: "The session that asked is gone" };
    const named = await resolveAskedPeople(ctx, conversation, [args.to]);
    if ("error" in named) return { error: named.error.replace(/^--to /, "") };
    const r = await passCore(ctx, auth.userId, args.decision_id, { kind: "user", id: String(named.people[0]) }, args.note);
    if ("error" in r) return r;
    const target = await ctx.db.get(named.people[0]);
    return { ...r, short_id: row.short_id, to: { _id: named.people[0], name: target ? await personNamer(ctx, auth.userId).name(target) : null } };
  },
});

export const escalateForCli = mutation({
  args: { api_token: v.string(), decision_id: v.string(), note: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    const r = await escalateCore(ctx, auth.userId, args.decision_id, args.note);
    if ("error" in r) return r;
    const row = await findDecision(ctx, args.decision_id);
    const names = [];
    const namer = personNamer(ctx, auth.userId);
    for (const role of r.roles ?? []) names.push(`@${role.handle}`);
    for (const id of r.to) { const u = await ctx.db.get(id); names.push(u ? await namer.name(u) : "a teammate"); }
    return { escalated: true, short_id: row?.short_id, to: names };
  },
});
