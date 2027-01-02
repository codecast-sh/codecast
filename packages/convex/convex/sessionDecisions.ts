// The decision queue's backend: explicit questions agents hand to their people.
//
// `cast decide` posts a row here (via /cli/decide in http.ts). The web queue
// subscribes with listForUser, and a web answer happens local-first on the
// client: the store marks the row answered (resolve) AND sends the chosen
// option into the session as a normal user message through the existing send
// pipeline. A SERVER-side answer (`cast decide answer`, a role under a grant,
// a stack auto default) records the same way and delivers the answer itself
// (finalizeAnswer with deliver: true), because no client is there to do it.
//
// W2 (docs/architecture/decisions-as-documents.md): a decision is a document
// with rich options (doc_id, option bodies, evidence, cost, risk, a form), it
// is routed through the org as a race (people in decision_inbox, roles on a
// ladder that may recommend, a holder that may answer under a grant), it is
// bound to a task and station, and it may sit in a stack (decisionStacks.ts).
import { namerFor } from "./lib/personNaming"; import { lineFeedHoldsTask } from "./lib/lineFeed";
import { fireRoleNeedsInput } from "./lib/roleRouteUp";
import { mutation, query, internalMutation } from "./functions";
import { v } from "convex/values";
import { QUEUE_RESOLVED_WINDOW_MS } from "@codecast/shared/contracts/answeredWindow";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import { canAccessConversation, canAccessTask, makePermanent } from "./lib/access";
import { decisionOrigin, newOriginMemo, type OriginMemo } from "./lib/decisionOrigin";
import { isTeamMember } from "./privacy";
import { withDecisionFacts } from "./lib/decisionRowFacts";
import { decisionTeamOf } from "./lib/decisionTeam";
import { formatSessionMessage, pickAnsweredDecision, formatDecisionAnswer, decisionAnswerClientId, answerOpenToChange, isHostedAgentType, isClosedSession } from "@codecast/shared/contracts";
import type { Doc, Id } from "./_generated/dataModel";
import { emitNotification } from "./notificationRouter";
import { nextShortId } from "./counters";
import { internal } from "./_generated/api";
import { enqueuePendingMessage, reachableRole, refusedAsDone, tellRole } from "./pendingMessages";
import { wakeHostedConversation } from "./pendingMessageWrites";
import { sayIntoSession } from "./lib/sessionTell";
import { conversationOfSessionRef, writingSessionOfRef } from "./conversationSessionLookup";
import { roleStartsOnItsOwn } from "./lib/orgCaps";
import { roleOfConversation } from "./lib/actor";
import { headOfPeopleIn, routingLeadRole, userCanAccessRole, userCanAdminRole } from "./lib/orgAccess";
import { approvalOutsideOwners, askedAgain, decisionPageSlugs, findDecision, isAskingSession, markedHops, markedPass, ownedDecision, passGivesAnswer, planReviewRefusal, resolvedSummary, runAsksThrough, sameReviewCard, userMayRead } from "./lib/decisionAccess";
import { actingDelegate, activeGrantFor, answeringGrant, grantScopes, heldToAnswer, leadAnswersChangeCard, onlyHears } from "./lib/stackAuthority";
import { missingOptionPage, validateShape } from "./lib/decisionShape"; import { keepOption, shotsRefusal, shotsValidator } from "./lib/decisionShots";
import { gateAnswerOf, gateMirror, optionMoves, pinnedGateChoices } from "./lib/gateChoices";
import { ciEditStamp } from "./lib/ciApproval";
import { categoryFor, isHumanOnlyCategory, isProtectedCategory } from "./lib/decisionCategory";
import { pendingQueueDecisions, syncDecisionInbox, viewerPark } from "./lib/decisionInbox";
import { clearReexplains, viewerReexplain } from "./decisionReexplain";
import { shownDecisionDoc } from "./lib/limitedDoc";
import { withParks } from "./lib/decisionParkView";
import { cliRowShape } from "./lib/decisionCliRow";
import { answerBubbleShape } from "./lib/decisionAnswerBubble";
import { settleDecisionWaiting } from "./lib/decisionRing";
import { answerLabel, appFormAnswer, lateUnconfirmedNote, normalizeVerdict, verdictOfRow, type Verdict } from "./lib/decisionVerdict";
import { areaHandoff, coverPeople, noticeAreaOwner, ownPersonAnswers, routeByArea } from "./decisionRouting";
import { settleAreasCard } from "./decisionAreas";
import { settleFolderMoveCard } from "./lib/folderMove";
export { syncDecisionInbox };
import { humanStarterUser, listSessionOwnerIds, listSessionPartyIds, sessionOwnerRow } from "./sessionOwners";
import { putInAnswerersInbox } from "./lib/answererInbox";
import { overlayViewerTriage } from "./lib/viewerTriage";
import { buildLadder, workspaceAdmins, type Hop } from "./lib/roleLadder";
export { buildLadder, workspaceAdmins };
import { resolveAskedPeople } from "./lib/decisionAudience";
import { learnFromCardGate } from "./lineLearn";
import { settleCardWaiting } from "./lineNotices";
import { cardRecipients } from "./lib/cardRecipients";
import { readerView } from "./lib/cardPages";
import { takeCardPages } from "./lib/cardPageClose";
import { answerNotes } from "./sendAttribution";
import { gateTrialPages, runOfStation, settleTrialCard, trialDeciderOf, trialProjectOf, trialStackOf, trialStationOf } from "./lib/trialDecision";
import { linkProposalDecision, proposalToAsk, settleExpectationCard } from "./lib/expectationsApply";
import { settlePriorityCard } from "./lib/priorityCardApply";
import { isPriorityCard, priorityCardRefusal, priorityCardVisibleTo } from "./lib/priorityCardAccess";
import { keyRecordFor, secretApprovalRefusal, settleSecretApproval, vaultFiled } from "./lib/secretApprovals";
import { accessAskRefusal, settleAccessAsk } from "./lib/secretAccessAsks";
import { applyCommandRunReport, commandRunRefusal, settleCommandRun, waitingRun } from "./lib/commandRuns";
import { RUN_OPTION, RUN_OPTIONS, parseRunCommand } from "@codecast/shared/contracts/commandRun";
import { proposalAnswersError } from "@codecast/shared/contracts/expectations";
import { roleManagers } from "@codecast/shared/contracts/orgLead";
import type { DesignShot } from "@codecast/shared/contracts/designCard";
import { invalidImpact } from "@codecast/shared/contracts/decisionImpact";
import { invalidUntil, nextUntil, reaskedUntil, type UntilInput } from "@codecast/shared/contracts/decisionUntil";
import { tellSooner, untilInput } from "./lib/cardUntil";
import { retireUntilWake } from "./lib/cardUntilDelivery";
import { upsertDecisionDoc } from "./lib/decisionDoc";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { reopenTaskWaits, scheduleDecisionSettle } from "./taskWaits";
import { settlePersonWaitCard } from "./lib/personWait";
import { currentDecisions, decisionSuperseded, newLineMemo, type LineMemo } from "./lib/superseded";
import { endRunFields } from "./lib/runEnd";
import { escalateIfWaitedOn } from "./lib/cardWaiters";
import { personMayResolve, takesAnswerFrom } from "@codecast/shared/contracts/decisionChecking";
import { PLAN_CARD_NOT_EDITED, planSessionGone } from "@codecast/shared/contracts/planReview";
import { heldDeliveryOf, nextReadFields, OPEN_DECISION_STATUSES, openDecisions, pagelessCardRefusal, readCheckApplies, readDetail, rereadOnEdit } from "./lib/cardReaders";
import { stopReplacedReaders, stopSparedReaders } from "./lib/closeAside";
import { deliverCard } from "./decisionReaders";
import { optionVerdict, type ChangeCard } from "@codecast/shared/contracts/changeCard";
import { AGENT_TAB_REFUSED, answeredByStamp, carriedByAgent, HOSTED_ANSWER_IN_PERSON, newAnswerDetail, refusalOnRoute } from "./lib/answerRoute";
import { approvalCardRefusal, approvalStampFor, landingShipRefusal, settleCardApproval } from "./lib/changeApprovalRows";
import { GATE_PRESENT_AGAIN } from "./lib/runLive";
export const optionValidator = v.object({
  label: v.string(),
  description: v.optional(v.string()),
  body_md: v.optional(v.string()),
  evidence: v.optional(v.array(v.object({ label: v.string(), url: v.string() }))),
  cost: v.optional(v.string()),
  risk: v.optional(v.string()),
  // A published page of its own (the-line.md L6), rendered as a comparison row.
  page_slug: v.optional(v.string()),
  shots: v.optional(shotsValidator), // its pictures, on a design card (contracts/designCard)
  route: v.optional(v.string()), // the gate edge it takes, a verdict or a gate key (lib/gateChoices.ts alignGateChoices)
});

export const formValidator = v.object({
  fields: v.array(
    v.object({
      key: v.string(),
      label: v.string(),
      type: v.union(v.literal("text"), v.literal("number"), v.literal("select"), v.literal("bool")),
      options: v.optional(v.array(v.string())),
    })
  ),
});

export const kindValidator = v.union(v.literal("single"), v.literal("multi"), v.literal("rank"), v.literal("form"));

type DecisionKind = "single" | "multi" | "rank" | "form";
type DecisionRow = Doc<"session_decisions">;
// Resolve paths run in mutations, so the scheduler is there to wake a hosted
// conversation (wakeHostedConversation); reads pass a bare { db }.
type Ctx = { db: any; scheduler?: any };

// Resolved rows stay in the subscription window briefly so an answer made on
// one device reconciles on others instead of the row just vanishing.
const RESOLVED_WINDOW_MS = QUEUE_RESOLVED_WINDOW_MS;
// A role's recommendation is expected within this; a later one still lands.
export const HOP_DEADLINE_MS = 5 * 60 * 1000;
// A lead told about a card that writes nothing on it within this window may
// be unable to act at all (a broken session refuses every card command), so
// the next lead hears it (rehearSilentCore).
export const LEAD_ACT_DEADLINE_MS = 60 * 60 * 1000;
// A grant expires after this (D2).
export const GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// "Handled without you" looks back this far.
const HANDLED_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
// The grant rule (D2): agreed with N times, from M different askers.
export const GRANT_RULE = { agreements: 3, askers: 2 };
// How far back agreement history and the role ladder listing scan.
const HISTORY_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

// ── Id resolution ─────────────────────────────────────────────────────────────

// `sd-N` (the short id the CLI prints) or a raw Convex id; who may read one (lib/decisionAccess).
export { findDecision, userMayRead };

async function findTask(ctx: Ctx, ref: string): Promise<any | null> {
  if (/^ct-\d+$/.test(ref)) {
    return (
      (await ctx.db
        .query("tasks")
        .withIndex("by_short_id", (q: any) => q.eq("short_id", ref))
        .first()) ?? null
    );
  }
  const id = ctx.db.normalizeId("tasks", ref);
  return id ? await ctx.db.get(id) : null;
}

/** A session's card on a done or dropped task would wait on finished work (pl-1239), so its ask or edit is refused. */
async function closedTaskRefusal(ctx: Ctx, ref: string | undefined): Promise<string | null> {
  const task = ref ? await findTask(ctx, ref) : null;
  return task && isTerminalTaskStatus(task.status) ? `${task.short_id} is ${task.status}, so a card on it would wait on finished work: ask it on the live task it belongs to (--task <ct-N>), or with --no-task` : null;
}

export async function findStack(ctx: Ctx, ref: string): Promise<Doc<"decision_stacks"> | null> {
  if (/^ds-\d+$/.test(ref)) {
    return (
      (await ctx.db
        .query("decision_stacks")
        .withIndex("by_short_id", (q: any) => q.eq("short_id", ref))
        .first()) ?? null
    );
  }
  const id = ctx.db.normalizeId("decision_stacks", ref);
  return id ? await ctx.db.get(id) : null;
}

// One boundary for the task and the stack a decision binds to, shared by the
// ask, the edit and the list so the rules cannot drift: the task must be
// readable by the caller, the stack must sit inside a role the caller can
// reach, and a write may not append to a stack that is done.
export async function resolveDecisionBindings(
  ctx: Ctx,
  userId: Id<"users">,
  refs: { task?: string; stack?: string },
  opts: { write?: boolean } = {}
): Promise<{ task: any | null; stack: Doc<"decision_stacks"> | null } | { error: string }> {
  let task: any = null;
  if (refs.task) {
    task = await findTask(ctx, refs.task);
    if (!task) return { error: `Task not found: ${refs.task}` };
    if (!(await canAccessTask(ctx, userId, task))) return { error: `Task not accessible: ${refs.task}` };
  }
  let stack: Doc<"decision_stacks"> | null = null;
  if (refs.stack) {
    // Short ids are sequential, so a bare lookup would list any team's stack.
    stack = await findStack(ctx, refs.stack);
    if (!stack) return { error: `Stack not found: ${refs.stack}` };
    if (!(await userCanAccessRole(ctx, userId, { host_user_id: stack.owner_user_id, scope_user_id: stack.scope_user_id, team_id: stack.team_id }))) {
      return { error: `Stack not accessible: ${refs.stack}` };
    }
    if (opts.write && stack.status === "done") return { error: `Stack ${stack.short_id} is done; create a new one` };
  }
  return { task, stack };
}

// Joining a stack: the stack lists the decision once, and the returned patch
// gives the row its stack pointer and scope key. Empty when the row already
// sits in that stack, so the caller can tell a real join from a no-op.
export async function joinStack(
  ctx: Ctx,
  stack: Doc<"decision_stacks">,
  row: { _id: Id<"session_decisions">; stack_id?: Id<"decision_stacks">; scope_keys?: string[] },
  now: number
): Promise<{ stack_id?: Id<"decision_stacks">; stack_joined_at?: number; scope_keys?: string[] }> {
  if (!stack.decision_ids.includes(row._id)) {
    await ctx.db.patch(stack._id, { decision_ids: [...stack.decision_ids, row._id], updated_at: now });
  }
  if (row.stack_id === stack._id) return {};
  const key = `stack:${stack._id}`;
  const keys = row.scope_keys ?? [];
  return { stack_id: stack._id, stack_joined_at: now, scope_keys: keys.includes(key) ? keys : [...keys, key] };
}

// ── People, ladder, holder ────────────────────────────────────────────────────

// The role a session speaks as: the role it reports to, or the role it IS
// (a standing session; that field may not exist yet on every deployment).
export { roleOfConversation } from "./lib/actor";


// A decision's options rewritten (a re-ask, cast decide edit): what names an
// option by position follows it by its words. A role's recommendation moves to
// the option it recommended, or is dropped (its note kept) when no new option
// says it; the run's gate mirror is rebuilt so an answer routes to the edge
// its option names. sd-2373 was re-asked with Ship moved from 1 to 2, the run
// read the answer 1 by position as Ship, and the ladder still said
// "recommends 1" beside a Ship note.
async function followOptions(ctx: Ctx, row: DecisionRow, options: DecisionRow["options"], now: number): Promise<{ hops?: Hop[] }> {
  const sameWords = JSON.stringify(row.options.map((o) => o.label)) === JSON.stringify(options.map((o) => o.label));
  if (sameWords && JSON.stringify(row.options.map((o) => o.route ?? "")) === JSON.stringify(options.map((o) => o.route ?? ""))) return {};
  if (row.workflow_run_id) {
    const run = await ctx.db.get(row.workflow_run_id);
    if (run?.gate_choices && String(run.gate_decision_id ?? "") === String(row._id)) {
      await ctx.db.patch(run._id, { gate_choices: gateMirror(options, (await pinnedGateChoices(ctx, run)) ?? run.gate_choices), updated_at: now });
    }
  }
  if (sameWords || !row.hops?.some((h: Hop) => h.recommendation !== undefined)) return {};
  const moves = optionMoves(row.options, options);
  return { hops: row.hops.map((h: Hop) => (h.recommendation === undefined ? h : { ...h, recommendation: moves[h.recommendation] })) };
}

// A card the presenting station of a run posts is the run's current card at once, before any
// gate takes it up. The run's row named its previous card until a gate paused
// on the new one, so a run whose next station failed (ct-62158: sd-2500 posted,
// the card station then failed on a missing tree) read as standing on the old
// answered card (sd-1676, Ship), and everything that follows the row's card
// followed that Ship. The row names the new card and drops the old answer; the
// gate aligns the card's options when it pauses on it (pauseAtGateCore).
async function followStationCard(ctx: Ctx, conversation: Doc<"conversations">, id: Id<"session_decisions">, now: number): Promise<void> {
  const runId = (conversation as any).workflow_run_id as Id<"workflow_runs"> | undefined;
  if (!runId) return;
  const run = await ctx.db.get(runId);
  if (!run || run.status === "paused" || run.status === "completed" || !run.gate_decision_id || String(run.gate_decision_id) === String(id)) return;
  const previous = await ctx.db.get(run.gate_decision_id);
  // Only the station that presented the run's card replaces it; another station's question is not the run's card.
  if (!previous || previous.status === "pending" || String(previous.conversation_id) !== String(conversation._id)) return;
  // A gate with a stack keeps its stack through the new card, as adopting it would.
  const stack = previous.stack_id ? await ctx.db.get(previous.stack_id) : null;
  if (stack) {
    const card = await ctx.db.get(id);
    if (card) {
      const joined = await joinStack(ctx, stack, card, now);
      if ("stack_id" in joined) await ctx.db.patch(id, joined);
    }
  }
  await ctx.db.patch(run._id, { gate_decision_id: id, gate_response: undefined, gate_choices: undefined, updated_at: now });
}

// A card a session withdrew and then asked again as a new decision on the
// same problem keeps what the ladder said about it: each role's
// recommendation moves to the option that says the same words, with its note,
// and is left out when no option does. Without it every repost started the
// ladder over (sd-2514 to sd-2517, sd-2376 to sd-2516, sd-2513 to sd-2528).
async function carriedHops(ctx: Ctx, conversationId: Id<"conversations">, taskId: Id<"tasks"> | undefined, options: DecisionRow["options"], hops: Hop[]): Promise<Hop[]> {
  if (!taskId || !hops.length) return hops;
  const withdrawn = await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", "withdrawn")).collect();
  const last = withdrawn.filter((d: any) => String(d.task_id ?? "") === String(taskId)).sort((a: any, b: any) => (b.resolved_at ?? b.created_at) - (a.resolved_at ?? a.created_at))[0];
  const said = (last?.hops ?? []).filter((h: Hop) => h.recommendation !== undefined);
  if (!said.length) return hops;
  const moves = optionMoves(last!.options, options);
  return hops.map((h) => {
    const before = said.find((o: Hop) => String(o.role_id) === String(h.role_id));
    const at = before ? moves[before.recommendation!] : undefined;
    return before && at !== undefined ? { ...h, recommendation: at, note: before.note, at: before.at } : h;
  });
}

// The people a decision is visible to — whose question stack it sits on.
// The session's owners, never the runner (conversations.user_id). Assignment
// is how a question moves; including the runner kept it on the previous
// person's stack after they handed the session over. Only a person can be
// asked: an agent account (users.is_bot) runs sessions but reads no queue, so
// an unowned session it runs has no people here and routeFor finds them.
//
// `above` is the people the reporting lines end at, when the caller wants
// them in (routeFor): every person above a hand's role, so each manager sees
// questions from work that reports to them, and every person a lead's role
// reports to, who may not be the host its seat runs on.
export async function peopleFor(ctx: Ctx, conversation: any, above?: Id<"users"> | Id<"users">[]): Promise<Id<"users">[]> {
  const owners = await listSessionPartyIds(ctx, conversation._id);
  // The join table is canonical. A stale owner_user_id cache (the runner
  // after the seat was assigned away) must not keep questions on that person.
  const ids: Id<"users">[] = [...owners];
  if (ids.length === 0) {
    const implicit = conversation.owner_user_id ?? (await humanStarterUser(ctx, conversation))?._id;
    if (implicit) ids.push(implicit);
  }
  ids.push(...(Array.isArray(above) ? above : above ? [above] : []));
  return Array.from(new Set(ids.map(String))) as Id<"users">[];
}

