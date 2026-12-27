// Who may read a session decision, act on one, and the pages filed on it. A leaf, so a
// module sessionDecisions.ts itself imports (artifacts.ts) can ask the same
// question without an import cycle.
import type { Doc, Id } from "../_generated/dataModel";
import { canAccessConversation, canAccessTask } from "./access";
import { isExpiredTemporary, teamReadLevel } from "../privacy";
import { roleGrants } from "./orgAccess";
import { isTeamAdmin, teamVisibleConvTeam } from "../privacy";
import { isPriorityCard, priorityCardVisibleTo } from "./priorityCardAccess";
import { conversationOfSessionRef } from "../conversationSessionLookup";
import { answerLabel } from "./decisionVerdict";
import { optionIsShip, shipOption } from "@codecast/shared/contracts/shipAnswer";

type DecisionRow = Doc<"session_decisions">;
type Ctx = { db: any };

/** Whether `userId` drives the run `runId`, and that run was started by `conversationId`. */
export async function runAsksThrough(ctx: Ctx, userId: Id<"users">, runId: Id<"workflow_runs"> | undefined, conversationId: Id<"conversations">): Promise<boolean> {
  const run: any = runId ? await ctx.db.get(runId) : null;
  return !!run && String(run.user_id) === String(userId) && String(run.spawner_conversation_id ?? "") === String(conversationId);
}

/** A decision by short id ("sd-N") or Convex id. */
export async function findDecision(ctx: Ctx, ref: string): Promise<DecisionRow | null> {
  if (/^sd-\d+$/.test(ref)) {
    return (
      (await ctx.db
        .query("session_decisions")
        .withIndex("by_short_id", (q: any) => q.eq("short_id", ref))
        .first()) ?? null
    );
  }
  const id = ctx.db.normalizeId("session_decisions", ref);
  return id ? await ctx.db.get(id) : null;
}

// Who may read a decision: its people, anyone who can read the asking
// conversation, and the HOST (or personal owner) of a role on its ladder,
// reading what their seat was asked. Not the role's whole team: a private
// conversation reporting to a team role must not open its decisions to every
// member; team visible conversations are covered by the conversation clause.
// A line decision (a run asks it about a problem) is the problem's: whoever can
// read the problem reads it, answers it and assigns it, so a team's line
// decisions are the whole team's, whichever session asked.
export async function userMayRead(ctx: Ctx, userId: Id<"users">, row: DecisionRow): Promise<boolean> {
  // A priority card is its person's alone, whoever can read the session it sits in (THE RULE on isPriorityCard).
  if (isPriorityCard(row)) return priorityCardVisibleTo(row, userId);
  const people = (row.asked_user_ids ?? [row.user_id]).map(String);
  if (people.includes(String(userId))) return true;
  const conversation = await ctx.db.get(row.conversation_id);
  if (conversation && (await canAccessConversation(ctx as any, userId, conversation))) return true;
  for (const hop of row.hops ?? []) {
    const role = await ctx.db.get(hop.role_id);
    if (role && (await roleGrants(ctx as any, userId, role, () => false))) return true;
  }
  if (row.workflow_run_id && row.task_id) {
    const task = await ctx.db.get(row.task_id);
    if (task && (await canAccessTask(ctx as any, userId, task))) return true;
  }
  return false;
}

/** Whether every member of the team `workspace` names may read a decision, by userMayRead's own rules: the asking
 *  conversation is shared with that team in full, or the problem a run asks about is in its workspace. */
export async function everyMemberMayRead(ctx: Ctx, row: DecisionRow, workspace: string): Promise<boolean> {
  if (isPriorityCard(row)) return false;
  const conversation: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
  if (conversation && !isExpiredTemporary(conversation) && `team:${conversation.team_id}` === workspace && (await teamReadLevel(ctx as any, conversation)) === "content") return true;
  const task: Doc<"tasks"> | null = row.workflow_run_id && row.task_id ? await ctx.db.get(row.task_id) : null;
  return !!task && task.workspace === workspace;
}

/** Whether the card's whole routed team may read its words, so a task filed in that team may quote them: its session is
 *  visible to that team, or it is a line decision on a task of that team's. The same clauses as userMayRead. */