// Where a session's decision goes (org-staffing.md S28). A hand's ladder
// starts at its role. A standing session's starts at its parent, never at the
// role that asked: a lead that reports to a person has no role above it and
// its people are its owners and that person; a sub-lead's people are its
// owners and the person its line ends at (never the seat's starter), and its
// parent role reads it first. `hears` is the one role
// told about the decision, the first on the ladder, when it can be told
// (reachableRole). While a role hears, the decision enters no person's queue:
// the role answers it under a grant, or hands it up (handUp): it recommends,
// passes it up with its note, or lets HOP_DEADLINE_MS lapse, and the same
// card enters the people's queue with the role's word on its ladder line.
// With no role to hear, the people's queue is where it lands at once, so it
// is never lost.
//
// A session no person answers for (an agent account runs it, nobody owns it)
// asks on behalf of the work: the question climbs the line of the task's
// project lead to the person it ends at, and the lead hears it first. With no
// such line, the workspace's admins are asked. Every decision has a person.
//
// A station of a trial run (lib/trialDecision) asks into the trial, never up
// a ladder: `trial: "owner"` is the trial owner's practice answer, in nobody's
// queue. A judge-route run's decision is the role the trial names for that
// route (`trial: "role"`, trialDeciderOf): it climbs that role's line alone.
export async function routeFor(ctx: Ctx, conversation: any, now: number, task?: any, asStation?: any): Promise<{
  role: Doc<"org_roles"> | null;
  ladder: Awaited<ReturnType<typeof buildLadder>>;
  people: Id<"users">[];
  hears: Doc<"org_roles"> | null;
  trial: "owner" | "role" | null;
}> {
  // A hosted conversation's question is its owner's alone (hostedAnswerRefusal):
  // no role hears it and nobody else is asked.
  if (isHostedAgentType(conversation.agent_type)) {
    return { role: null, ladder: await buildLadder(ctx, null, now), people: [conversation.user_id as Id<"users">], hears: null, trial: null };
  }
  const station = (await trialStationOf(ctx, conversation)) ?? (asStation ? await trialStationOf(ctx, asStation) : null);
  const decider = station ? await trialDeciderOf(ctx, station.project, station.run) : null;
  if (decider) return { role: await roleOfConversation(ctx, conversation), ...(await routeToRole(ctx, decider, now)), trial: "role" };
  const routed = await routeForSession(ctx, conversation, now, task);
  return station ? { ...routed, ladder: { ...routed.ladder, activeRoles: [], hops: [] }, hears: null, trial: "owner" } : { ...routed, trial: null };
}

async function routeForSession(ctx: Ctx, conversation: any, now: number, task?: any) {
  const role = await roleOfConversation(ctx, conversation);
  const parent = conversation.standing_role_id ? role?.reports_to : undefined;
  const first = parent ? (parent.kind === "role" ? await ctx.db.get(parent.role_id) : null) : role;
  const ladder = await buildLadder(ctx, first, now);
  // A sub-lead's seat has no person owner (org-staffing.md S28): the people
  // its lines end at answer, never whoever happened to start the seat. A
  // line that ends at no person falls to the project lead or the admins below.
  // A lead's own question reaches every person its role reports to; a hand's,
  // every person the ladder's lines end at (org-people.md P3).
  const people = parent?.kind === "role"
    ? (Array.from(new Set([...(await listSessionOwnerIds(ctx, conversation._id)), ...ladder.people].map(String))) as Id<"users">[])
    : await peopleFor(ctx, conversation, conversation.standing_role_id
      ? (role ? roleManagers(role).flatMap((p) => (p.kind === "user" ? [p.user_id] : [])) : [])
      : ladder.people);
  const hears = first && (await reachableRole(ctx, first._id)) ? first : null;
  if (people.length > 0) return { role, ladder, people, hears };
  const lead = await routingLeadRole(ctx, task);
  const leadLadder = lead ? await buildLadder(ctx, lead, now) : null;
  if (lead && leadLadder?.people.length) {
    return { role, ladder: leadLadder, people: leadLadder.people, hears: (await reachableRole(ctx, lead._id)) ? lead : null };
  }
  return { role, ladder, people: await workspaceAdmins(ctx, conversation.team_id), hears };
}

/**
 * A decision that belongs to a role rather than to the session's people (a
 * trial's judge fix, trialDeciderOf): the role hears it first, may answer it
 * under a grant, and hands it up its own line to the person that line ends at.
 * Nobody outside that line is asked.
 */
export async function routeToRole(ctx: Ctx, role: Doc<"org_roles">, now: number) {
  const ladder = await buildLadder(ctx, role, now);
  const people = ladder.people.length ? ladder.people : await workspaceAdmins(ctx, role.team_id);
  return { ladder, people, hears: (await reachableRole(ctx, role._id)) ? role : null };
}


// Recompute people, inbox rows and holder for every open decision on this
// session. Called after ownership changes so the question stack follows
// assignment instead of staying with the runner or the role parent. A
// decision shared out by area stays with its owner while they cover it.
export async function reroutePendingDecisionsForConversation(
  ctx: Ctx,
  conversationId: Id<"conversations">,
  now: number,
): Promise<{ moved: number }> {
  // The open rows first: most sessions that change hands have no question
  // open, and the ladder walk is several reads that a takeover of 100
  // sessions would otherwise repeat for nothing.
  const openRows: DecisionRow[] = await ctx.db
    .query("session_decisions")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", "pending"))
    .collect();
  if (openRows.length === 0) return { moved: 0 };
  const conversation = await ctx.db.get(conversationId);
  if (!conversation) return { moved: 0 };
  for (const row of openRows) {
    // A person handed this one to somebody (decisionHandoff.ts); ownership moves do not take it back.
    if (row.passed_to) continue;
    await rerouteRow(ctx, conversation, row, now);
  }
  return { moved: openRows.length };
}

/** One open decision routed again from its asking session: its people, inbox rows, ladder and holder. */
export async function rerouteRow(ctx: Ctx, conversation: any, row: DecisionRow, now: number): Promise<void> {
  // An approval card is its people's (changeApprovalCards), never its session's: moving it would ask people whose
  // answer cannot count. A priority card is its person's alone (lib/priorityCardAccess): it sits in whichever of their sessions was handy.
  if ((row as any).approval_card || isPriorityCard(row)) return;
  const task = row.task_id ? await ctx.db.get(row.task_id) : null;
  // A proposal's decision asked by another session keeps routing as the station that proposed it.
  const proposal = await ctx.db.query("expectation_proposals").withIndex("by_decision", (q: any) => q.eq("decision_id", row._id)).first();
  const asStation = proposal?.conversation_id && String(proposal.conversation_id) !== String(conversation._id) ? await ctx.db.get(proposal.conversation_id) : undefined;
  const { role, people: chain, hears, ladder, trial } = await routeFor(ctx, conversation, now, task, asStation);
  // Shared out by area (decisionRouting.ts): its owner keeps it while they still cover its project.
  const kept = row.holder?.kind === "user" ? (row.holder.id as Id<"users">) : row.asked_user_ids?.[0];
  const routeArgs = { conversation, task, category: row.category ?? "unknown", team_id: row.team_id, addressed: !!row.addressed, trial: trial ?? (row.trial ? "owner" as const : null), workflow_run_id: row.workflow_run_id, now };
  const areaOwner = await routeByArea(ctx, { ...routeArgs, charted: !!role || ladder.hops.length > 0 || !!row.hops?.length, keep: kept });
  const { people, covering_for } = areaOwner ? { people: [areaOwner], covering_for: undefined } : await coverPeople(ctx, chain, routeArgs);
  // A row asked with no ladder takes the one it now climbs, and its first
  // role hears; a row that has one keeps it and the recommendations on it.
  const climbs = !row.hops?.length && ladder.hops.length > 0;
  // A card some person's queue already held was handed up (or never heard):
  // it stays in the queue of whoever it moves to, never in nobody's.
  const area = await areaHandoff(ctx, row._id, areaOwner, conversation.user_id);
  await ctx.db.patch(row._id, { asked_user_ids: people, covering_for, ...(climbs ? { hops: ladder.hops } : {}) });
  const woken = climbs ? await tellHearingRole(ctx, hears, row, now) : [];
  const queue = trial !== "owner" && (area.queued || !hears || (climbs && woken.length === 0));
  await syncDecisionInbox(ctx, row._id, people, now, queue, { announce: !area.byArea });
  if (queue && area.newOwner) await noticeAreaOwner(ctx, area.newOwner, row, conversation.user_id);
  const updated = await ctx.db.get(row._id);
  if (updated) await refreshHolder(ctx, updated, now);
}

// Repair: put back the people an open decision was asked of (a pass taken
// back before passes recorded them, 2026-10-20).
export const restoreAskedPeople = internalMutation({
  args: { decision: v.string(), people: v.array(v.id("users")) },
  handler: async (ctx, args) => {
    const row = await findDecision(ctx, args.decision);
    if (!row || row.status !== "pending") return { restored: false };
    const now = Date.now();
    await ctx.db.patch(row._id, { asked_user_ids: args.people, updated_at: now });
    await syncDecisionInbox(ctx, row._id, args.people, now, !(row.trial && !row.hops?.length));
    const fresh = await ctx.db.get(row._id);
    if (fresh) await refreshHolder(ctx, fresh, now);
    return { restored: true };
  },
});

// Repair for questions asked before routing knew an agent account is nobody's
// reader: every open decision whose people include one is routed again.
export const rerouteDecisionsHeldByAgents = internalMutation({
  args: { dry_run: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const open: DecisionRow[] = await ctx.db
      .query("session_decisions")
      .withIndex("by_status_created", (q: any) => q.eq("status", "pending"))
      .collect();
    const conversations = new Set<string>();
    const held: string[] = [];
    for (const row of open) {
      for (const id of row.asked_user_ids ?? [row.user_id]) {
        const u = await ctx.db.get(id);
        if (!u?.is_bot) continue;
        conversations.add(String(row.conversation_id));
        held.push(row.short_id ?? String(row._id));
        break;
      }
    }
    if (!args.dry_run) {
      for (const id of conversations) await reroutePendingDecisionsForConversation(ctx, id as Id<"conversations">, Date.now());
    }
    return { held, conversations: conversations.size, dry_run: !!args.dry_run };
  },
});

// Repair for decisions areas gave away (decisionRouting.routeByArea): every
// open decision whose session sits on the org chart (ct-99776) or is owned by
// a person who answers it, and whose people differ from the ones its session
// names now, is routed again. Decisions a person passed or addressed, a
// trial's, a role's under a grant, and approval and priority cards stay put.
export async function rerouteAreaGivenDecisionsCore(ctx: Ctx, dryRun: boolean, now: number): Promise<{ moved: string[]; dry_run: boolean }> {
  const open: DecisionRow[] = await ctx.db
    .query("session_decisions")
    .withIndex("by_status_created", (q: any) => q.eq("status", "pending"))
    .collect();
  const moved: string[] = [];
  for (const row of open) {
    if (row.passed_to || row.addressed || row.trial || row.holder?.kind === "role" || (row as any).approval_card || isPriorityCard(row)) continue;
    const conversation = await ctx.db.get(row.conversation_id);
    if (!conversation) continue;
    const task = row.task_id ? await ctx.db.get(row.task_id) : null;
    const { role, people, ladder, trial } = await routeFor(ctx, conversation, now, task);
    const charted = !!role || ladder.hops.length > 0 || !!row.hops?.length;
    if (trial || (!charted && !(row.team_id && (await ownPersonAnswers(ctx, conversation, row.team_id))))) continue;
    const key = (ids: unknown[]) => ids.map(String).sort().join(",");
    if (key(row.asked_user_ids ?? []) === key(people)) continue;
    moved.push(row.short_id ?? String(row._id));
    if (!dryRun) await rerouteRow(ctx, conversation, row, now);
  }
  return { moved, dry_run: dryRun };
}

export const rerouteAreaGivenDecisions = internalMutation({
  args: { dry_run: v.optional(v.boolean()) },
  handler: (ctx, args) => rerouteAreaGivenDecisionsCore(ctx, !!args.dry_run, Date.now()),
});

// The scope keys a grant may match for this decision: the asker's role and
// its projects and plans, the task's project and plan, the stack.
export function scopeKeysFor(role: Doc<"org_roles"> | null, task: any | null, stackId?: Id<"decision_stacks">): string[] {
  const keys: string[] = [];
  if (role) {
    keys.push(`role:${role._id}`);
    for (const p of role.scope?.project_ids ?? []) keys.push(`project:${p}`);
    for (const p of role.scope?.plan_ids ?? []) keys.push(`plan:${p}`);
  }
  if (task?.project_id) keys.push(`project:${task.project_id}`);
  if (task?.plan_id) keys.push(`plan:${task.plan_id}`);
  if (stackId) keys.push(`stack:${stackId}`);
  return Array.from(new Set(keys));
}

// Who may answer (D2): the people, unless a ladder role (or the stack's
// delegate) holds a live grant for the category in one of the scopes. A human
// only category never resolves to a role.
export async function resolveHolder(
  ctx: Ctx,
  input: {
    people: Id<"users">[];
    roleIds: Id<"org_roles">[];
    category: string;
    scopeKeys: string[];
    now: number;
  },
): Promise<{ holder: { kind: "user" | "role"; id: string }; holder_key: string; grant: Doc<"decision_grants"> | null }> {
  const person = { kind: "user" as const, id: String(input.people[0]) };
  if (isHumanOnlyCategory(input.category) || input.roleIds.length === 0) {
    return { holder: person, holder_key: `user:${person.id}`, grant: null };
  }
  const grant = await activeGrantFor(ctx, input.roleIds, input.category, input.scopeKeys, input.now);
  if (grant) {
    return { holder: { kind: "role", id: String(grant.role_id) }, holder_key: `role:${grant.role_id}`, grant };
  }
  return { holder: person, holder_key: `user:${person.id}`, grant: null };
}

// Recompute and store the holder of a pending row (after a grant, a stack
// delegate, or a reopen changed who may answer).
export async function refreshHolder(
  ctx: Ctx,
  row: DecisionRow,
  now: number,
  opts: { excludeRoleIds?: Id<"org_roles">[] } = {},
): Promise<void> {
  if (row.passed_to) {
    const { kind, id } = row.passed_to;
    await ctx.db.patch(row._id, { holder: { kind, id }, holder_key: `${kind}:${id}` });
    return;
  }
  const excluded = new Set((opts.excludeRoleIds ?? []).map(String));
  const roleIds = (row.hops ?? [])
    // A role that passed the question up gave up its hold ("escalated" is
    // the same fact on rows from before S28).
    .filter((h) => !h.note?.startsWith("skipped") && !h.note?.startsWith("escalated") && !h.passed_at && !h.by_reader)
    .map((h) => h.role_id)
    .filter((id) => !excluded.has(String(id)));
  const delegate = await actingDelegate(ctx, row);
  if (delegate && !excluded.has(String(delegate))) roleIds.push(delegate);
  const resolved = await resolveHolder(ctx, {
    people: row.asked_user_ids ?? [row.user_id],
    roleIds,
    category: row.category ?? "unknown",
    scopeKeys: await grantScopes(ctx, row),
    now,
  });
  await ctx.db.patch(row._id, { holder: resolved.holder, holder_key: resolved.holder_key });
}

// Tell the role that hears a decision (routeFor), once, through its
// needs-input trigger (org-staffing.md S25, S28): a session under it waits on
// a decision, and the run names the session and the question. Only that role:
// the ones above it hear when it raises the question itself, up its own line.
// Empty when the role cannot be told (its trigger paused or cancelled, no
// session), so the caller puts the decision in front of the people instead.
export async function tellHearingRole(
  ctx: Ctx,
  role: Doc<"org_roles"> | null,
  row: { _id: Id<"session_decisions">; short_id?: string; question: string; conversation_id?: Id<"conversations"> },
  now: number,
  silentLead?: string,
) {
  if (!role) return [];
  const conv = row.conversation_id ? await ctx.db.get(row.conversation_id) : null;
  const id = await fireRoleNeedsInput(ctx as any, role._id, {
    short_id: conv?.short_id ?? String(row.conversation_id ?? "").slice(0, 7),
    title: (conv?.title ?? "").slice(0, 80),
    why: "decision",
    since: now,
    decision: row.short_id ?? String(row._id),
    ...(silentLead ? { silent_lead: silentLead } : {}),
    state: row.question.split("\n")[0].slice(0, 200),
  }, `decision:${row._id}:${role._id}`);
  if (!id) return [];
  await ctx.scheduler.runAfter(HOP_DEADLINE_MS, internal.sessionDecisions.handUpLapsed, { decision_id: row._id });
  await ctx.scheduler.runAfter(LEAD_ACT_DEADLINE_MS, internal.sessionDecisions.rehearSilent, { decision_id: row._id, role_id: role._id });
  return [role._id];
}

// The role that heard a decision is done with it: the same card enters its
// people's queue, carrying whatever the role wrote on its ladder line.
// Availability is read again first, so a card heard across midnight lands
// with cover on its person's day off and back with them on a working day.
// Idempotent, so a recommendation and the lapse after it hand up once.
async function handUp(ctx: Ctx, row: DecisionRow, now: number): Promise<void> {
  if (row.status !== "pending") return;
  await syncDecisionInbox(ctx, row._id, await coveredNow(ctx, row, now), now);
}

async function coveredNow(ctx: Ctx, row: DecisionRow, now: number): Promise<Id<"users">[]> {
  const asked: Id<"users">[] = row.asked_user_ids ?? [row.user_id];
  if (row.passed_to || isPriorityCard(row)) return asked;
  const conversation = await ctx.db.get(row.conversation_id);
  if (!conversation) return asked;
  const task = row.task_id ? await ctx.db.get(row.task_id) : null;
  const base = row.covering_for ? [row.covering_for, ...asked.filter((id) => String(id) !== String(row.covering_for))] : asked;
  const { people, covering_for } = await coverPeople(ctx, base, { conversation, task, category: row.category ?? "unknown", team_id: row.team_id, addressed: !!row.addressed, trial: row.trial ? "owner" : null, workflow_run_id: row.workflow_run_id, now });
  if (people.map(String).join() === asked.map(String).join() && String(covering_for ?? "") === String(row.covering_for ?? "")) return asked;
  await ctx.db.patch(row._id, { asked_user_ids: people, covering_for });
  const updated = await ctx.db.get(row._id);
  if (updated) await refreshHolder(ctx, updated, now);
  return people;
}

// The hearing role's window closed. A role that may answer the card still owns
// the answer, so the card stays with it.
export async function handUpLapsedCore(ctx: Ctx, decisionId: Id<"session_decisions">, now: number): Promise<void> {
  const row: DecisionRow | null = await ctx.db.get(decisionId);
  if (!row || (await heldToAnswer(ctx, row))) return;
  await handUp(ctx, row, now);
}

export const handUpLapsed = internalMutation({
  args: { decision_id: v.id("session_decisions") },
  handler: (ctx, args) => handUpLapsedCore(ctx, args.decision_id, Date.now()),
});

const wroteOnHop = (h: Hop) => h.recommendation !== undefined || !!h.note || !!h.passed_at;

// The told lead's hour passed and its ladder line is still blank: the next
// lead hears the same card and may recommend on it. That is the next active
// role up the ladder that can be told, else the workspace's head of people
// when it leads the card's area by name (routingLeadRole, never as the
// whole-workspace fallback). With neither, the card is its people's: the
// person the line ends at, covered when they are unavailable, else the admins.
// Nothing moves once any lead has written on the card.
export async function rehearSilentCore(ctx: Ctx, decisionId: Id<"session_decisions">, roleId: Id<"org_roles">, now: number): Promise<Id<"org_roles"> | null> {
  const row: DecisionRow | null = await ctx.db.get(decisionId);
  if (!row || row.status !== "pending") return null;
  const hops: Hop[] = markedHops(row);
  const at = hops.findIndex((h) => String(h.role_id) === String(roleId));
  if (at === -1 || hops.some(wroteOnHop)) return null;
  const candidates: Doc<"org_roles">[] = [];
  for (const h of hops.slice(at + 1)) {
    const r = await ctx.db.get(h.role_id);
    if (r?.status === "active") candidates.push(r);
  }
  const head = await headOfPeopleIn(ctx, { team_id: row.team_id });
  if (head && (await leadsAreaOf(ctx, head, row))) candidates.push(head);
  // The first rung is the lead the session reports to; the role told next
  // reads that, so it never takes the card for one filed under nobody.
  const lead: Doc<"org_roles"> | null = await ctx.db.get(hops[0].role_id);
  for (const next of candidates) {
    if (String(next._id) === String(roleId) || !(await reachableRole(ctx, next._id))) continue;
    if (!(await tellHearingRole(ctx, next, row, now, lead?.handle)).length) continue;
    if (!hops.some((h) => String(h.role_id) === String(next._id))) {
      await ctx.db.patch(row._id, { hops: [...hops, { role_id: next._id, at: now, ...(hops[at].by_reader ? { by_reader: true } : {}) }] }); // told in the silent role's place, so with no more say
    }
    return next._id;
  }
  await handUpLapsedCore(ctx, row._id, now);
  return null;
}

async function leadsAreaOf(ctx: Ctx, role: Doc<"org_roles">, row: DecisionRow): Promise<boolean> {
  const task = row.task_id ? await ctx.db.get(row.task_id) : null;
  return String((await routingLeadRole(ctx, task))?._id ?? "") === String(role._id);
}

export const rehearSilent = internalMutation({
  args: { decision_id: v.id("session_decisions"), role_id: v.id("org_roles") },
  handler: (ctx, args) => rehearSilentCore(ctx, args.decision_id, args.role_id, Date.now()),
});

const STRANDED_PAGE = 100;

// The same hand-up for a card whose lapse has come and gone: one a role heard before the lapse was scheduled, or one the
// role could answer then and cannot now. Hourly (crons.ts), a page of open cards at a time, past their window and in no
// person's queue; a card with a role that may answer it stays there, as handUpLapsedCore reads it.
export async function handUpStrandedCore(ctx: Ctx, now: number, cursor: string | null = null): Promise<{ stranded: string[]; next?: string }> {
  const { page, isDone, continueCursor }: { page: DecisionRow[]; isDone: boolean; continueCursor: string } = await ctx.db
    .query("session_decisions")
    .withIndex("by_status_created", (q: any) => q.eq("status", "pending").lt("created_at", now - HOP_DEADLINE_MS))
    .paginate({ cursor, numItems: STRANDED_PAGE });
  const stranded: string[] = [];
  for (const row of page) {
    if (!row.hops?.length || (row.passed_to?.at ?? 0) >= now - HOP_DEADLINE_MS) continue;
    const queued = await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", row._id)).first();
    if (queued || (await heldToAnswer(ctx, row))) continue;
    stranded.push(row.short_id ?? String(row._id));
    await handUp(ctx, row, now);
  }
  return { stranded, ...(isDone ? {} : { next: continueCursor }) };
}

export const handUpStranded = internalMutation({
  // `now` stays the first page's: a cursor belongs to one range of the index.
  args: { cursor: v.optional(v.string()), now: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const done = await handUpStrandedCore(ctx, now, args.cursor ?? null);
    if (done.next !== undefined) await ctx.scheduler.runAfter(0, internal.sessionDecisions.handUpStranded, { cursor: done.next, now });
    return done;
  },
});
// ── Answers ───────────────────────────────────────────────────────────────────
// Verdict shape, the asker's answer label and per-kind validation live in
// lib/decisionVerdict.ts (pure, no ctx).
export { answerLabel, normalizeVerdict, verdictOfRow, type Verdict };
// signed_in: a person answering from the app with their own sign-in (the
// web's resolve and dispatch rail), never through an api token, which the
// session that asked holds too. presence: the grant string a passkey
// confirmation handed that person's client (passkeys.ts presenceBegin). Only
// Vault's Ask first reads that (secretApprovalRefusal). texted: a text from
// the person's own number (channels/linqInbound.ts), which counts for a Ship
// (lib/decisionAccess answeredInPerson) and for nothing that asks a sign-in.
export type AnsweredBy = { kind: "user" | "role" | "policy"; id: string; user_id?: Id<"users">; grant_id?: Id<"decision_grants">; via?: Id<"conversations">; agent_tab?: boolean; signed_in?: boolean; texted?: boolean; presence?: string; plan_review?: boolean };
export const HOSTED_ANSWER_REFUSED = "Only the owner can answer a hosted assistant's question";

// A hosted conversation's question is its consent gate
// (docs/architecture/hosted-assistant.md): only the conversation's owner
// answers or dismisses it, in person. An asked teammate, a role under a grant
// and a stack default are all refused. Every resolve path checks this before
// it writes: finalizeAnswer (CLI, web resolve, a run's gate, a stack
// default), answerCore (so the CLI gets the reason back as an error), the
// stack's auto default (which skips the row) and the web's dispatch rail. Returns why the answer is refused, or null.
export async function hostedAnswerRefusal(ctx: Ctx, row: { conversation_id?: Id<"conversations"> }, by: AnsweredBy): Promise<string | null> {
  const conversation: any = row.conversation_id ? await ctx.db.get(row.conversation_id) : null;
  if (!conversation || !isHostedAgentType(conversation.agent_type)) return null;
  if (by.kind !== "user" || String(by.user_id) !== String(conversation.user_id)) return HOSTED_ANSWER_REFUSED;
  return carriedByAgent(by) ? HOSTED_ANSWER_IN_PERSON : null;
}

export const FOLDER_MOVE_ANSWER_REFUSED = "Only the session's owner answers a folder move card, on the web or the phone";

// A folder move's card (lib/folderMove.ts) moves who can see the session, so
// only its owner's own click, signed in on the web or the phone, answers or
// dismisses it: never a teammate, a role under a grant, a stack default, a
// session answering for them, or the moved session's own `cast decide answer`.
async function folderMoveCardRefusal(ctx: Ctx, row: DecisionRow, by: AnsweredBy): Promise<string | null> {
  const conversation: any = row.conversation_id ? await ctx.db.get(row.conversation_id) : null;
  if (!conversation?.folder_move || String(conversation.folder_move.card_id) !== String(row._id)) return null;
  if (by.kind === "user" && by.signed_in && String(by.user_id ?? "") === String(conversation.user_id) && !carriedByAgent(by)) return null;
  return FOLDER_MOVE_ANSWER_REFUSED;
}
// Every refusal a resolve path checks before it writes: a hosted
// conversation's question is its owner's, and a Vault Ask first decision is a
// signed-in person's, whose Approve takes a passkey (secretApprovalRefusal,
// which reads the verdict for that). Returns why, or null.
export async function answerRefusal(ctx: Ctx, row: DecisionRow, by: AnsweredBy, verdict?: Pick<Verdict, "status" | "answer_index" | "answer_text">): Promise<string | null> {
  return refusalOnRoute(by, async (by) => (await hostedAnswerRefusal(ctx, row, by)) ?? planReviewRefusal(row, by, verdict) ?? (await folderMoveCardRefusal(ctx, row, by)) ?? priorityCardRefusal(row, by) ?? (await secretApprovalRefusal(ctx, row, by, verdict)) ?? (await accessAskRefusal(ctx, row, by as any, verdict as any)) ?? (await commandRunRefusal(ctx, row as any, by, carriedByAgent(by) ? AGENT_TAB_REFUSED : null, verdict)) ?? (await approvalCardRefusal(ctx, row as any, by, verdict)) ?? (await landingShipRefusal(ctx, row, by, verdict)));
}
// The one place a decision is resolved, for every path (web resolve, CLI
// answer, a role under a grant, a stack auto default, a dismissal). First
// writer wins: a row that is no longer open is left alone. A card still with
// its readers takes its own people's answer (takesAnswerFrom) and no other.
//
// deliver: send the answer into the asking session as the "Decision: …" user
// message. The web client does that itself (store answerDecision), so the web
// path passes false; every server-side answer passes true.
export async function finalizeAnswer(
  ctx: Ctx,
  row: DecisionRow,
  verdict: Verdict,
  by: AnsweredBy,
  opts: { deliver: boolean; now?: number },
): Promise<{ already_resolved: boolean; answer_label?: string; delivered?: boolean; resumed_run?: boolean }> {
  if (!takesAnswerFrom(row, by.kind === "user" ? by.user_id : null)) return { already_resolved: true };
  const refusal = await answerRefusal(ctx, row, by, verdict);
  if (refusal) throw new Error(refusal);
  const now = opts.now ?? Date.now();
  const label = answerLabel(row, verdict);
  await ctx.db.patch(row._id, {
    status: verdict.status,
    answer_index: verdict.answer_index,
    answer_text: verdict.answer_text,
    answer_json: verdict.answer_json,
    resolved_at: now,
    resolved_by: by.user_id,
    answered_by: answeredByStamp(by),
    grant_id: by.grant_id,
  });
  if (by.via) await makePermanent(ctx, by.via, "decision"); // the answer names the session that carried it
  const consumed = await settleResolution(ctx, row, verdict, by, now);
  // A decision bound to a run (the-line.md L4) is never delivered by a
  // client, so the server delivers it unless the run consumed it as its
  // open gate (the runner's poll reads gate_response instead). A failure
  // gate on a run that is already failed is still delivered to its asker.
  // A silent card (a pointer) is cleared by the answer and delivers nothing.
  const delivered = (opts.deliver || !!row.workflow_run_id) && !consumed && !row.silent
    && await deliverAnswer(ctx, row, verdict, by);
  // `resumed_run` tells a caller the run took the answer (the-line.md L4), so
  // the CLI can say "the run resumes" instead of promising a message.
  return { already_resolved: false, answer_label: label, delivered, resumed_run: consumed };
}

// The "Decision: …" user message into the asking session, the one delivery
// for every server path (finalizeAnswer, settleClientResolution).
async function deliverAnswer(ctx: Ctx, row: DecisionRow, verdict: Verdict & { answer_unconfirmed?: string[] }, by: Pick<AnsweredBy, "kind" | "user_id">, detail?: string, clientId = decisionAnswerClientId(String(row._id), row.reopened_from?.at)): Promise<boolean> {
  const label = answerLabel(row, verdict);
  if (verdict.status !== "answered" || !label) return false;
  const conversation = await ctx.db.get(row.conversation_id);
  // The answer stands on the card; a session someone finished is not reopened by a teammate's.
  if (!conversation || (by.user_id && await refusedAsDone(ctx, by.user_id, conversation))) return false;
  const answer = formatDecisionAnswer({ id: String(row._id), question: row.question, answer: label, detail });
  await enqueuePendingMessage(ctx, conversation, by.user_id ?? conversation.user_id, {
    content: [answer, ...(await answerNotes(ctx, { ...row, answer_json: verdict.answer_json, answer_unconfirmed: verdict.answer_unconfirmed }))].join("\n\n"),
    client_id: clientId,
    human: by.kind === "user",
    // Only the owner answers a hosted conversation's question
    // (hostedAnswerRefusal), so this always wakes it as an approval; every
    // other conversation ignores the cause. It is a scheduling hint, never
    // consent: a hosted turn executes a write only after reading its
    // session_decisions row.
    wake_cause: "approval",
  });
  return true;
}

// A gate decision resumes its run (the-line.md L4): gate_response is the
// chosen option's gate key (gate_choices[i].key, by option index) or the
// typed text, and the run goes back to running so the runner's poll picks
// it up. A dismissed gate has no answer for the run to route on, so the run
// fails the same way a withdrawn gate does. Every resolve path (server
// answers through finalizeAnswer, the web's dispatch patch through
// settleClientResolution) lands here, so the run cannot miss an answer.
// Returns true when the run consumed the answer (it was paused on this
// decision); a decision on a run that is past it, or failed, is not consumed
// and is delivered to its asker like any other.
async function settleGateRun(ctx: Ctx, row: DecisionRow, verdict: Verdict, by: AnsweredBy, now: number): Promise<boolean> {
  if (!row.workflow_run_id) return false;
  const run = await ctx.db.get(row.workflow_run_id);
  if (!run || run.status !== "paused") return false;
  if (String(run.gate_decision_id ?? "") !== String(row._id)) return false;
  if (verdict.status !== "answered") {
    await ctx.db.patch(run._id, { ...endRunFields(run, "failed", now), fail_reason: "gate dismissed", updated_at: now });
    return true;
  }
  // A merge yes from outside the card's owner set answers nothing: the run goes back to its presenter, who asks the
  // right people again, as for a card taken back (runner.ts pollGate).
  const gate = gateAnswerOf(verdict, answerLabel(row, verdict), run.gate_choices ?? [], (await pinnedGateChoices(ctx, run)) ?? []);
  if (approvalOutsideOwners(row, verdict, by, gate)) {
    await ctx.db.patch(run._id, { ...endRunFields(run, "failed", now), fail_reason: GATE_PRESENT_AGAIN, updated_at: now });
    await ctx.db.patch(row._id, { gate_routed_at: now }); // spent: no later pass of the gate takes it up (standingCard)
    return true;
  }
  // A run paused here on CI's word that the change edits CI: an answer from the owner set records the CI files a Ship
  // approves (lib/ciApproval.ts); an outside yes, bounced above, records none.
  const ciEdit = ciEditStamp(run);
  if (ciEdit) await ctx.db.patch(row._id, { ci_edit: ciEdit });
  await ctx.db.patch(run._id, { gate_response: gate.response, status: "running", updated_at: now });
  return true;
}

// The side effects every resolution carries, whoever wrote it: the people's
// inbox rows close, a reopened granted answer is scored, the stack closes when
// this was its last member. Shared by finalizeAnswer (server answers) and the
// web's generic dispatch patch (settleClientResolution), so the two paths
// cannot drift. Returns whether a run consumed the answer as its open gate.
async function settleResolution(ctx: Ctx, row: DecisionRow, verdict: Verdict, by: AnsweredBy, now: number): Promise<boolean> {
  await retireUntilWake(ctx, row);
  await setInboxStatus(ctx, row._id, "done");
  await stopSparedReaders(ctx, row);
  await scoreOverride(ctx, row, verdict, by, now);
  await closeStackIfDone(ctx, row.stack_id, row._id, now);
  // An answered card gate is recorded and learned from (LE12); a trial's answer only records what the person would have done.
  if (!row.trial) await learnFromCardGate(ctx, row, verdict, by.user_id);
  // Its "card waiting" notice stops claiming a card waits (LE16), and so does its phone notice (lib/decisionPush.ts).
  await settleCardWaiting(ctx, row);
  const holderId = row.holder?.kind === "user" ? row.holder.id : null;
  await settleDecisionWaiting(ctx, row.conversation_id, [...(row.asked_user_ids ?? []), row.user_id, ...(holderId ? [holderId] : [])]);
  // A trial card reads its decision's answer; its row only learns the run is past it.
  if (row.trial) await settleTrialCard(ctx, row._id, verdict.status, now);
  await noticeAnsweredForPeople(ctx, row, verdict, by);
  // An expectations proposal's card applies or drops it (LM5).
  await settleExpectationCard(ctx, row, verdict, by, now);
  // A priority change card writes the changes its person ticked (lib/priorityCardApply.ts).
  await settlePriorityCard(ctx, row, verdict, by, now);
  // The admins' "Who decides for which areas?" card applies its answer (decisionAreas.ts).
  await settleAreasCard(ctx, row, verdict, by, now);
  // A folder move's card moves the session, or back, when its owner answers (lib/folderMove.ts).
  await settleFolderMoveCard(ctx, row, verdict, by);
  // A Vault Ask first read's decision grants or denies that session (vault.md).
  await settleSecretApproval(ctx, row, verdict, by, now);
  // A Vault access ask gives or declines (lib/secretAccessAsks.ts), checked again whoever answered.
  await settleAccessAsk(ctx, row, verdict, by as any, now);
  // A person's Ship on a run's card approves its change; a Revise or Drop revokes the run's approvals (changeApprovals.ts).
  await settleCardApproval(ctx as any, row as any, verdict, by, now);
  // Tasks waiting on this decision settle (task-graph.md TG2).
  await scheduleDecisionSettle(ctx as any, row, by);
  // A task its changes had finished but for this question closes now (changes.md CH8).
  if (row.change_id || (row.task_id && (await ctx.db.query("code_changes").withIndex("by_task", (q: any) => q.eq("task_id", row.task_id)).first()))) await ctx.scheduler.runAfter(0, internal.codeChangesSweep.settle, { ...(row.change_id ? { change_id: row.change_id } : {}), ...(row.task_id ? { task_id: row.task_id } : {}) });
  // A dormant pin waiting on a person ends with its card, or acts on the card that asked its own person about it (lib/personWait.ts).
  await settlePersonWaitCard(ctx as any, row, verdict, by, now);
  // A dismissal delivers no message, so a hosted turn parked on this
  // question is woken here to read the declined row and move on. An answer
  // wakes through its delivered message (deliverAnswer).
  if (verdict.status === "dismissed") {
    const conversation = await ctx.db.get(row.conversation_id);
    if (conversation) await wakeHostedConversation(ctx, conversation, "approval");
  }
  // A Run (`cast decide --run`) goes to the session's machine; its answer is delivered with the result (lib/commandRuns.ts).
  const ran = await settleCommandRun(ctx, row as any, verdict, by, now, async (detail) => { await deliverAnswer(ctx, row, verdict, by, detail); });
  return (await settleGateRun(ctx, row, verdict, by, now)) || ran;
}

// What the asking session reads when its Run ends: the Run answer, with the
// command's result after the tag.
const deliverRunResult = (ctx: Ctx) => async (row: DecisionRow, detail: string) => {
  const conversation = await ctx.db.get(row.conversation_id);
  const index = row.options.findIndex((o) => o.label === RUN_OPTION);
  await deliverAnswer(ctx, row, { status: "answered", answer_index: index }, { kind: "user", user_id: row.resolved_by ?? conversation?.user_id }, detail);
};

// The machine that ran a `cast decide --run` command reports it (daemon run_cast).
export const reportCommandRun = mutation({
  args: {
    api_token: v.string(),
    decision_id: v.id("session_decisions"),
    state: v.union(v.literal("running"), v.literal("done"), v.literal("failed")),
    exit_code: v.optional(v.number()),
    output: v.optional(v.string()),
  },
  handler: async (ctx, { api_token, ...args }) => {
    const auth = await verifyApiToken(ctx, api_token);
    if (!auth) throw new Error("Unauthorized");
    return await applyCommandRunReport(ctx, auth.userId, args, deliverRunResult(ctx) as any);
  },
});

// A run_cast the machine could not take (an old daemon's "Unknown command",
// bad args): the card says so and the session hears it (users.reportCommandResult).
export const failCommandRun = internalMutation({
  args: { user_id: v.id("users"), decision_id: v.string(), error: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("session_decisions", args.decision_id);
    if (!id) return;
    await applyCommandRunReport(ctx, args.user_id, { decision_id: id, state: "failed", output: `The machine did not run it: ${args.error}` }, deliverRunResult(ctx) as any).catch(() => {});
  },
});