export async function teamMayRead(ctx: Ctx, row: DecisionRow): Promise<boolean> {
  if (!row.team_id || isPriorityCard(row)) return false;
  const team = String(row.team_id);
  const conversation: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
  if (String(teamVisibleConvTeam(conversation) ?? "") === team) return true;
  const task: Doc<"tasks"> | null = row.workflow_run_id && row.task_id ? await ctx.db.get(row.task_id) : null;
  return task?.workspace === `team:${team}`;
}

/** The published pages the asking session filed on the decision: its report and any option's page. */
export function decisionPageSlugs(row: Pick<DecisionRow, "report_slug" | "options">): string[] {
  return [row.report_slug, ...(row.options ?? []).map((o: { page_slug?: string }) => o.page_slug)].filter((s): s is string => !!s);
}

/** Whether the card filed this page and may open it for its readers: it names the page, and the page belongs to the
 *  account that named it there. That is the card's own account, except for the pages a run named through another
 *  account's session (run_pages): the run's account vouches for those, never the account it asked through. */
export function cardFilesPage(row: Pick<DecisionRow, "report_slug" | "options" | "user_id" | "run_pages">, page: Pick<Doc<"artifacts">, "slug" | "user_id">): boolean {
  const namedBy = row.run_pages?.slugs.includes(page.slug) ? row.run_pages.by : row.user_id;
  return decisionPageSlugs(row).includes(page.slug) && String(namedBy) === String(page.user_id);
}

// The row an agent may act on: it must exist and belong to the token's user.
// A decision id is the handle `cast decide` printed; the session id is only a
// sanity check (an agent must not edit another session's question by id).
/** Did the session `ref` names ask `row`? `ref` is the agent's session id or any reference a person has for the session. */
export async function isAskingSession(ctx: any, auth: { userId: any }, row: DecisionRow, ref: string): Promise<boolean> {
  if (row.session_id === ref) return true;
  const conversation = await conversationOfSessionRef(ctx, ref, auth.userId);
  return !!conversation && String(conversation._id) === String(row.conversation_id);
}

export async function ownedDecision(
  ctx: any,
  auth: { userId: any },
  decisionRef: string,
  sessionId?: string
): Promise<{ row: DecisionRow } | { error: string }> {
  const row = await findDecision(ctx, decisionRef);
  if (!row) return { error: "Decision not found" };
  if (row.user_id.toString() !== auth.userId.toString()) return { error: "Unauthorized: not your decision" };
  if (sessionId && !(await isAskingSession(ctx, auth, row, sessionId))) {
    return { error: `Decision belongs to another session. To withdraw it from here, say why it no longer applies: cast decide cancel ${row.short_id ?? decisionRef} --note "<why>"; that session is told.` };
  }
  // A priority card is posted by codecast for its person to answer; no session's agent edits or takes it back.
  if (isPriorityCard(row)) return { error: "Decision not found" };
  return { row };
}

// Every non-pending row explains itself the same way to the CLI: the agent
// learns what happened to the question instead of a bare refusal.
export function resolvedSummary(row: any): { status: string; answer_index?: number; answer_text?: string; answer_label?: string } {
  return {
    status: row.status,
    answer_index: row.answer_index,
    answer_text: row.answer_text,
    answer_label:
      row.answer_index !== undefined
        ? answerLabel(row, { status: "answered", answer_index: row.answer_index, answer_json: row.answer_json })
        : undefined,
  };
}

type Handed = Pick<DecisionRow, "user_id" | "asked_user_ids" | "passed_to">;

// Whether the card's last hand-off came from someone who had it to give. A row passed before `by_holder` existed
// says only who passed it, so it counts when the card was first asked of them.
const handedByHolder = (row: Handed): boolean =>
  !!row.passed_to && (row.passed_to.by_holder ?? (row.passed_to.from ?? [row.user_id]).some((id) => String(id) === String(row.passed_to!.by)));

/**
 * The people whose Ship a card takes: those it was asked of, and whoever one of them handed it to. Anyone who can read
 * a card may take it over to answer it, which moves it to their queue (passCore) and gives their Ship no weight.
 */