// Any reader of a decision may answer it, not only the people it was asked
// of (userMayRead); hosted conversations keep their owner-only rule
// (hostedAnswerRefusal). When someone outside the people acts, the people
// hear who answered for them, so an answer they did not give never lands
// unannounced.
async function noticeAnsweredForPeople(ctx: Ctx, row: DecisionRow, verdict: Verdict, by: AnsweredBy) {
  if (by.kind !== "user" || !by.user_id) return;
  const people = (row.asked_user_ids ?? [row.user_id]).map(String);
  if (people.includes(by.id)) return;
  const question = row.question.length > 120 ? `${row.question.slice(0, 117)}...` : row.question;
  const label = answerLabel(row, verdict);
  await emitNotification(ctx as any, {
    event_type: "decision_answered_for_you",
    actor_user_id: by.user_id,
    entity_type: "conversation",
    entity_id: String(row.conversation_id),
    conversation_id: row.conversation_id,
    message: verdict.status === "dismissed" || !label
      ? `dismissed "${question}" for you`
      : `answered "${question}" for you: ${label}`,
    ...(row.short_id ? { link: `/decisions/${row.short_id}` } : {}),
    recipient_ids: people.map((id) => ctx.db.normalizeId("users", id)).filter((id): id is Id<"users"> => !!id),
  });
}

// A web client resolved the row through the dispatch collection patch (the store's answerDecision) and already sent the
// answer into the session, so nothing is delivered here; the row gets its answered_by stamp and the shared side effects.
// `row` is the PRE-patch row. The client never sends the answer of a decision bound to a run (the-line.md L4) or one with
// a recorded route (lib/answerRoute.ts), which may be refused: the server delivers those unless the run consumed them.
export async function settleClientResolution(
  ctx: Ctx,
  row: DecisionRow,
  patch: { status?: string; answer_index?: number; answer_text?: string; answer_json?: any; answer_unconfirmed?: string[] },
  userId: Id<"users">,
  now: number,
  opts: { presence?: string; agentTab?: boolean } = {},
) {
  if (patch.status !== "answered" && patch.status !== "dismissed") return;
  const open = takesAnswerFrom(row, userId);
  const detail = opts.agentTab && !open ? newAnswerDetail(row, patch, answerLabel(row, patch as Verdict), answerLabel(row, { ...row, status: "answered" } as Verdict)) : null;
  // The app sends the answer itself: one that got here before this row could mark it gets its note as a message of its own.
  // An answer the server sends carries the note (answerNotes), and one that came before had it already.
  const noted = opts.agentTab && (open || !!detail || !!row.answer_unconfirmed?.length);
  const late = patch.answer_unconfirmed && !noted ? await lateUnconfirmedNote(ctx, { ...row, ...patch } as DecisionRow) : null;
  const asker = late ? await ctx.db.get(row.conversation_id) : null;
  if (late && asker) await enqueuePendingMessage(ctx, asker, userId, { content: late, client_id: `decision-note:${row._id}:${now}` });
  const by: AnsweredBy = { kind: "user", id: String(userId), user_id: userId, signed_in: true, presence: opts.presence, ...(opts.agentTab ? { agent_tab: true } : {}) };
  // A person changing an answer on record (answerOpenToChange): the client sent the new answer into the session, and the
  // side effects already ran when the row first settled, so the row only learns who answered last, and the waits it met
  // carry the new answer (taskWaits.restateAnswer).
  if (!open) {
    if (patch.status === "answered" && answerOpenToChange(row)) {
      await ctx.db.patch(row._id, { answered_by: answeredByStamp(by), resolved_by: userId, resolved_at: now });
      await scheduleDecisionSettle(ctx as any, row, { user_id: userId });
      // newAnswerDetail told a change from a repeat, so its id only has to be its own.
      if (detail) await deliverAnswer(ctx, row, patch as Verdict, by, detail, `decision-change:${row._id}:${crypto.randomUUID()}`);
      await putInAnswerersInbox(ctx, row, patch, userId);
    }
    return;
  }
  const verdict: Verdict = {
    status: patch.status,
    answer_index: patch.answer_index,
    answer_text: patch.answer_text,
    answer_json: patch.answer_json,
  };
  await ctx.db.patch(row._id, { answered_by: answeredByStamp(by), resolved_by: userId, resolved_at: now });
  const consumed = await settleResolution(ctx, row, verdict, by, now);
  if ((row.workflow_run_id || (opts.agentTab && !row.silent)) && !consumed) await deliverAnswer(ctx, row, { ...verdict, answer_unconfirmed: patch.answer_unconfirmed }, by);
  await putInAnswerersInbox(ctx, row, patch, userId);
}

// The dispatch rail's pending guard (first writer wins on every rail): a
// resolution patch on a row that is no longer pending is dropped whole, so a
// web answer cannot overwrite what a role already wrote. The one exception is
// a person changing an answer on record (answerOpenToChange): the new answer
// reaches the agent as one more message and changes its course.
// Pure, so it is unit tested without the dispatch mutation.
const RESOLUTION_FIELDS = ["status", "answer_index", "answer_text", "answer_json", "resolved_at"];
export function guardClientResolution(doc: { status?: string; blocking?: boolean; workflow_run_id?: unknown; answered_by?: { kind: string } | null; asked_user_ids?: unknown[]; user_id?: unknown }, safe: Record<string, any>, userId?: unknown): Record<string, any> {
  if (takesAnswerFrom(doc, userId)) return safe;
  if (safe.status === "answered" && answerOpenToChange(doc as any)) return safe;
  return RESOLUTION_FIELDS.some((f) => f in safe) ? {} : safe;
}

// Whether a signed-in person may resolve this row from the web: the shared rule (shared/contracts/decisionChecking), which
// the plan page judges its buttons by as well.
export { personMayResolve };

export async function setInboxStatus(ctx: Ctx, decisionId: Id<"session_decisions">, status: "pending" | "done") {
  const rows = await ctx.db
    .query("decision_inbox")
    .withIndex("by_decision", (q: any) => q.eq("decision_id", decisionId))
    .collect();
  for (const r of rows) if (r.status !== status) await ctx.db.patch(r._id, { status, status_at: Date.now() });
}

// Override tracking (D2): a person answering a reopened granted decision
// differently is an override; two in a row revoke the grant. An agreement
// resets the streak.
async function scoreOverride(ctx: Ctx, row: DecisionRow, verdict: Verdict, by: AnsweredBy, now: number) {
  if (by.kind !== "user" || !row.reopened_from || verdict.status === "withdrawn") return;
  const grant = await ctx.db.get(row.reopened_from.grant_id);
  if (!grant || grant.revoked_at) return;
  const agreed = verdict.status === "answered" && verdict.answer_index === row.reopened_from.answer_index;
  if (agreed) {
    if (grant.override_streak) await ctx.db.patch(grant._id, { override_streak: 0 });
    return;
  }
  const streak = (grant.override_streak ?? 0) + 1;
  if (streak >= 2) {
    await ctx.db.patch(grant._id, {
      override_streak: streak,
      revoked_at: now,
      revoked_reason: `overridden ${streak} times in a row (last: ${row.short_id ?? row._id})`,
    });
  } else {
    await ctx.db.patch(grant._id, { override_streak: streak });
  }
}

// A stack is done when every member is resolved. `resolvingId` is the row
// being patched in this same transaction (its status is already written).
async function closeStackIfDone(ctx: Ctx, stackId: Id<"decision_stacks"> | undefined, resolvingId: Id<"session_decisions">, now: number) {
  if (!stackId) return;
  const stack = await ctx.db.get(stackId);
  if (!stack || stack.status === "done") return;
  for (const id of stack.decision_ids) {
    if (id === resolvingId) continue;
    const d = await ctx.db.get(id);
    if (d && (d.status === "pending" || d.status === "checking")) return;
  }
  await ctx.db.patch(stackId, { status: "done", updated_at: now });
}

// ── Ask ───────────────────────────────────────────────────────────────────────

export type AskArgs = {
  /** The asking session, by any ref. Server code that holds the conversation passes its _id: a session id can sit on two
   *  conversations and is then refused (ambiguousCallerRef). */
  session_id: string;
  question: string;
  options: Array<{ label: string; description?: string; body_md?: string; evidence?: { label: string; url: string }[]; cost?: string; risk?: string; page_slug?: string; shots?: DesignShot[]; route?: string }>;
  context_md?: string;
  report_slug?: string;
  /** How the screen a design card asks about looks today (contracts/designCard). */
  today_shots?: DesignShot[];
  /** A change card (LE10) the decision is about; rendered natively by the web. */
  card?: ChangeCard;
  /** A cast command for a person to run (`cast decide --run`): the line as the agent wrote it, parsed here (commandRun.ts). */
  run?: string;
  /** Where `run` runs (`cast decide --run --on`): `laptop`, or a machine's label, name or id (runDeviceFor). Absent: the asking session's machine. */
  run_on?: string;
  blocking?: boolean;
  plan_review?: { plan_id: Id<"plans">; round: number; hash: string };
  /** A pointer card: answering resolves it and delivers nothing into the
   *  asking session (a staffing proposal's queue card, org-staffing.md S4). */
  silent?: boolean;
  default_option?: number;
  /** How much getting it answered matters, 1-5, and the one-line why (shared/contracts/decisionImpact.ts). */
  impact?: number;
  impact_reason?: string;
  until?: UntilInput;
  kind?: DecisionKind;
  category?: string;
  doc_md?: string;
  form?: { fields: Array<{ key: string; label: string; type: "text" | "number" | "select" | "bool"; options?: string[] }> };
  task?: string;
  station?: string;
  stack?: string;
  // A gate on the line (the-line.md L4): the run this question pauses and
  // the node that asked. Set by workflow_runs.pauseAtGate and the runner's
  // failure gates; finalizeAnswer resumes the run.
  workflow_run_id?: Id<"workflow_runs">;
  gate_node_id?: string;
  /** Who answers, named: a person's name, email or id in the session's
   *  workspace (`cast decide --to`, the morning agenda of org-staffing.md
   *  S31). The card goes to those people alone; no role hears it. */
  to?: string[];
  /** A trial project's question asked by a run's own conversation rather than a station (lineTrial.askTrialGate). A station of a trial run is noticed without it. */
  trial?: boolean;
  /** The asker starts the card's independent readers (`cast decide` does, cli decideCheck.ts): the card waits in
   *  `checking` until both pass it (READER_ANGLES). Honoured only for a card with a page (readCheckApplies). */
  check?: boolean;
  /** Always its own card, never a rewrite of an open one asked in the same words: two Vault reads may give one reason for
   *  different secrets. Set by the server, never by a caller. */
  distinct?: boolean;
  /** The station whose work this decision is about, when another session asks it (a proposal's decision re-asked): it routes as that station's. Set by the server, never by a caller. */
  as_station?: any;
};

// The ask, as a plain function so tests drive it against the fake db.
export async function askCore(ctx: Ctx, auth: { userId: Id<"users"> }, args: AskArgs): Promise<any> {
  // A run request is always the same card: the command, Run or Don't run.
  const parsedRun = args.run !== undefined ? parseRunCommand(args.run) : null;
  if (parsedRun && "error" in parsedRun) return { error: parsedRun.error };
  if (parsedRun) args = { ...args, options: RUN_OPTIONS.map((o) => ({ ...o })), kind: "single", form: undefined, default_option: undefined, blocking: true };
  const kind: DecisionKind = args.kind ?? "single";
  const shapeError = validateShape(kind, args) ?? invalidImpact(args.impact) ?? invalidUntil(args.until, Date.now()) ?? (await missingOptionPage(ctx, args.options));
  if (shapeError) return { error: shapeError };

  const asking = await writingSessionOfRef(ctx, args.session_id, auth.userId);
  const conversation = asking.conversation;
  if (!conversation) return { error: asking.error ?? "Session not found" };
  let run_pages: DecisionRow["run_pages"];
  const noShots = await shotsRefusal(ctx, args, [conversation.user_id, auth.userId]);
  if (noShots) return { error: noShots };
  if (conversation.user_id.toString() !== auth.userId.toString()) {
    // A run on another account's machine (a role's run on the team's line pool) asks its own decisions through the
    // session that started it, the role's standing session, as that session's account (as pauseAtGateCore does).
    if (!(await runAsksThrough(ctx, auth.userId, args.workflow_run_id, conversation._id))) return { error: "Unauthorized: not your session" };
    const slugs = decisionPageSlugs(args as any);
    if (slugs.length) run_pages = { by: auth.userId, slugs };
    auth = { userId: conversation.user_id };
  }

  const now = Date.now();

  const bound = await resolveDecisionBindings(ctx, auth.userId, args, { write: true });
  if ("error" in bound) return bound;
  // A station of a trial run asks into the trial (lib/trialDecision): the run's
  // task, the trial's one stack, and nobody's queue, inbox or ladder.
  // A decision about a station's work asked by another session (a proposal re-asked, AskArgs.as_station) routes as that station's.
  const station = (await trialStationOf(ctx, conversation)) ?? (args.as_station ? await trialStationOf(ctx, args.as_station) : null);
  // A trial decision is a station's: a session outside the run (the plan driving it) cannot post one for it.
  if (args.trial && !station) return { error: "Only a station of the trial run (a session nested under its primary conversation) asks its decision" };
  const trialProject = station?.project ?? null;
  const task = bound.task ?? station?.task ?? null;
  const stack = trialProject ? await trialStackOf(ctx, trialProject, now) : bound.stack;
  if (trialProject) await gateTrialPages(ctx, trialProject, [args.report_slug, ...args.options.map((o) => o.page_slug)], now);

  const run = parsedRun ? await waitingRun(ctx, auth.userId, conversation, parsedRun.argv, args.run_on, now) : undefined;
  if (run && "error" in run) return run;

  // Re-asking the same question from the same session updates the open row
  // instead of stacking duplicates (an agent may retry after a crash). A
  // priority card only sits in the session: it is its person's, never the session's own ask.
  // A card still with its readers is open too: asking it again rewrites it.
  const openRows: DecisionRow[] = (await Promise.all(OPEN_DECISION_STATUSES.map((status) => ctx.db.query("session_decisions")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversation._id).eq("status", status)).collect())))
    .flat().filter((r: DecisionRow) => !isPriorityCard(r));
  // Earlier asks still open in this session: the poster is the one party who
  // can withdraw the ones the work has moved past, so the response names them.
  const staleOpen = (excludeId?: string) =>
    openRows
      .filter((r) => r._id !== excludeId)
      .map((r) => ({
        id: r._id,
        short_id: r.short_id,
        question: r.question,
        created_at: r.created_at,
        messages_since:
          r.asked_message_count !== undefined ? Math.max(0, conversation.message_count - r.asked_message_count) : undefined,
      }));

  // A run's gate never takes a card another run holds, even from the same session in the same words (two Ship runs a
  // session started both ask "This change edits CI: merge it?"): one run taking the other's open card sent the answer
  // to one and left the other paused on a card it no longer held. A session's own re-ask (no run named) still updates
  // its open card, a run's station re-asking the card its gate took up included.
  const otherRuns = (r: DecisionRow) => !!args.workflow_run_id && !!r.workflow_run_id && String(r.workflow_run_id) !== String(args.workflow_run_id);
  const existing = args.distinct ? undefined : openRows.find((r) => r.question === args.question && !otherRuns(r) && sameReviewCard(r.plan_review, args.plan_review));
  const vault = existing ? await vaultFiled(ctx, existing._id) : null;
  if (vault) return { error: `${vault} cannot be asked again: it is open as ${existing!.short_id}` };
  // Who may answer (D1): the run's own asks take the flow's category; a card a session of the run posts, or one a gate
  // took up, is a person's unless the gate says otherwise; a re-ask keeps the open card's category.
  const assigned = categoryFor(args.category, {
    current: existing ? existing.category : null,
    runDeclares: !!args.workflow_run_id,
    runs: !!args.workflow_run_id || !!existing?.workflow_run_id || !!(await runOfStation(ctx, conversation)),
  });
  // Running a command in the person's name is always the person's (never a role's under a grant).
  const category = parsedRun && !isProtectedCategory(assigned) ? "access" : assigned;
  const docId = args.doc_md ? await upsertDecisionDoc(ctx, auth.userId, conversation, args.question, args.doc_md, now, existing?.doc_id) : undefined;
  const routed = await routeFor(ctx, conversation, now, task, args.as_station);
  // A hosted conversation asks its owner only, so an address (--to) is ignored.
  const named = args.to?.length && !isHostedAgentType(conversation.agent_type)
    ? await resolveAskedPeople(ctx, conversation, args.to)
    : null;
  if (named && "error" in named) return named;
  // A run request is the session's people's alone, like a named card: no role hears it and no area owner takes it.
  const addressed = named ?? (parsedRun || args.plan_review ? { people: routed.people } : null);
  // An addressed card (--to) is the named people's alone: the ladder does not
  // hear it and nobody else is asked.
  const { role, ladder, people: routedPeople, hears } = addressed
    ? { ...routed, ladder: { ...routed.ladder, activeRoles: [], hops: [] }, people: addressed.people, hears: null }
    : routed;
  // Its team (routing): the problem's, else the asking conversation's; a re-ask without a task keeps the one it had.
  const teamTask = task ?? (existing?.task_id ? await ctx.db.get(existing.task_id) : null);
  const team_id = decisionTeamOf(conversation, teamTask);
  // Shared out by area (decisionRouting.ts): the member covering its project owns it; no match keeps the chain's people.
  const areaOwner = await routeByArea(ctx, { conversation, task, category, team_id, addressed: !!addressed, trial: routed.trial, charted: !!routed.role || routed.ladder.hops.length > 0, workflow_run_id: args.workflow_run_id, keep: existing?.asked_user_ids?.[0], now });
  const { people, covering_for } = areaOwner
    ? { people: [areaOwner], covering_for: undefined }
    : await coverPeople(ctx, routedPeople, { conversation, task, category, team_id, addressed: !!addressed, trial: routed.trial, workflow_run_id: args.workflow_run_id, now });
  // Held for its readers: a card asked with them, or a re-ask of a card already in their hands or read before.
  const checked = readCheckApplies({ check: args.check || existing?.check_version !== undefined, report_slug: args.report_slug, run: !!parsedRun, trial: !!trialProject }) || existing?.status === "checking";
  if (existing) {
    await retireUntilWake(ctx, existing);
    // A question a person gave to a teammate or escalated (decisionHandoff.ts) stays theirs when it is asked again.
    const given = existing.passed_to?.kind === "user" ? existing.asked_user_ids ?? [existing.passed_to.id as Id<"users">] : null;
    // The re-ask lands on the open row: text, category and task move with it,
    // a --stack appends it (once), and the holder is recomputed because the
    // category or the stack's delegate may have changed who may answer.
    const joined = stack ? await joinStack(ctx, stack, existing as any, now) : {};
    const followed = await followOptions(ctx, existing as DecisionRow, args.options, now);
    const queue = !!given || (!hears && routed.trial !== "owner");
    const area = await areaHandoff(ctx, existing._id, given ? null : areaOwner, conversation.user_id);
    // Readers' rewrites (decisionReexplain.ts) were of the old words.
    await clearReexplains(ctx, existing._id);
    await ctx.db.patch(existing._id, {
      ...followed,
      // Asked again with readers: a new version, read again before anyone is asked.
      ...(checked ? { ...nextReadFields(existing, undefined), held_delivery: { queue, announce: !area.byArea, carried: false, ...(area.newOwner ? { area_owner: area.newOwner } : {}) } } : {}),
      options: args.options,
      context_md: args.context_md,
      report_slug: args.report_slug, today_shots: args.today_shots,
      run_pages,
      card: args.card,
      run,
      blocking: args.blocking ?? true,
      default_option: args.default_option,
      impact: args.impact ?? existing.impact,
      impact_reason: args.impact !== undefined ? args.impact_reason : existing.impact_reason,
      until: reaskedUntil(existing.until, args.until, now),
      kind,
      category,
      category_proposed: args.category,
      form: args.form,
      ...askedAgain({ ...existing, ...followed }, given ?? people),
      covering_for: given ? existing.covering_for : covering_for,
      ...(docId ? { doc_id: docId } : {}),
      ...(task ? { task_id: task._id, station: args.station ?? task.status_id ?? task.status } : {}),
      ...(args.workflow_run_id ? { workflow_run_id: args.workflow_run_id, gate_node_id: args.gate_node_id, ...(await approvalStampFor(ctx, args.workflow_run_id)) } : {}),
      ...joined,
      ...(trialProject ? { trial: true, hops: ladder.hops } : {}),
      team_id,
      created_at: now,
      asked_message_count: conversation.message_count,
      session_title: conversation.title,
      project_path: conversation.project_path,
    });
    if (checked) await stopReplacedReaders(ctx, existing);
    const open_pages = await takeCardPages(ctx, existing._id, existing);
    if (!checked) await syncDecisionInbox(ctx, existing._id, given ?? people, now, queue, { announce: !area.byArea });
    const updated = await ctx.db.get(existing._id);
    if (!checked && queue && area.newOwner && updated) await noticeAreaOwner(ctx, area.newOwner, updated, conversation.user_id);
    if (updated) await refreshHolder(ctx, updated, now);
    if (!checked) await escalateIfWaitedOn(ctx, existing._id, now);
    await tellSooner(ctx, existing, now);
    return {
      id: existing._id,
      short_id: existing.short_id,
      updated: true,
      ...(checked ? { checking: true, check_version: updated?.check_version } : {}),
      category,
      holder: updated?.holder,
      stack: stack ? { id: stack._id, short_id: stack.short_id } : undefined,
      doc_id: docId,
      ...(open_pages.length ? { open_pages } : {}),
      other_open: staleOpen(existing._id),
    };
  }

  const scopeKeys = scopeKeysFor(role, task, stack?._id);
  const roleIds = ladder.activeRoles.map((r) => r._id);
  const cardToBe = { user_id: conversation.user_id, asked_user_ids: people, options: args.options, workflow_run_id: args.workflow_run_id, card: args.card, team_id, stack_id: stack?._id, scope_keys: scopeKeys };
  const delegate = await actingDelegate(ctx, cardToBe);
  if (delegate) roleIds.push(delegate);
  const { holder, holder_key, grant } = await resolveHolder(ctx, { people, roleIds, category, scopeKeys: await grantScopes(ctx, cardToBe), now });

  const hops = await carriedHops(ctx, conversation._id, task?._id, args.options, ladder.hops);
  const short_id = await nextShortId(ctx.db as any, "sd");
  await makePermanent(ctx, conversation._id, "decision");
  const id: Id<"session_decisions"> = await ctx.db.insert("session_decisions", {
    conversation_id: conversation._id,
    session_id: conversation.session_id ?? args.session_id,
    user_id: conversation.user_id,
    short_id,
    question: args.question,
    context_md: args.context_md,
    kind,
    category,
    category_proposed: args.category,
    doc_id: docId,
    options: args.options,
    form: args.form,
    report_slug: args.report_slug, today_shots: args.today_shots,
    ...(run_pages ? { run_pages } : {}),
    card: args.card,
    ...(run ? { run } : {}),
    ...(args.plan_review ? { plan_review: args.plan_review } : {}),
    blocking: args.blocking ?? true,
    silent: args.silent || undefined,
    ...(trialProject ? { trial: true } : {}),
    default_option: args.default_option,
    ...(args.impact !== undefined ? { impact: args.impact, impact_reason: args.impact_reason } : {}), until: nextUntil(undefined, args.until),
    status: checked ? "checking" : "pending",
    ...(checked ? { check_version: 1, readers: [], checks: [] } : {}),
    task_id: task?._id,
    station: task ? args.station ?? task.status_id ?? task.status : args.station,
    stack_id: stack?._id,
    stack_joined_at: stack ? now : undefined,
    workflow_run_id: args.workflow_run_id,
    gate_node_id: args.gate_node_id,
    ...(await approvalStampFor(ctx, args.workflow_run_id)),
    holder,
    holder_key,
    asked_user_ids: people,
    ...(covering_for ? { covering_for } : {}),
    hops,
    scope_keys: scopeKeys,
    team_id,
    ...(addressed ? { addressed: true } : {}),
    created_at: now,
    asked_message_count: conversation.message_count,
    session_title: conversation.title,
    project_path: conversation.project_path,
  });
  const open_pages = await takeCardPages(ctx, id);
  // The role hears first; when it cannot, the decision is the people's.
  // A role whose recommendation carried over from the card this one replaces has said its piece: the people see it now.
  const carried = !!hears && hops.some((h) => String(h.role_id) === String(hears._id) && h.recommendation !== undefined);
  // A card shared out by area rings through noticeAreaOwner, which never tells the asker's own person.
  const delivery = heldDeliveryOf({ hears, carried, areaOwner, ownerTrial: routed.trial === "owner", askerUser: conversation.user_id });
  if (stack) await joinStack(ctx, stack, { _id: id, stack_id: stack._id, scope_keys: scopeKeys }, now);
  if (!args.workflow_run_id) await followStationCard(ctx, conversation, id, now);
  // A card with its readers is told to nobody yet: what would be told waits on it until it passes (readVerdictCore).
  // A card on a task others already wait on is escalated as it reaches people.
  const asked = { _id: id, short_id, question: args.question, conversation_id: conversation._id, user_id: conversation.user_id, task_id: task?._id };
  const woken = checked ? [] : await deliverCard(ctx, asked, people, delivery, now);
  if (checked) await ctx.db.patch(id, { held_delivery: delivery });

  return {
    id,
    short_id,
    updated: false,
    ...(open_pages.length ? { open_pages } : {}),
    category,
    holder,
    grant_id: grant?._id,
    people: people.length,
    ladder: ladder.hops.map((h) => ({ role_id: h.role_id, skipped: h.note, woken: woken.includes(h.role_id) })),
    task: task ? { id: task._id, short_id: task.short_id, station: args.station ?? task.status_id ?? task.status } : undefined,
    stack: stack ? { id: stack._id, short_id: stack.short_id } : undefined,
    doc_id: docId,
    other_open: staleOpen(),
    ...(checked ? { checking: true, check_version: 1 } : {}),
  };
}

export const ask = mutation({
  args: {
    api_token: v.string(),
    session_id: v.string(),
    question: v.string(),
    options: v.array(optionValidator),
    context_md: v.optional(v.string()),
    report_slug: v.optional(v.string()), today_shots: v.optional(shotsValidator),
    card: v.optional(v.any()),
    run: v.optional(v.string()),
    run_on: v.optional(v.string()),
    blocking: v.optional(v.boolean()),
    default_option: v.optional(v.number()),
    impact: v.optional(v.number()),
    impact_reason: v.optional(v.string()),
    until: v.optional(untilInput),
    kind: v.optional(kindValidator),
    category: v.optional(v.string()),
    doc_md: v.optional(v.string()),
    form: v.optional(formValidator),
    task: v.optional(v.string()),
    station: v.optional(v.string()),
    stack: v.optional(v.string()),
    // the-line.md L4: the runner's failure gates bind their decision to the run.
    workflow_run_id: v.optional(v.id("workflow_runs")),
    gate_node_id: v.optional(v.string()),
    to: v.optional(v.array(v.string())),
    // An expectations proposal (`cast decide --proposal xp-N`): the session's
    // own decision about it, whose answer applies or closes it.
    proposal: v.optional(v.string()),
    // The asker starts the card's readers (cli decideCheck.ts): it waits in `checking` until they pass it.
    check: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    // A run's card approves or takes back its change (settleCardApproval), so only the account driving the run ties one to it.
    const forRun = args.workflow_run_id ? await ctx.db.get(args.workflow_run_id) : null;
    if (args.workflow_run_id && String(forRun?.user_id ?? "") !== String(auth.userId)) return { error: "Unauthorized: not your run" };
    const pageless = pagelessCardRefusal(args); if (pageless) return { error: pageless };
    const closed = args.workflow_run_id ? null : await closedTaskRefusal(ctx, args.task); if (closed) return { error: closed };
    const { api_token: _t, proposal: proposalRef, ...rest } = args;
    const target = proposalRef ? await proposalToAsk(ctx, auth.userId, proposalRef, rest.options) : null;
    if (target && "error" in target) return target;
    const proposer = target?.proposal.conversation_id ? await ctx.db.get(target.proposal.conversation_id) : null;
    const asked = await askCore(ctx, auth, { ...(rest as AskArgs), ...(proposer ? { as_station: proposer } : {}) });
    if (!target || asked?.error) return asked;
    const now = Date.now();
    const row = await ctx.db.get(asked.id as Id<"session_decisions">);
    const linked = await linkProposalDecision(ctx, target.proposal, row!, now);
    if (linked.replaced) await withdrawCore(ctx, linked.replaced, now);
    return { ...asked, proposal: target.proposal.short_id, ...(linked.replaced ? { replaced: linked.replaced.short_id } : {}), ...(linked.trial_card ? { trial_card: linked.trial_card } : {}) };
  },
});

// `cast decide edit`: the facts changed, so the open question changes with
// them — in place, keeping its age and its place in the queue — instead of a
// second row that "supersedes" the first. Every field is optional; a field
// that is passed replaces the stored one (options as a whole list).
export const edit = mutation({
  args: {
    api_token: v.string(),
    decision_id: v.string(),
    session_id: v.optional(v.string()),
    question: v.optional(v.string()),
    options: v.optional(v.array(optionValidator)),
    context_md: v.optional(v.string()),
    report_slug: v.optional(v.string()), today_shots: v.optional(shotsValidator), // an empty list takes it off
    card: v.optional(v.any()),
    blocking: v.optional(v.boolean()),
    default_option: v.optional(v.number()),
    // true clears the default (an advisory ask becoming a blocking one).
    clear_default: v.optional(v.boolean()),
    // Every ask field (the-line.md L10): kind and form reshape the answer,
    // doc_md rewrites the decision document, task and station rebind the
    // hold (L5), stack appends, category is a new proposal re-assigned here.
    kind: v.optional(kindValidator),
    form: v.optional(formValidator),
    doc_md: v.optional(v.string()),
    task: v.optional(v.string()),
    station: v.optional(v.string()),
    stack: v.optional(v.string()),
    category: v.optional(v.string()),
    impact: v.optional(v.number()),
    impact_reason: v.optional(v.string()),
    until: v.optional(v.union(v.null(), untilInput)), // null takes it off
    // `cast decide edit --reply -`: the presenter's answer to the last readers' findings, handed to the next ones.
    check_reply: v.optional(v.string()),
    // The editor starts the card's readers when the edit needs them, as for `ask`.
    check: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    const found = await ownedDecision(ctx, auth, args.decision_id, args.session_id);
    if ("error" in found) return found;
    const { row } = found;
    if (row.status !== "pending" && row.status !== "checking") {
      return { error: `Decision is already ${row.status}`, ...resolvedSummary(row) };
    }
    const vault = await vaultFiled(ctx, row._id);
    if (vault) return { error: `${vault} cannot be edited` };
    // A plan's card is its round: the plan file is edited and `cast plan review <file>` asked again, which opens the next round.
    if (row.plan_review) return { error: PLAN_CARD_NOT_EDITED };
    // The person approves exactly the command on the card, so a run request is withdrawn and asked again, never rewritten.
    if (row.run) return { error: "A --run decision cannot be edited: cancel it and ask again with the new command" };
    const closed = row.workflow_run_id ? null : await closedTaskRefusal(ctx, args.task); if (closed) return { error: closed };
    const now = Date.now();

    const question = args.question ?? row.question;
    // An option given again in the same words keeps its route and its design unless the edit names new ones.
    const options = args.options?.map((o) => keepOption(o, row.options.find((x) => x.label === o.label))) ?? row.options;
    const blocking = args.blocking ?? row.blocking;
    const kind = (args.kind ?? row.kind ?? "single") as DecisionKind;
    const form = args.form ?? row.form;
    let defaultOption = args.clear_default ? undefined : args.default_option ?? row.default_option;
    const shapeError = validateShape(kind, { question, options, default_option: defaultOption, form, card: args.card }) ?? invalidImpact(args.impact) ?? invalidUntil(args.until, now) ?? (await missingOptionPage(ctx, options));
    if (shapeError) return { error: shapeError };
    const today_shots = args.today_shots ? (args.today_shots.length ? args.today_shots : undefined) : row.today_shots;
    const noShots = args.options || args.today_shots ? await shotsRefusal(ctx, { options, today_shots }, [row.user_id, ...(row.run_pages ? [row.run_pages.by] : [])]) : null;
    if (noShots) return { error: noShots };
    // A proposal's decision keeps answers that can settle it (expectationsApply.proposalToAsk).
    if (args.options && (await ctx.db.query("expectation_proposals").withIndex("by_decision", (q: any) => q.eq("decision_id", row._id)).first())) {
      const answers = proposalAnswersError(options);
      if (answers) return { error: answers };
    }
    // A blocking ask has no default; an advisory one needs one.
    if (blocking) defaultOption = undefined;
    else if (defaultOption === undefined) return { error: "An advisory decision needs a default option" };

    const bound = await resolveDecisionBindings(ctx, auth.userId, args, { write: true });
    if ("error" in bound) return bound;
    const { task, stack } = bound;
    const conversation = args.doc_md ? await ctx.db.get(row.conversation_id) : null;
    const docId = args.doc_md && conversation ? await upsertDecisionDoc(ctx, auth.userId, conversation, question, args.doc_md, now, row.doc_id) : undefined;

    // Without a proposal the row keeps its category; a run's card is only tightened (categoryFor).
    const proposed = args.category ?? row.category_proposed;
    const asker = row.workflow_run_id ? null : await ctx.db.get(row.conversation_id);
    const category = categoryFor(args.category, { current: row.category, runDeclares: false, runs: !!row.workflow_run_id || !!(await runOfStation(ctx, asker)) });
    const joined = stack ? await joinStack(ctx, stack, row as any, now) : {};
    const joinsStack = "stack_id" in joined;
    const trialProject = row.trial ? await trialProjectOf(ctx, task ?? (row.task_id ? await ctx.db.get(row.task_id) : null)) : null;
    if (trialProject) await gateTrialPages(ctx, trialProject, [args.report_slug ?? row.report_slug, ...options.map((o) => o.page_slug)], now);
    const followed = await followOptions(ctx, row, options, now);
    // A read card whose words change, or whose presenter answers its readers, is a new version read again (rereadOnEdit).
    const { reread, fields: readFields } = rereadOnEdit(row, args), until = nextUntil(row.until, args.until);
    if (row.until?.sent && until?.at !== row.until.at) await retireUntilWake(ctx, row);
    // Readers' rewrites (decisionReexplain.ts) were of the old question, options or words.
    if (args.context_md !== undefined || args.question !== undefined || args.options !== undefined) await clearReexplains(ctx, row._id);
    await ctx.db.patch(row._id, {
      ...followed,
      ...readFields,
      question,
      options,
      context_md: args.context_md ?? row.context_md,
      report_slug: args.report_slug ?? row.report_slug, today_shots,
      card: args.card ?? row.card,
      blocking,
      default_option: defaultOption,
      kind,
      form,
      category,
      category_proposed: proposed,
      // A new score replaces the old one and its why; a why alone rewrites only the why.
      ...(args.impact !== undefined ? { impact: args.impact, impact_reason: args.impact_reason } : args.impact_reason !== undefined ? { impact_reason: args.impact_reason } : {}),
      until,
      ...(docId ? { doc_id: docId } : {}),
      ...(task ? { task_id: task._id, station: args.station ?? task.status_id ?? task.status } : args.station ? { station: args.station } : {}),
      ...joined,
      updated_at: now,
    });
    if (reread) await stopReplacedReaders(ctx, row);
    const open_pages = await takeCardPages(ctx, row._id, row);
    // The holder follows the category and the stack's delegate.
    if (category !== row.category || joinsStack) {
      const updated = await ctx.db.get(row._id);
      if (updated) await refreshHolder(ctx, updated, now);
    }
    await tellSooner(ctx, row, now);
    return {
      id: row._id,
      short_id: row.short_id,
      status: reread ? "checking" : row.status,
      ...(reread || row.status === "checking" ? { checking: true, check_version: reread ? (row.check_version ?? 0) + 1 : row.check_version, reread } : {}),
      category,
      task: task ? { id: task._id, short_id: task.short_id, station: args.station ?? task.status_id ?? task.status } : undefined,
      stack: stack ? { id: stack._id, short_id: stack.short_id } : undefined,
      doc_id: docId,
      ...(open_pages.length ? { open_pages } : {}),
    };
  },
});

// `cast decide cancel`: the agent takes its question back. Distinct from the
// human's dismiss so the transcript can say who closed it and why.
export const withdraw = mutation({
  args: {
    api_token: v.string(),
    decision_id: v.string(),
    session_id: v.optional(v.string()),
    // Why it no longer applies. With one, any session of the same person may withdraw the card, and the asking
    // session is told: a card whose asker finished or died otherwise sat in the person's queue (sd-5438).
    reason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    const reason = args.reason?.trim() || undefined;
    const found = await ownedDecision(ctx, auth, args.decision_id, reason ? undefined : args.session_id);
    if ("error" in found) return found;
    const { row } = found;
    if (row.status !== "pending" && row.status !== "checking") {
      return { error: `Decision is already ${row.status}`, ...resolvedSummary(row) };
    }
    const now = Date.now();
    if (!reason || !args.session_id || (await isAskingSession(ctx, auth, row, args.session_id))) {
      return withdrawCore(ctx, row, now, row.conversation_id, reason, { presentAgain: true });
    }
    // Another session takes it back: no card is asked in its place, and the asker hears why.
    const caller = await conversationOfSessionRef(ctx, args.session_id, auth.userId);
    const result = await withdrawCore(ctx, row, now, caller?._id ?? row.conversation_id, reason);
    // An asker that finished or died is the case this serves: it reads the line on its next turn rather than being woken (sayIntoSession).
    const asker = await ctx.db.get(row.conversation_id);
    if (asker) {
      const handle = row.short_id ?? String(row._id);
      await sayIntoSession(ctx, auth.userId, asker, {
        content: formatSessionMessage(caller?.short_id ?? args.session_id, `Your decision ${handle} ("${row.question}") was withdrawn by another session: ${reason}`, { intent: "inform" }),
        client_id: `decision-withdrawn:${row._id}`,
        sender: caller ?? null,
        human: false,
      });
    }
    return result;
  },
});

export { GATE_PRESENT_AGAIN };

// The one withdraw for every path (`cast decide cancel`, workflow_runs.cancel
// taking back its open gate). A gate decision (the-line.md L4) fails its run
// with "gate withdrawn" unless the run is already past it. A card its asker
// or a person took back (`presentAgain`) asks for a card in its place, so the
// run's runner returns it to the presenting station instead of ending it.
export async function withdrawCore(ctx: Ctx, row: DecisionRow, now: number, via?: Id<"conversations">, reason?: string, opts?: { presentAgain?: boolean }) {
  await ctx.db.patch(row._id, { status: "withdrawn", resolved_at: now, ...(reason ? { withdrawn_reason: reason.slice(0, 2000) } : {}) });
  if (row.workflow_run_id) {
    const run = await ctx.db.get(row.workflow_run_id);
    if (run && run.status === "paused" && String(run.gate_decision_id ?? "") === String(row._id)) {
      await ctx.db.patch(run._id, { ...endRunFields(run, "failed", now), fail_reason: opts?.presentAgain ? GATE_PRESENT_AGAIN : "gate withdrawn", updated_at: now });
    }
  }
  // The same settle every resolution takes (the-line.md L4): inbox rows
  // close, the stack closes when this was its last member, and the ladder
  // roles receive the withdrawal as a passive fact. The run is failed above,
  // so the gate settle finds it past the pause and leaves "gate withdrawn".
  // `via`: the session withdrawing, so a task it parked on this is not woken by its own act.
  await settleResolution(ctx, row, { status: "withdrawn" }, { kind: "user", id: String(row.user_id), user_id: row.user_id, ...(via ? { via } : {}) }, now);
  return { id: row._id, short_id: row.short_id, status: "withdrawn" };
}