export function answerOwners(row: Handed): Id<"users">[] {
  const asked = row.asked_user_ids ?? [row.user_id];
  if (!row.passed_to) return asked;
  const from = row.passed_to.from ?? [row.user_id];
  return row.passed_to.kind === "user" && handedByHolder(row) ? [...from, ...asked] : from;
}

/**
 * What a card asked again writes about its people. One a role holds is taken back to, and takes the Ship of, the people
 * it asks now; whether its pass came from someone who held it was settled when they passed it.
 */
export function askedAgain(row: Handed, people: Id<"users">[]): Partial<Pick<DecisionRow, "asked_user_ids" | "passed_to">> {
  if (row.passed_to?.kind !== "role") return { asked_user_ids: people };
  return { asked_user_ids: people, passed_to: { ...row.passed_to, from: people, by_holder: handedByHolder(row) } };
}

type Shippable = Pick<DecisionRow, "options" | "workflow_run_id" | "card">;
const canShip = (row: Shippable): boolean => !!row.workflow_run_id || !!row.card || row.options.some((o) => shipOption(o) || optionIsShip(o.label));

/** The people who may group a card into a stack, whose delegate role can then answer it: on a card that can Ship, its owners. */
export const stackableBy = (row: Handed & Shippable): Id<"users">[] => [...(canShip(row) ? answerOwners(row) : row.asked_user_ids ?? []), row.user_id];

/** Whether a card passed to a role is the role's to answer on the passer's word: on a card that can Ship, only a holder's. */
export const passGivesAnswer = (row: Handed & Shippable, roleId: Id<"org_roles">): boolean =>
  row.passed_to?.kind === "role" && row.passed_to.id === String(roleId) && (handedByHolder(row) || !canShip(row));

/**
 * Whether a role is on a card that can Ship only because someone who did not hold it passed it there. Such a role hears
 * the card and recommends; it does not answer, whatever it is granted. One its own ladder reaches is not affected.
 */
export function roleOnlyHears(row: Handed & Shippable & Pick<DecisionRow, "hops">, roleId: Id<"org_roles">): boolean {
  if (!canShip(row)) return false;
  const hop = (row.hops ?? []).find((h) => String(h.role_id) === String(roleId));
  if (hop) return !!hop.by_reader;
  return row.passed_to?.kind === "role" && row.passed_to.id === String(roleId) && !handedByHolder(row);
}

/**
 * Whether this person has the card to give: one whose Ship it takes, the account a role holding it runs as, or an admin
 * of its team, who shares its cards out (decisionShareOut).
 */
export async function mayHandOn(ctx: Ctx, userId: Id<"users">, row: Handed & Pick<DecisionRow, "holder">, teamId: Id<"teams"> | undefined): Promise<boolean> {
  if (answerOwners(row).some((id) => String(id) === String(userId))) return true;
  if (teamId && (await isTeamAdmin(ctx as any, userId, teamId))) return true;
  if (row.holder?.kind !== "role" || (row.passed_to && !handedByHolder(row))) return false;
  const role = await ctx.db.get(row.holder.id as Id<"org_roles">);
  return !!role && String(role.host_user_id) === String(userId);
}

/**
 * Whether an answer to a run's gate card is a merge yes from someone outside the card's owner set
 * (answerOwners). Such a yes is no answer to the gate: the run goes back to its presenting station, which
 * asks the right people again (sessionDecisions settleGateRun). A role or policy answering under a grant is the
 * owners' own delegation, so only a person's answer is read here.
 */
export function approvalOutsideOwners(
  row: Handed & Pick<DecisionRow, "options">,
  verdict: { status: string; answer_index?: number },
  by: { kind: string; user_id?: Id<"users"> },
): boolean {
  if (verdict.status !== "answered" || by.kind !== "user" || !by.user_id) return false;
  const chosen = row.options[verdict.answer_index ?? -1]; // a Ship by its route or its words: the stricter reading
  if (!shipOption(chosen) && !optionIsShip(chosen?.label)) return false;
  return !answerOwners(row).some((id) => String(id) === String(by.user_id));
}

/** The same of a card already answered, for a reader that comes to it later. */
export const shippedByOutsider = (card: DecisionRow): boolean =>
  card.answered_by?.kind === "user" && approvalOutsideOwners(card, card, { kind: "user", user_id: card.answered_by.id as Id<"users"> });