/**
 * A problem that closes (done, dropped, merged) asks nothing more: each of its
 * questions still pending is withdrawn with the close's reason, and what
 * waits on one closes with it: its trial card, and the expectations proposal
 * it asked about. Called from tasks.afterStatusMove on every close, whoever
 * closes it.
 */
export async function withdrawClosedProblemAsks(ctx: Ctx, task: { _id: Id<"tasks"> }, reason: string, now: number): Promise<string[]> {
  const pending: DecisionRow[] = await openDecisions(ctx, "by_task", "task_id", task._id);
  for (const row of pending) await withdrawWithCard(ctx, row, reason, now);
  return pending.map((r) => r.short_id ?? String(r._id));
}

/**
 * A task that closes (done or dropped) takes back the cards its sessions still
 * have pending on it, so none waits in a person's queue on finished work
 * (pl-1239), and tells each asking session that is still reachable, which
 * asks again on live work if the question still stands. A run's card stays
 * with its run (hiddenCards.ts tells the run's session); codecast's approval
 * and priority cards follow their own rules. Called from tasks.afterStatusMove.
 */
export async function withdrawClosedTaskAsks(ctx: Ctx, task: { _id: Id<"tasks">; short_id: string }, status: string, now: number): Promise<string[]> {
  const pending = (await openDecisions(ctx, "by_task", "task_id", task._id)).filter((r: DecisionRow) => !r.workflow_run_id && !r.approval_card && !isPriorityCard(r));
  for (const row of pending) {
    const handle = row.short_id ?? String(row._id);
    await withdrawWithCard(ctx, row, `its task ${task.short_id} is ${status}`, now);
    const session = await ctx.db.get(row.conversation_id);
    if (!session || session.inbox_killed_at || session.ended_at) continue;
    const line = `Decision ${handle} ("${row.question}") was withdrawn: its task ${task.short_id} is ${status}. If it still needs an answer, ask it again on the live task it belongs to (\`cast decide … --task <ct-N>\`), or with \`--no-task\`.`;
    await enqueuePendingMessage(ctx, session, session.user_id, { content: formatSessionMessage("codecast", line), client_id: `card-task-closed:${row._id}` }).catch(() => {});
  }
  return pending.map((r: DecisionRow) => r.short_id ?? String(r._id));
}

/**
 * Withdraw one question with its reason, and close what still waits on it: its
 * trial card, and an open expectations proposal it asked about, since nobody
 * will be asked about that proposal now. Eight of Union's fix runs each left
 * one open for the same stale line when they dropped their problem, and seven
 * were closed by hand (Nov 15). A proposal asked again on a newer card points
 * at that card instead, so it stays open. The card's withdrawn_reason says why.
 */
export async function withdrawWithCard(ctx: Ctx, row: DecisionRow, reason: string, now: number): Promise<void> {
  await withdrawCore(ctx, row, now, undefined, reason);
  const cards = await ctx.db.query("trial_cards").withIndex("by_decision", (q: any) => q.eq("decision_id", row._id)).collect();
  for (const c of cards) if (c.status === "waiting") await ctx.db.patch(c._id, { status: "closed", updated_at: now });
  const proposals = await ctx.db.query("expectation_proposals").withIndex("by_decision", (q: any) => q.eq("decision_id", row._id)).collect();
  for (const p of proposals) if (p.status === "open") await ctx.db.patch(p._id, { status: "dropped", resolved_at: now, updated_at: now });
}

/**
 * Repair (run with packages/convex/run.sh): withdraw named pending questions
 * with a reason a person gave, as nobody's session can (`cast decide cancel`
 * takes back only the caller's own). `dry` reports only.
 */
export const withdrawNamed = internalMutation({
  args: { decisions: v.array(v.string()), reason: v.string(), dry: v.boolean() },
  handler: async (ctx, args) => {
    const now = Date.now();
    const out: Array<{ decision: string; was: string }> = [];
    for (const ref of args.decisions) {
      const row: DecisionRow | null = await ctx.db.query("session_decisions").withIndex("by_short_id", (q: any) => q.eq("short_id", ref)).first();
      out.push({ decision: ref, was: row?.status ?? "missing" });
      if (!args.dry && (row?.status === "pending" || row?.status === "checking")) await withdrawWithCard(ctx, row, args.reason, now);
    }
    return out;
  },
});

// `cast decide ls`: what this session has asked, newest first, so an agent can
// find the id to edit or cancel and read how an earlier ask was answered.
// With `stack` or `task`, the members of that stack or the decisions on that
// task instead (any status). Those two and `mine` need no session: `cast task
// show` reads the decisions on a task from a plain shell (the-line.md L10),
// and the session only feeds messages_since for the asks it made itself.
export async function listForSessionCore(
  ctx: Ctx,
  auth: { userId: Id<"users"> },
  args: { session_id?: string; stack?: string; task?: string; mine?: boolean },
): Promise<any> {
  let conversation: any = undefined;
  if (args.session_id) {
    conversation = await conversationOfSessionRef(ctx, args.session_id, auth.userId);
    if (!conversation) return { error: "Session not found" };
    if (conversation.user_id.toString() !== auth.userId.toString()) {
      return { error: "Unauthorized: not your session" };
    }
  } else if (!args.stack && !args.task && !args.mine) {
    return { error: "Missing session_id" };
  }
  const own = (r: DecisionRow) => (conversation && r.conversation_id === conversation._id ? conversation : undefined);
  let rows: DecisionRow[] = [];
  if (args.mine) {
    // `cast decide ls --mine` (the-line.md L10): every pending decision the
    // caller holds, from the same read the web queue uses, oldest first so
    // the list reads as the queue does.
    const ended = new Map<string, Promise<boolean>>();
    rows = [];
    // A priority card is codecast's to its person, answered in the app; no agent lists it (its token is the person's).
    // Parked ones too, marked with their park, so an agent sees why they wait instead of asking again.
    for (const r of await listForUserCore(ctx, auth.userId, Date.now(), true)) if (r.status === "pending" && !isPriorityCard(r) && !(await askerEnded(ctx, auth.userId, r, ended))) rows.push(r);
    rows.sort((a, b) => a.created_at - b.created_at);
    return { decisions: await withParks(ctx, auth.userId, rows, (r) => cliRowShape(r, own(r))) };
  }
  if (args.stack) {
    const bound = await resolveDecisionBindings(ctx, auth.userId, { stack: args.stack });
    if ("error" in bound) return bound;
    const stack = bound.stack!;
    rows = (await Promise.all(stack.decision_ids.map((id) => ctx.db.get(id)))).filter(Boolean) as DecisionRow[];
    return { decisions: await withParks(ctx, auth.userId, rows, (r) => cliRowShape(r, own(r))) };
  }
  if (args.task) {
    const bound = await resolveDecisionBindings(ctx, auth.userId, { task: args.task });
    if ("error" in bound) return bound;
    const task = bound.task;
    for (const status of ["checking", "pending", "answered", "dismissed", "withdrawn"] as const) {
      rows.push(
        ...(await ctx.db
          .query("session_decisions")
          .withIndex("by_task", (q: any) => q.eq("task_id", task._id).eq("status", status))
          .collect())
      );
    }
  } else {
    for (const status of ["checking", "pending", "answered", "dismissed", "withdrawn"] as const) {
      rows.push(
        ...(await ctx.db
          .query("session_decisions")
          .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversation._id).eq("status", status))
          .collect())
      );
    }
  }
  rows.sort((a, b) => b.created_at - a.created_at);
  // A priority card only sits in the session: it is not the session's question.
  return { decisions: await withParks(ctx, auth.userId, rows.filter((r) => !isPriorityCard(r)), (r) => cliRowShape(r, own(r))) };
}

/** Rows one `cast decide ls --answered-since` page aims for; it reads through a tie at its last millisecond. */
const ANSWERED_PAGE_MAX = 100;

/**
 * `cast decide ls --answered-since <t> --team <t>`: the cards answered on one
 * team's work since a moment, oldest answer first, so a reader outside
 * codecast can follow what people ruled with a cursor (Union's ops agent
 * reads it into her feed, ct-70247). A card counts when it is bound to a task
 * in the team's workspace that the caller may read. Read member by member
 * through by_user_status_resolved (a card's user_id is the asking session's
 * owner, a member of the team its task routes to), never the deployment's
 * newest rows. Rows are lean, the question, the answer, the card's
 * recommendation and the task, so a page fits a small transport.
 */
export async function listAnsweredSinceCore(
  ctx: Ctx,
  userId: Id<"users">,
  args: { answered_since: number; team_id: string; limit?: number },
): Promise<any> {
  const teamId = ctx.db.normalizeId("teams", args.team_id);
  if (!teamId) return { error: `Unknown team: ${args.team_id}` };
  if (!(await isTeamMember(ctx, userId, teamId))) return { error: "Not a member of that team" };
  const workspace = `team:${teamId}`;
  const limit = Math.max(1, Math.min(ANSWERED_PAGE_MAX, Math.floor(args.limit ?? 50)));
  const members = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect();
  // The cursor is a bare resolved_at read with gt, so a page never ends inside
  // one millisecond: every card answered at the cursor's time is on the page
  // that returns it. A member whose page came back full may hold more answers
  // at or after its last one, so this page reads only what came before that
  // millisecond, or that millisecond itself when the whole page sits in it.
  const answered: DecisionRow[] = [];
  let bound = { at: Infinity, inclusive: true };
  for (const m of members) {
    const page: DecisionRow[] = await ctx.db
      .query("session_decisions")
      .withIndex("by_user_status_resolved", (q: any) => q.eq("user_id", m.user_id).eq("status", "answered").gt("resolved_at", args.answered_since))
      .take(limit);
    answered.push(...page);
    if (page.length < limit) continue;
    const last = page[page.length - 1].resolved_at ?? 0;
    const inclusive = (page[0].resolved_at ?? 0) === last;
    if (last < bound.at || (last === bound.at && !inclusive)) bound = { at: last, inclusive };
  }
  const withinBound = (at: number) => at < bound.at || (bound.inclusive && at === bound.at);
  answered.sort((a, b) => (a.resolved_at ?? 0) - (b.resolved_at ?? 0) || String(a._id).localeCompare(String(b._id)));
  const tasks = new Map<string, any>();
  const names = new Map<string, string | undefined>();
  const nameOf = async (table: "users" | "projects" | "org_roles", id: string | undefined) => {
    if (!id) return undefined;
    const key = `${table}:${id}`;
    if (!names.has(key)) {
      const normalized = ctx.db.normalizeId(table, id);
      const row: any = normalized ? await ctx.db.get(normalized) : null;
      names.set(key, row?.name ?? row?.title ?? undefined);
    }
    return names.get(key);
  };
  const out = [];
  let cursor = args.answered_since;
  for (const r of answered) {
    const at = r.resolved_at ?? 0;
    if (!withinBound(at) || (out.length >= limit && at !== cursor)) break;
    cursor = at;
    if (!r.task_id) continue;
    const key = String(r.task_id);
    if (!tasks.has(key)) {
      const task = await ctx.db.get(r.task_id);
      tasks.set(key, task && task.workspace === workspace && (await canAccessTask(ctx, userId, task)) ? task : null);
    }
    const task = tasks.get(key);
    if (!task) continue;
    const by = r.answered_by;
    out.push({
      id: r._id,
      short_id: r.short_id,
      question: r.question,
      options: r.options.map((o) => o.label),
      ...resolvedSummary(r),
      ...(r.answer_index !== undefined && optionVerdict(r.options[r.answer_index]) ? { answer_verdict: optionVerdict(r.options[r.answer_index]) } : {}),
      answered_by: by
        ? { kind: by.kind, name: by.kind === "role" ? await nameOf("org_roles", by.id) : by.kind === "user" ? await nameOf("users", by.id) : undefined }
        : r.resolved_by
          ? { kind: "user", name: await nameOf("users", String(r.resolved_by)) }
          : undefined,
      resolved_at: r.resolved_at,
      // What the card's author recommended, and how sure it said it was, so a reader can check the confidence against the answers.
      ...(r.card?.recommend?.verdict
        ? { recommended: { verdict: r.card.recommend.verdict, ...(typeof r.card.recommend.confidence === "number" ? { confidence: r.card.recommend.confidence } : {}) } }
        : {}),
      task: { short_id: task.short_id, title: task.title, status: task.status, project: await nameOf("projects", task.project_id ? String(task.project_id) : undefined) },
    });
  }
  return { decisions: out, cursor };
}

export const listForSession = mutation({
  args: {
    api_token: v.string(),
    session_id: v.optional(v.string()),
    stack: v.optional(v.string()),
    task: v.optional(v.string()),
    mine: v.optional(v.boolean()),
    answered_since: v.optional(v.number()),
    team_id: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    if (args.answered_since !== undefined) {
      if (!args.team_id) return { error: "--answered-since needs --team" };
      return listAnsweredSinceCore(ctx, auth.userId, { answered_since: args.answered_since, team_id: args.team_id, limit: args.limit });
    }
    return listForSessionCore(ctx, auth, args);
  },
});

// ── The race: recommend, answer ───────────────────────────────────────────────

// The role the calling session speaks as, and its hop on this decision's
// ladder. A session with no role, or a role not on the ladder, may not act
// as a role here.
async function callerHop(
  ctx: Ctx,
  auth: { userId: Id<"users"> },
  row: DecisionRow,
  sessionId: string | undefined,
): Promise<{ role: Doc<"org_roles">; hopIndex: number } | { error: string }> {
  if (!sessionId) return { error: "A role acts from its session: pass --session or run inside one" };
  const { conversation, error } = await writingSessionOfRef(ctx, sessionId, auth.userId);
  if (!conversation) return { error: error ?? "Session not found" };
  if (conversation.user_id.toString() !== auth.userId.toString()) return { error: "Unauthorized: not your session" };
  const role = await roleOfConversation(ctx, conversation);
  if (!role) return { error: "This session speaks for no role; only a role on the ladder may recommend" };
  const hopIndex = (row.hops ?? []).findIndex((h) => h.role_id === role._id);
  if (hopIndex === -1) return { error: `${role.name} is not on this decision's ladder` };
  return { role, hopIndex };
}

export async function recommendCore(
  ctx: Ctx,
  auth: { userId: Id<"users"> },
  args: { decision_id: string; session_id?: string; recommendation?: number; note?: string },
): Promise<any> {
  const row = await findDecision(ctx, args.decision_id);
  if (!row) return { error: "Decision not found" };
  if (row.status !== "pending") return { error: `Decision is already ${row.status}`, ...resolvedSummary(row) };
  // No recommendation is a pass: the role hands the card up with only its note.
  const passes = args.recommendation === undefined;
  if (!passes && (!Number.isInteger(args.recommendation) || args.recommendation! < 0 || args.recommendation! >= row.options.length)) {
    return { error: "recommendation out of range" };
  }
  const found = await callerHop(ctx, auth, row, args.session_id);
  if ("error" in found) return found;
  if (passes && row.holder?.id === String(found.role._id) && (await heldToAnswer(ctx, row))) {
    return { error: `${found.role.name} holds this decision under a grant: answer it (cast decide answer), or recommend an option` };
  }
  const now = Date.now();
  const hops = markedHops(row);
  const { by_reader } = hops[found.hopIndex]; // recommending never turns a hearing role into an answering one (roleOnlyHears)
  hops[found.hopIndex] = { role_id: found.role._id, note: args.note, at: now, ...(passes ? { passed_at: now } : { recommendation: args.recommendation }), ...(by_reader ? { by_reader } : {}) };
  await ctx.db.patch(row._id, { hops, ...markedPass(row), updated_at: now });
  await handUp(ctx, row, now);
  return {
    id: row._id,
    short_id: row.short_id,
    role: { id: found.role._id, name: found.role.name },
    ...(passes ? { passed: true } : { recommendation: args.recommendation }),
    late: now - row.created_at > HOP_DEADLINE_MS,
  };
}

export const recommend = mutation({
  args: {
    api_token: v.string(),
    decision_id: v.string(),
    session_id: v.optional(v.string()),
    recommendation: v.optional(v.number()),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    return recommendCore(ctx, auth, args);
  },
});

// Who the caller is on this decision. Two identities may answer, and a
// calling session decides which: WITH a session, the caller is that session
// and may answer only as the holder role under a live grant when its switch
// is on; a session never answers as a person, whatever token it
// holds, because an agent holds its host's token and the asking session
// would otherwise answer its own question. WITHOUT a session (a signed in
// web user, or `cast decide answer` from a plain human shell), the caller is
// the person, who must be in asked_user_ids.
//
// The one exception is the person's own word: `--for-human` (for_human) from
// a session answers AS the session's human, because they told their agent to
// in that conversation. It is recorded as their answer with the session as
// its route (answered_by.via). An agent account speaks for nobody, and a
// session never answers a question it asked or Ships a landing (landingShipRefusal).
export const SESSION_CANNOT_ANSWER_AS_PERSON =
  "A session cannot answer as a person on its own judgment. If your human explicitly told you in this conversation to answer this decision (or agreed to this choice), pass --for-human. Otherwise they answer it from the web or a plain shell; only the holder role under a grant answers on its own.";
async function answererFor(
  ctx: Ctx,
  auth: { userId: Id<"users"> },
  row: DecisionRow,
  sessionId: string | undefined,
  now: number,
  forHuman = false,
): Promise<AnsweredBy | { error: string }> {
  if (sessionId) {
    const { conversation, error } = await writingSessionOfRef(ctx, sessionId, auth.userId);
    if (!conversation) return { error: error ?? "Session not found" };
    if (conversation.user_id.toString() !== auth.userId.toString()) return { error: "Unauthorized: not your session" };
    if (forHuman) {
      const person = await ctx.db.get(auth.userId);
      if (!person || person.is_bot) return { error: "This session runs on an agent account, which answers for no person. A person answers it from the web." };
      if (String(row.conversation_id) === String(conversation._id)) return { error: "A session cannot answer its own question; your human answers it." };
      if (!(await userMayRead(ctx, auth.userId, row))) return { error: "Unauthorized: not your human's decision" };
      return { kind: "user", id: String(auth.userId), user_id: auth.userId, via: conversation._id };
    }
    const role = await roleOfConversation(ctx, conversation);
    if (!role) return { error: SESSION_CANNOT_ANSWER_AS_PERSON };
    if (await onlyHears(ctx, row, role._id)) return { error: `${role.name} was passed this by someone who does not hold it, so it recommends rather than answers: cast decide recommend` };
    // A line run's change card: the lead on its ladder answers it when the
    // lead starts work on its own, whatever its category; the session that
    // asked it never does.
    if (leadAnswersChangeCard(row, role)) {
      if (String(row.conversation_id) === String(conversation._id)) return { error: "A session cannot answer its own question" };
      return { kind: "role", id: String(role._id) };
    }
    if (row.holder?.kind !== "role" || String(role._id) !== row.holder.id) {
      return { error: `${role.name} does not hold this decision; recommend instead (cast decide recommend), or a person answers it` };
    }
    // A person handed it to this role: their word is the authority, so no
    // grant or switch is needed.
    if (passGivesAnswer(row, role._id)) return { kind: "role", id: String(role._id) };
    // The switch (org-staffing.md S23.1): a role that does not start work on
    // its own reads and recommends; it may not answer, grant or no grant, and
    // it never asks a person to change its own settings.
    if (!roleStartsOnItsOwn(role)) {
      return { error: `${role.name} does not start work on its own, so it recommends rather than answers: cast decide recommend` };
    }
    const grant = await answeringGrant(ctx, row, role, now);
    if (!grant) return { error: `${role.name} no longer holds a grant for this decision; a person answers it` };
    return { kind: "role", id: String(role._id), grant_id: grant._id };
  }
  if (await userMayRead(ctx, auth.userId, row)) return { kind: "user", id: String(auth.userId), user_id: auth.userId };
  return { error: "Unauthorized: not your decision" };
}
export async function answerCore(
  ctx: Ctx,
  // `signed_in`, `texted`: how the person reached us, said by a caller that knows (AnsweredBy), never by a client.
  auth: { userId: Id<"users">; signed_in?: boolean; texted?: boolean },
  args: { decision_id: string; session_id?: string; for_human?: boolean; answer_index?: number; answer_json?: any; answer_text?: string; agent_tab?: boolean },
): Promise<any> {
  const row = await findDecision(ctx, args.decision_id);
  if (!row) return { error: "Decision not found" };
  if (row.status !== "pending" && row.status !== "checking") return { error: `Decision is already ${row.status}`, ...resolvedSummary(row) };
  const now = Date.now();
  const who = await answererFor(ctx, auth, row, args.session_id, now, !!args.for_human);
  if ("error" in who) return who;
  const by: AnsweredBy = { ...who, ...(args.agent_tab ? { agent_tab: true } : {}),
    ...(who.kind === "user" && !who.via && auth.signed_in ? { signed_in: true } : {}),
    ...(who.kind === "user" && !who.via && auth.texted ? { texted: true } : {}) };
  // With its readers, only its own people answer (a person at their own word through --for-human among them).
  if (!takesAnswerFrom(row, by.kind === "user" ? by.user_id : null)) return { error: `Decision is ${row.status}`, ...resolvedSummary(row) };
  const refusal = await answerRefusal(ctx, row, by);
  if (refusal) return { error: refusal };
  const verdict = normalizeVerdict(row, { status: "answered", answer_index: args.answer_index, answer_json: args.answer_json, answer_text: args.answer_text });
  if ("error" in verdict) return verdict;
  // An approval or landing card's refusal turns on the answer (an author's Approve, a relayed Ship): refused before anything closes it.
  const refused = await answerRefusal(ctx, row, by, verdict);
  if (refused) return { error: refused };
  const result = await finalizeAnswer(ctx, row, verdict, by, { deliver: true, now });
  return { id: row._id, short_id: row.short_id, ...result, answered_by: answeredByStamp(by) };
}

export const answer = mutation({
  args: {
    api_token: v.string(),
    decision_id: v.string(),
    session_id: v.optional(v.string()),
    for_human: v.optional(v.boolean()),
    answer_index: v.optional(v.number()),
    answer_json: v.optional(v.any()),
    answer_text: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    return answerCore(ctx, { userId: auth.userId }, args);
  },
});
// `cast decide show`: one decision with its document, for a role reading its
// ladder or an agent re-reading its own ask. A pure read, so a query: as a
// mutation it queued behind writes and re-ran on every write to the rows it
// read (a category's agreement history), and `cast decide show` hung for minutes.
export const showForCli = query({
  args: { api_token: v.string(), decision_id: v.string(), at: v.optional(v.number()) }, // at: the time, for the readers' key
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) return { error: "Unauthorized" };
    const row = await findDecision(ctx, args.decision_id);
    if (!row) return { error: "Decision not found" };
    if (!(await userMayRead(ctx, auth.userId, row))) return { error: "Unauthorized: not your decision" };
    // Only the asking session can edit or withdraw a card, so the reader is told which one it is
    // (when they may open it): the way to get a stale card rewritten.
    const conversation = await ctx.db.get(row.conversation_id);
    const asked_in = conversation?.short_id && (await canAccessConversation(ctx, auth.userId, conversation)) ? conversation.short_id : undefined;
    // The card's context (what it turns on, a CI-edit card's files) is the card itself: one card read in full here.
    // Only the card's own person may withdraw it (ownedDecision), so the CLI offers that only to them.
    const yours = String(row.user_id) === String(auth.userId);
    // Its person also gets what its readers wrote and the presenter's answer to them (readDetail).
    const [shaped] = await withParks(ctx, auth.userId, [row], (r) => cliRowShape(r));
    const recipients = yours && row.status === "checking" ? await cardRecipients(ctx, row) : undefined;
    return { decision: { ...shaped, context_md: row.context_md, asked_in, recipients, yours, ...readDetail(row, yours), ...(yours ? await readerView(ctx, row, shaped, args.at) : {}) }, ...(await decisionContext(ctx, row, auth.userId)) };
  },
});

// ── Web: resolve, reopen, grants ──────────────────────────────────────────────

// The web's resolve: a person in asked_user_ids (or the legacy owner) answers
// or dismisses. Delivery stays on the client (store answerDecision). `grant`:
// the passkey grant string an Ask first Approve spends.
export const resolve = mutation({
  args: {
    decision_id: v.id("session_decisions"),
    status: v.union(v.literal("answered"), v.literal("dismissed")),
    answer_index: v.optional(v.number()),
    answer_text: v.optional(v.string()),
    answer_json: v.optional(v.any()),
    grant: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const row = await ctx.db.get(args.decision_id);
    if (!row) throw new Error("Decision not found");
    if (!(await userMayRead(ctx, userId, row))) throw new Error("Unauthorized: not your decision");
    // Answering an already-resolved row is a no-op, not an error — two devices
    // can race and the first resolution wins.
    if (!takesAnswerFrom(row, userId)) return { already_resolved: true };
    const verdict = normalizeVerdict(row, args);
    if ("error" in verdict) throw new Error(verdict.error);
    const form = appFormAnswer(row, args, false);
    if ("error" in form) throw new Error(form.error);
    if (form.answer_unconfirmed) await ctx.db.patch(row._id, form);
    return finalizeAnswer(ctx, row, verdict, { kind: "user", id: String(userId), user_id: userId, signed_in: true, presence: args.grant }, { deliver: false });
  },
});

// A person reopens an answer a role gave under a grant ("disagree" on the
// Handled without you list). The row goes back to pending, held by the
// people; the person's own answer is then scored against the role's.
export async function reopenCore(ctx: Ctx, userId: Id<"users">, decisionId: Id<"session_decisions">) {
    const row: DecisionRow | null = await ctx.db.get(decisionId);
    if (!row) throw new Error("Decision not found");
    const people = (row.asked_user_ids ?? [row.user_id]).map(String);
    if (!people.includes(String(userId))) throw new Error("Unauthorized: not your decision");
    if (row.status !== "answered" || row.answered_by?.kind !== "role" || !row.grant_id) {
      return { reopened: false, reason: "only an answer a role gave under a grant can be reopened" };
    }
    const now = Date.now();
    await ctx.db.patch(row._id, {
      status: "pending",
      answer_index: undefined,
      answer_text: undefined,
      answer_json: undefined,
      resolved_at: undefined,
      resolved_by: undefined,
      answered_by: undefined,
      grant_id: undefined,
      reopened_from: { grant_id: row.grant_id, answer_index: row.answer_index, at: now },
      holder: { kind: "user", id: String(userId) },
      holder_key: `user:${userId}`,
      updated_at: now,
    });
    await setInboxStatus(ctx, row._id, "pending");
    await reopenTaskWaits(ctx as any, row);
    const stack = row.stack_id ? await ctx.db.get(row.stack_id) : null;
    if (stack && stack.status === "done") await ctx.db.patch(stack._id, { status: "open", updated_at: now });
    return { reopened: true };
}

export const reopen = mutation({
  args: { decision_id: v.id("session_decisions") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    return reopenCore(ctx, userId, args.decision_id);
  },
});

// Agreement history (D2): answered decisions of this category in this scope
// where the role recommended and the person picked that option. The grant
// rule needs `agreements` of them from `askers` distinct sessions.
// One range read per category over the 90 day window (by_category_status_
// created), folded into a map keyed "role|scope" so a card with several hops
// and scope keys costs one read instead of one scan per pair.
export type AgreementMap = Map<string, { agreements: number; askers: Set<string> }>;

export async function agreementHistoryForCategory(ctx: Ctx, category: string, now: number): Promise<AgreementMap> {
  const rows: DecisionRow[] = await ctx.db
    .query("session_decisions")
    .withIndex("by_category_status_created", (q: any) =>
      q.eq("category", category).eq("status", "answered").gte("created_at", now - HISTORY_WINDOW_MS),
    )
    .collect();
  const out: AgreementMap = new Map();
  for (const r of rows) {
    if (r.category !== category || r.status !== "answered") continue; // the fake db ignores ranges
    if (r.answered_by?.kind !== "user") continue;
    for (const hop of r.hops ?? []) {
      if (hop.recommendation === undefined || hop.recommendation !== r.answer_index) continue;
      for (const scopeKey of (r as any).scope_keys ?? []) {
        const key = `${hop.role_id}|${scopeKey}`;
        const entry = out.get(key) ?? { agreements: 0, askers: new Set<string>() };
        entry.agreements += 1;
        entry.askers.add(String(r.conversation_id));
        out.set(key, entry);
      }
    }
  }
  return out;
}

export function agreementFor(
  map: AgreementMap,
  roleId: Id<"org_roles">,
  scopeKey: string,
): { agreements: number; askers: number; eligible: boolean } {
  const entry = map.get(`${roleId}|${scopeKey}`);
  const agreements = entry?.agreements ?? 0;
  const askers = entry?.askers.size ?? 0;
  return { agreements, askers, eligible: agreements >= GRANT_RULE.agreements && askers >= GRANT_RULE.askers };
}

export async function agreementHistory(
  ctx: Ctx,
  roleId: Id<"org_roles">,
  category: string,
  scopeKey: string,
  now: number,
): Promise<{ agreements: number; askers: number; eligible: boolean }> {
  return agreementFor(await agreementHistoryForCategory(ctx, category, now), roleId, scopeKey);
}

export async function grantCore(
  ctx: Ctx,
  userId: Id<"users">,
  args: { role_id: Id<"org_roles">; category: string; scope_key: string; from_decision_id?: Id<"session_decisions">; force?: boolean },
): Promise<any> {
  const role = await ctx.db.get(args.role_id);
  if (!role) return { error: "Role not found" };
  if (!(await userCanAdminRole(ctx, userId, role))) return { error: "Only the role's host or a team admin can grant" };
  if (isHumanOnlyCategory(args.category)) return { error: `${args.category} is always held by a person` };
  const now = Date.now();
  const existing = await activeGrantFor(ctx, [args.role_id], args.category, [args.scope_key], now);
  if (existing) return { id: existing._id, already_granted: true, expires_at: existing.expires_at };
  const history = await agreementHistory(ctx, args.role_id, args.category, args.scope_key, now);
  if (!history.eligible && !args.force) {
    return {
      error: `Not earned yet: ${history.agreements}/${GRANT_RULE.agreements} agreements from ${history.askers}/${GRANT_RULE.askers} askers. Pass --force as an admin to grant anyway.`,
      ...history,
    };
  }
  const id = await ctx.db.insert("decision_grants", {
    role_id: args.role_id,
    category: args.category,
    scope_key: args.scope_key,
    granted_by: userId,
    granted_from_decision_id: args.from_decision_id,
    granted_at: now,
    expires_at: now + GRANT_TTL_MS,
    override_streak: 0,
  });
  // Pending rows of this category in the scope move to the role.
  const pending: DecisionRow[] = await ctx.db
    .query("session_decisions")
    .withIndex("by_category_status_created", (q: any) => q.eq("category", args.category).eq("status", "pending"))
    .collect();
  for (const r of pending) {
    if (r.category !== args.category || r.status !== "pending") continue;
    if (!((r as any).scope_keys ?? []).includes(args.scope_key)) continue;
    await refreshHolder(ctx, r, now);
  }
  return { id, already_granted: false, expires_at: now + GRANT_TTL_MS, forced: !history.eligible };
}
// Web only: grants come from the card's "Let this role answer questions like
// this here" or from a stack's page (decisionStacks.delegateStack).
// No api token path: every agent session holds its host's token, and a
// role's host is by definition its admin, so a token path would let a role
// session grant itself any open category.
export const grant = mutation({
  args: {
    role_id: v.id("org_roles"),
    category: v.string(),
    scope_key: v.string(),
    from_decision_id: v.optional(v.id("session_decisions")),
    force: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { error: "Unauthorized" };
    return grantCore(ctx, userId, args);
  },
});

// Web only, same reason as grant.
export const revoke = mutation({
  args: { grant_id: v.id("decision_grants"), reason: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { error: "Unauthorized" };
    const g = await ctx.db.get(args.grant_id);
    if (!g) return { error: "Grant not found" };
    const role = await ctx.db.get(g.role_id);
    if (!role || !(await userCanAdminRole(ctx, userId, role))) return { error: "Only the role's host or a team admin can revoke" };
    if (g.revoked_at) return { id: g._id, already_revoked: true };
    const now = Date.now();
    await ctx.db.patch(g._id, { revoked_at: now, revoked_reason: args.reason ?? "revoked" });
    // Pending rows the role held under this grant go back to their people.
    const held: DecisionRow[] = await ctx.db
      .query("session_decisions")
      .withIndex("by_holder_status", (q: any) => q.eq("holder_key", `role:${g.role_id}`).eq("status", "pending"))
      .collect();
    for (const r of held) if (r.category === g.category) await refreshHolder(ctx, r, now);
    return { id: g._id, already_revoked: false };
  },
});

// ── Reads ─────────────────────────────────────────────────────────────────────

// A decision row the signed-in viewer may read.
async function readableDecision(ctx: any, decisionId: any): Promise<DecisionRow | null> {
  const userId = await getAuthUserId(ctx);
  if (!userId) return null;
  const row = await ctx.db.get(decisionId);
  if (!row) return null;
  return (await userMayRead(ctx, userId, row)) ? row : null;
}

// One decision by `sd-N` or Convex id, for the answer bubble in the
// transcript and for an `sd-N` reference pill: the queue subscription
// (listForUser) keeps resolved rows a day, so an older decision reads its
// options and context here.
export const get = query({
  args: { decision_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const row = await findDecision(ctx, args.decision_id);
    if (!row || !(await userMayRead(ctx, userId, row))) return null;
    return answerBubbleShape(row);
  },
});

async function roleSummary(ctx: Ctx, roleId: Id<"org_roles">) {
  const role = await ctx.db.get(roleId);
  return role
    ? { _id: role._id, short_id: role.short_id, name: role.name, handle: role.handle, status: role.status, host_user_id: role.host_user_id }
    : null;
}

async function userSummary(ctx: Ctx, viewerId: Id<"users">, userId: Id<"users">) {
  const u = await ctx.db.get(userId);
  return u ? { _id: u._id, name: await namerFor(ctx, viewerId).name(u), avatar_url: u.avatar_url ?? u.image } : null;
}

// Everything the document page renders around the row: the doc body, the
// task, the stack, the ladder with role names, the people, the holder role,
// and (on an answered row) whether the card may offer a grant.
async function decisionContext(ctx: Ctx, row: DecisionRow, viewerId: Id<"users">, agreementMemo = new Map<string, Promise<AgreementMap>>()) {
  const doc = await shownDecisionDoc(ctx, row, viewerId);
  // A Vault card's attached words are what its secrets' records say they open, for a viewer who may use them.
  const keyRecord = !doc && row.category === "access" ? await keyRecordFor(ctx, row._id, viewerId) : null;
  const task = row.task_id ? await ctx.db.get(row.task_id) : null;
  const stack = row.stack_id ? await ctx.db.get(row.stack_id) : null;
  const ladder = [];
  for (const hop of row.hops ?? []) {
    ladder.push({ ...hop, role: await roleSummary(ctx, hop.role_id) });
  }
  const asked_users = [];
  for (const id of row.asked_user_ids ?? [row.user_id]) {
    const u = await userSummary(ctx, viewerId, id);
    if (u) asked_users.push(u);
  }
  const holder_role = row.holder?.kind === "role" ? await roleSummary(ctx, row.holder.id as Id<"org_roles">) : null;
  // The grant offer (D2): the person picked what a role recommended, and the
  // role has earned it in this category and scope.
  // may_grant is the server's own rule (userCanAdminRole: the role's host,
  // the personal scope owner, or an admin of the ROLE's team), so the card
  // never guesses from the viewer's active team.
  let grant_offer: { role_id: Id<"org_roles">; role_name: string; category: string; scope_key: string; agreements: number; askers: number; may_grant: boolean } | null = null;
  if (row.status === "answered" && row.answered_by?.kind === "user" && row.category && !isHumanOnlyCategory(row.category)) {
    const scopeKeys: string[] = (row as any).scope_keys ?? [];
    const now = Date.now();
    // Memoized per call: a prefetch of many answered cards in one category read its 90-day history once per card (17k rows, 40 MB, past the time limit).
    const history = await (agreementMemo.get(row.category) ?? agreementMemo.set(row.category, agreementHistoryForCategory(ctx, row.category, now)).get(row.category)!);
    for (const hop of row.hops ?? []) {
      if (hop.recommendation === undefined || hop.recommendation !== row.answer_index) continue;
      for (const scopeKey of scopeKeys) {
        const h = agreementFor(history, hop.role_id, scopeKey);
        if (h.eligible && !(await activeGrantFor(ctx, [hop.role_id], row.category, [scopeKey], now))) {
          const role = await ctx.db.get(hop.role_id);
          grant_offer = {
            role_id: hop.role_id,
            role_name: role?.name ?? "role",
            category: row.category,
            scope_key: scopeKey,
            ...h,
            may_grant: !!role && (await userCanAdminRole(ctx, viewerId, role)),
          };
          break;
        }
      }
      if (grant_offer) break;
    }
  }
  return {
    doc: doc ? doc : keyRecord ? { _id: String(row._id), title: row.question, content: keyRecord, updated_at: row.created_at } : null,
    task: task ? { _id: task._id, short_id: task.short_id, title: task.title, status: task.status, status_id: task.status_id, project_id: task.project_id } : null,
    stack: stack ? { _id: stack._id, short_id: stack.short_id, title: stack.title, decision_ids: stack.decision_ids, policy: stack.policy, status: stack.status } : null,
    ladder,
    asked_users,
    holder_role,
    grant_offer,
    grant: row.grant_id ? await ctx.db.get(row.grant_id) : null,
  };
}

// One decision's page payload: the row with its live session, its context, its origin (lib/decisionOrigin) and
// what replaced it. Unfiltered: a superseded decision's own page opens and says what replaced it (line-versions.md LV3).
async function decisionDetail(ctx: Ctx, row: DecisionRow, viewerId: Id<"users">, memo?: LineMemo, agreementMemo?: Map<string, Promise<AgreementMap>>, originMemo?: OriginMemo) {
  const [[live], reexplain, context, superseded, origin] = await Promise.all([
    withLiveSession(ctx, [row]),
    row.status === "pending" ? viewerReexplain(ctx, row, viewerId) : null,
    decisionContext(ctx, row, viewerId, agreementMemo),
    decisionSuperseded(ctx, row, memo),
    decisionOrigin(ctx, row as any, viewerId, originMemo),
  ]);
  return { decision: { ...live, until: row.until ?? null, reexplain }, ...context, superseded, origin };
}

// The document page (D4): the decision, its doc body, task title, stack,
// ladder and people in one read.
export const getWithDoc = query({
  args: { decision_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const row = await findDecision(ctx, args.decision_id);
    if (!row || !(await userMayRead(ctx, userId, row))) return null;
    return decisionDetail(ctx, row, userId);
  },
});

/** Decisions one prefetch reads at most: the open ones a person's queue and the Line's inbox hold. */
const DETAIL_PREFETCH_CAP = 200;

// The page payload of many decisions at once (getWithDoc's shape, one per
// readable id), so every open decision the web lists already holds its
// document when it is opened. Ids the viewer may not read are left out.
export const getWithDocMany = query({
  args: { decision_ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const memo = newLineMemo(), agreementMemo = new Map<string, Promise<AgreementMap>>(), originMemo = newOriginMemo();
    // All at once: one after another, the waits on the database added up to two thirds of a run (2027-01-01: 1.5 s p50).
    const details = await Promise.all([...new Set(args.decision_ids)].slice(0, DETAIL_PREFETCH_CAP).map(async (id) => {
      const docId = ctx.db.normalizeId("session_decisions", id);
      const row: DecisionRow | null = docId ? await ctx.db.get(docId) : null;
      return row && (await userMayRead(ctx, userId, row)) ? decisionDetail(ctx, row, userId, memo, agreementMemo, originMemo) : null;
    }));
    return details.filter((d) => d !== null);
  },
});

// Resolve a legacy answer bubble to its decision row. Messages sent before
// the wire format carried the id have only the chosen label, so the bubble
// asks by conversation + label (+ its own timestamp as the tiebreak when the
// same label answered several asks). Same access rule as reading by id:
// anyone who can read the conversation.
export const findByAnswer = query({
  args: {
    conversation_id: v.id("conversations"),
    answer: v.string(),
    near: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) return null;
    const rows = await ctx.db
      .query("session_decisions")
      .withIndex("by_conversation_status", (q) => q.eq("conversation_id", args.conversation_id).eq("status", "answered"))
      .collect();
    // A priority card in this session is its person's alone (lib/priorityCardAccess).
    const row = pickAnsweredDecision(rows.filter((r) => priorityCardVisibleTo(r, userId)), args.answer, args.near);
    return row ? answerBubbleShape(row) : null;
  },
});

// Where in the transcript a decision was asked. The `cast decide` run's tool
// result carries the decision id, so the first message referencing the id —
// in a tool result, a tool call's argv, or plain content — anchors the ask.
// The queue's "asked 2h ago" line uses this to jump when the message is older
// than the client's loaded window.
export const findAskMessage = query({
  args: { decision_id: v.id("session_decisions") },
  handler: async (ctx, args) => {
    const row = await readableDecision(ctx, args.decision_id);
    if (!row) return null;

    const ids = [args.decision_id.toString(), ...(row.short_id ? [row.short_id] : [])];
    const mentions = (text: string | undefined) => !!text && ids.some((id) => text.includes(id));
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", row.conversation_id))
      .order("asc")
      .collect();
    // tool-call id → its message: a hit inside a tool RESULT resolves to the
    // message carrying the call, because the result rides a content-less
    // carrier row that the client renders folded into the call's row.
    const callMessage = new Map<string, (typeof messages)[number]>();
    for (const m of messages) for (const tc of m.tool_calls ?? []) callMessage.set(tc.id, m);
    for (const m of messages) {
      if (mentions(m.content) || m.tool_calls?.some((tc) => mentions(tc.input))) {
        return { message_id: m._id, timestamp: m.timestamp };
      }
      const hit = m.tool_results?.find((r) => mentions(r.content));
      if (hit) {
        const call = callMessage.get(hit.tool_use_id) ?? m;
        return { message_id: call._id, timestamp: call.timestamp };
      }
    }
    return null;
  },
});

// The queue (D2): pending rows from the viewer's decision_inbox, joined to
// their decisions, plus the day's resolved ones. Rows minted before the inbox
// existed have no inbox row and no asked_user_ids: they still list through the
// owner index as before, so nothing already in a queue disappears.
// The asking session, resolved when the row is READ. session_title and
// project_path are stamped at ask time, and a session is usually untitled in
// its first minutes — the stamp taken then is empty forever, which is why an
// old decision read "See the conversation" with nothing to identify it. The
// conversation's current title is the truth, so every read overlays it.
export async function withLiveSession<T extends { conversation_id: Id<"conversations">; session_title?: string; project_path?: string }>(
  ctx: Ctx,
  rows: T[],
): Promise<T[]> {
  const seen = new Map<string, { title?: string; project_path?: string }>();
  const out: T[] = [];
  for (const r of rows) {
    const key = String(r.conversation_id);
    let live = seen.get(key);
    if (!live) {
      const conversation = await ctx.db.get(r.conversation_id);
      live = { title: conversation?.title, project_path: conversation?.project_path };
      seen.set(key, live);
    }
    out.push({
      ...r,
      session_title: live.title ?? r.session_title,
      project_path: live.project_path ?? r.project_path,
    });
  }
  return out;
}

export async function listForUserCore(ctx: Ctx, userId: Id<"users">, now: number, keepSnoozed = false): Promise<DecisionRow[]> {
  const cutoff = now - RESOLVED_WINDOW_MS;
  const out = new Map<string, DecisionRow>();

  // Pending rows whole; resolved ones only inside the window, by index. Reading
  // every row a person was ever asked, to keep the last day's, cost 12 MB a call.
  const keep = (d: DecisionRow) => d.status === "pending" || (d.resolved_at ?? 0) >= cutoff;
  for (const d of await pendingQueueDecisions(ctx, userId, keepSnoozed)) if (keep(d)) out.set(String(d._id), d);
  const doneRows = await ctx.db.query("decision_inbox").withIndex("by_user_status_at", (q: any) => q.eq("user_id", userId).eq("status", "done").gte("status_at", cutoff)).collect();
  for (const r of doneRows) {
    const d: DecisionRow | null = await ctx.db.get(r.decision_id);
    if (!d) continue;
    // A stale inbox row from before assignment must not keep the card on
    // the previous person's stack: asked_user_ids is the people set.
    if (d.asked_user_ids !== undefined && !d.asked_user_ids.some((id) => String(id) === String(userId))) continue;
    if (keep(d)) out.set(String(d._id), d);
  }

  for (const status of ["answered", "dismissed", "withdrawn"] as const) {
    const rows: DecisionRow[] = await ctx.db.query("session_decisions").withIndex("by_user_status_resolved", (q: any) => q.eq("user_id", userId).eq("status", status).gte("resolved_at", cutoff)).collect();
    for (const r of rows) {
      if (r.asked_user_ids === undefined) out.set(String(r._id), r); // otherwise an inbox row carries it
    }
  }
  // A decision escalated to this person comes first (decisionHandoff.ts); the rest keep their order.
  const escalatedHere = (d: DecisionRow) => d.status === "pending" && !!d.escalated?.to.some((id) => String(id) === String(userId));
  const rows = Array.from(out.values()).sort((a, b) => Number(escalatedHere(b)) - Number(escalatedHere(a)));
  return withLiveSession(ctx, await currentDecisions(ctx, rows));
}

export const listForUser = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    // A snoozed decision still comes, marked out of the queue with its wake time (decisionRowsForViewer).
    return decisionRowsForViewer(ctx, userId, await listForUserCore(ctx, userId, Date.now(), true), () => true);
  },
});

// ── The team's line decisions (the Line page's decision inbox) ────────────────

/** Findings one problem's severity read covers: the worst among the newest. Small, since a page of decisions reads one
 *  problem each. */
const SEVERITY_SIGNALS_CAP = 30;
/** Pending decisions the Line's queue reads, newest first. */
const PENDING_DECISIONS_CAP = 2000;
/** Waiting trial cards one workspace's read covers. */
const WAITING_TRIAL_CARDS_CAP = 1000;

/**
 * Decision rows as the web's one decision collection holds them, whichever
 * feed sends them (the viewer's queue, listForUser, or the team's line
 * decisions, listOpenForLines), so a row two feeds send reads the same from
 * either: the live session's title, `in_queue` (in the viewer's own queue,
 * which the queue surfaces read), `passed_to` as who it was given to (null
 * when nobody), and a line decision's `problem_severity`, the worst finding's
 * on its problem (1 to 10, null when no judge scored one). Takes rows that
 * already stand and carry their live session (withLiveSession over
 * currentDecisions): each check reads the run, its problem and its workflow
 * per row, so a feed runs it once.
 */
export async function decisionRowsForViewer(ctx: Ctx, viewerId: Id<"users">, given: DecisionRow[], inQueue: (row: DecisionRow) => boolean | Promise<boolean>, extra: Record<string, unknown> = {}) {
  // A priority card's row reaches its person and nobody else, whichever feed read it (lib/priorityCardAccess).
  const rows = await withDecisionFacts(ctx, given.filter((r) => priorityCardVisibleTo(r, viewerId)));
  const severity = new Map<string, number | null>();
  const ended = new Map<string, Promise<boolean>>();
  const sessions = new Map<string, Promise<Doc<"conversations"> | null>>();
  const sessionOf = (id: Id<"conversations">) => { const k = String(id); if (!sessions.has(k)) sessions.set(k, ctx.db.get(id)); return sessions.get(k)!; };
  const now = Date.now();
  const out = [];
  for (const r of rows) {
    let worst: number | null = null;
    if (r.workflow_run_id && r.task_id) {
      const key = String(r.task_id);
      if (!severity.has(key)) {
        const signals = await ctx.db.query("signals").withIndex("by_task", (q: any) => q.eq("task_id", r.task_id)).order("desc").take(SEVERITY_SIGNALS_CAP);
        const scored = signals.map((x: any) => x.severity).filter((n: unknown): n is number => typeof n === "number");
        severity.set(key, scored.length ? Math.max(...scored) : null);
      }
      worst = severity.get(key) ?? null;
    }
    // A row the viewer's queue holds but for its session having ended says so (`asker_ended`), so the queue feed,
    // which sent it, still answers for it in the web's prune and lets it go once it leaves the viewer's list.
    // One the viewer snoozed is out of their queue until it wakes, whichever feed sends it; `snoozed_until` is null
    // otherwise, so a delta merge drops a woken snooze.
    const park = r.status === "pending" ? await viewerPark(ctx, r._id, viewerId, now) : { snoozed_until: null, parked_on: null, park_note: null };
    const queued = park.snoozed_until === null && park.parked_on === null && (await inQueue(r));
    const askerGone = queued && (await askerEnded(ctx, viewerId, r, ended));
    // A plan's open card says whether its session can still take the answer (planSessionGone), whichever feed sends it: the
    // plan's bar reads that, not `asker_ended`, which is the queue's word and counts a session a person only closed.
    const planGone = r.plan_review && (r.status === "pending" || r.status === "checking") ? planSessionGone(await sessionOf(r.conversation_id)) : undefined;
    // Re-explain (decisionReexplain.ts): the viewer's own rewrite, never another reader's.
    const reexplain = r.status === "pending" ? await viewerReexplain(ctx, r, viewerId) : null;
    out.push({ ...r, ...extra, reexplain, passed_to: r.passed_to ? { by: r.passed_to.by, id: r.passed_to.id, kind: r.passed_to.kind, ...(r.passed_to.note ? { note: r.passed_to.note } : {}) } : null, in_queue: queued && !askerGone, ...(askerGone ? { asker_ended: true } : {}), ...(planGone === undefined ? {} : { asker_gone: planGone }), ...park, until: r.until ?? null, problem_severity: worst });
  }
  return out;
}

/**
 * Whether an open decision is the session's own question and that session reads as Closed in `viewerId`'s inbox,
 * exactly as the inbox reads it (conversations stampInboxViewerFields): the row its people share, with a team
 * session's stamps replaced by the viewer's own triage; a viewer who is neither its author nor an owner never has it
 * closed. A Close counts, never a kill (shared isClosedSession), which a run's stations get when they finish. Such a
 * decision leaves that person's queues but stays answerable from its page and its session; an answer enters the
 * session as a person's message, which reopens it (pendingMessages enqueue), and a reopened session's decisions come
 * back to the queue.
 *
 * Only the session's own ask counts (sessionOwnAsk). A run's gate belongs to the run, a problem's or card's question to
 * the work it names, and a card the server posts (a merge approval, the team's areas) is set down in whichever session
 * was handy: each waits on its answer whatever became of the session it sits in.
 */
export function askerEnded(ctx: Ctx, viewerId: Id<"users">, row: Pick<DecisionRow, "status" | "conversation_id" | "workflow_run_id" | "task_id" | "card" | "approval_card" | "asked_message_count">, memo: Map<string, Promise<boolean>> = new Map()): Promise<boolean> {
  if (row.status !== "pending" || !sessionOwnAsk(row)) return Promise.resolve(false);
  const key = String(row.conversation_id);
  if (!memo.has(key)) memo.set(key, (async () => {
    const conv: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
    if (!conv) return false;
    const mine = await sessionOwnerRow(ctx, conv._id, viewerId, conv);
    if (String(conv.user_id) !== String(viewerId) && !mine) return false;
    const seen: any = { ...conv };
    if (mine?.team_id) overlayViewerTriage(seen, mine.triage);
    return isClosedSession(seen);
  })());
  return memo.get(key)!;
}

/** A question the session asked of its own accord (`ask`, which alone stamps `asked_message_count`), about no run,
 *  problem or card. */
function sessionOwnAsk(row: Pick<DecisionRow, "workflow_run_id" | "task_id" | "card" | "approval_card" | "asked_message_count">): boolean {
  return row.asked_message_count !== undefined && !row.workflow_run_id && !row.task_id && !row.card && !row.approval_card;
}

/** Whether a decision sits in the viewer's own queue: an inbox row of theirs, or (an older row) they asked it. */
export async function inViewerQueue(ctx: Ctx, row: DecisionRow, userId: Id<"users">): Promise<boolean> {
  if (row.asked_user_ids === undefined) return String(row.user_id) === String(userId);
  if (!row.asked_user_ids.some((id) => String(id) === String(userId))) return false;
  const inbox = await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", row._id)).collect();
  return inbox.some((i: any) => String(i.user_id) === String(userId) && i.status === "pending");
}

/**
 * Every open decision a line asks about a problem in one workspace (a team's,
 * or the viewer's own), whoever it was asked of or given to: the Line page's
 * decision inbox, the same for every member of the team. Read by index: a
 * trial's through its waiting cards, a line project's from the workspace's own
 * pending decisions (a team's by its routing stamp, by_team_status_created;
 * the personal workspace's the viewer's own), newest first, kept when a run
 * asked them about an open problem of the workspace. Reading through each
 * project's open problems instead stopped at a page of the oldest, so in a
 * workspace holding thousands of open problems the newest ones' decisions
 * never showed.
 * `line_workspace` names the workspace each row came from: the web's feed
 * prunes by it. The workspaces are the ones the Line page reads at once.
 */
export const listOpenForLines = query({
  args: { workspaces: v.array(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const out = [];
    const askedTasks = new Map<string, Doc<"tasks"> | null>();
    for (const workspace of [...new Set(args.workspaces)].slice(0, 20)) {
      const [kind, id] = workspace.split(":");
      if (kind === "user" ? id !== String(userId) : kind !== "team" || !(await isTeamMember(ctx, userId, id as Id<"teams">))) continue;
      // The workspace's own pending rows: a team's routed to it (session_decisions.team_id, lib/decisionTeam.ts), the
      // personal workspace's asked by the viewer's own sessions.
      const pending: DecisionRow[] = kind === "team"
        ? await ctx.db.query("session_decisions").withIndex("by_team_status_created", (q: any) => q.eq("team_id", id as Id<"teams">).eq("status", "pending")).order("desc").take(PENDING_DECISIONS_CAP)
        : await ctx.db.query("session_decisions").withIndex("by_user_status_created", (q: any) => q.eq("user_id", userId).eq("status", "pending")).order("desc").take(PENDING_DECISIONS_CAP);
      const asked = pending.filter((d) => d.workflow_run_id && d.task_id);
      for (const d of asked) if (!askedTasks.has(String(d.task_id))) askedTasks.set(String(d.task_id), await ctx.db.get(d.task_id as Id<"tasks">));
      const projects = await ctx.db.query("projects").withIndex("by_workspace", (q: any) => q.eq("workspace", workspace)).collect();
      const trialProjects = new Set(projects.filter((p: Doc<"projects">) => p.line_trial).map((p: Doc<"projects">) => String(p._id)));
      const rows: DecisionRow[] = [];
      const seen = new Set<string>();
      const take = (d: DecisionRow | null) => {
        if (!d || d.status !== "pending" || !d.workflow_run_id || seen.has(String(d._id))) return;
        seen.add(String(d._id));
        rows.push(d);
      };
      // A trial files a card for every decision its runs ask (fileTrialCard), so its open decisions are its waiting
      // cards', read by index however many problems the trial opened.
      const waiting = await ctx.db.query("trial_cards").withIndex("by_workspace_status_created", (q: any) => q.eq("workspace", workspace).eq("status", "waiting")).take(WAITING_TRIAL_CARDS_CAP);
      for (const card of waiting) {
        if (!card.decision_id) continue;
        // A problem private to its owner inside the team is theirs alone.
        const task = await ctx.db.get(card.task_id);
        if (task?.workspace === workspace) take(await ctx.db.get(card.decision_id));
      }
      for (const d of asked) {
        const task = askedTasks.get(String(d.task_id));
        if (!task || !lineFeedHoldsTask(task, workspace)) continue;
        if (task.project_id && trialProjects.has(String(task.project_id))) continue;
        take(d);
      }
      const standing = await withLiveSession(ctx, await currentDecisions(ctx, rows));
      out.push(...(await decisionRowsForViewer(ctx, userId, standing, (r) => inViewerQueue(ctx, r, userId), { line_workspace: workspace })));
    }
    return out;
  },
});

// A role's view: pending decisions it holds, and pending decisions on whose
// ladder it sits (a recommendation still wanted). Readable by anyone who can
// access the role.
// The open decisions a role is on the hook for: rows it holds, plus pending
// rows whose ladder names it inside the window a role page shows. Shared by
// the role page list and the brief's open count (org.computeScopeSummary),
// so the two never disagree.
export async function pendingOnLadder(ctx: Ctx, roleId: Id<"org_roles">, now: number): Promise<DecisionRow[]> {
  const out = new Map<string, DecisionRow>();
  const held: DecisionRow[] = await ctx.db
    .query("session_decisions")
    .withIndex("by_holder_status", (q: any) => q.eq("holder_key", `role:${roleId}`).eq("status", "pending"))
    .collect();
  for (const r of held) out.set(String(r._id), r);
  const recent: DecisionRow[] = await ctx.db
    .query("session_decisions")
    .withIndex("by_status_created", (q: any) => q.eq("status", "pending").gte("created_at", now - HANDLED_WINDOW_MS))
    .collect();
  for (const r of recent) {
    if ((r.hops ?? []).some((h) => String(h.role_id) === String(roleId))) out.set(String(r._id), r);
  }
  return currentDecisions(ctx, Array.from(out.values()));
}

export const listForRole = query({
  args: { role_id: v.id("org_roles") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const role = await ctx.db.get(args.role_id);
    if (!role || !(await userCanAccessRole(ctx, userId, role))) return [];
    const rows = await pendingOnLadder(ctx, args.role_id, Date.now());
    // Any member may open the role page, but each row still answers to the
    // asking conversation's visibility (userMayRead), so a private session's
    // decisions do not show to the whole team through the role.
    const visible: DecisionRow[] = [];
    for (const r of rows) if (await userMayRead(ctx, userId, r)) visible.push(r);
    return visible.map((r) => ({ ...r, held_by_role: r.holder_key === `role:${args.role_id}` }));
  },
});

// "Handled without you": decisions among the viewer's people set that a role
// answered under a grant in the last 14 days, with the grant so the card can
// offer disagree and reopen.
export const listHandledByRoles = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const cutoff = Date.now() - HANDLED_WINDOW_MS;
    const inbox = await ctx.db
      .query("decision_inbox")
      .withIndex("by_user_status_at", (q) => q.eq("user_id", userId).eq("status", "done").gte("status_at", cutoff))
      .collect();
    const out = [];
    for (const r of inbox) {
      const d = await ctx.db.get(r.decision_id);
      if (!d || d.status !== "answered" || d.answered_by?.kind !== "role" || (d.resolved_at ?? 0) < cutoff || !priorityCardVisibleTo(d, userId)) continue;
      out.push({
        ...d,
        role: await roleSummary(ctx, d.answered_by.id as Id<"org_roles">),
        grant: d.grant_id ? await ctx.db.get(d.grant_id) : null,
      });
    }
    out.sort((a, b) => (b.resolved_at ?? 0) - (a.resolved_at ?? 0));
    return out;
  },
});
