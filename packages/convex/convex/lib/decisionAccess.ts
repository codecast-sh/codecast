import { decisionPageSlugs } from "./decisionParkWake";
export { decisionPageSlugs } from "./decisionParkWake";
// Who may read a session decision, act on one, and the pages filed on it. A leaf, so a
// module sessionDecisions.ts itself imports (artifacts.ts) can ask the same
// question without an import cycle.
import type { Doc, Id } from "../_generated/dataModel";
import { canAccessConversation, canAccessTask } from "./access";
import { canReadChange } from "./codeChangeRead";
import { roleGrants } from "./orgAccess";
import { isExpiredTemporary, isTeamAdmin, teamReadLevel } from "../privacy";
import { isPriorityCard, priorityCardVisibleTo } from "./priorityCardAccess";
import { conversationOfSessionRef } from "../conversationSessionLookup";
import { answerLabel } from "./decisionVerdict";
import { carriedByAgent } from "./answerRoute";
import { optionIsShip, shipOption } from "@codecast/shared/contracts/shipAnswer";
import { verdictOfOption } from "@codecast/shared/contracts/changeCard";
import { matchGateChoice, namesGateKey } from "@codecast/shared/contracts/gateReply";

export { planReviewRefusal, sameReviewCard } from "./planReview";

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
// decisions are the whole team's, whichever session asked. A card about a code
// change is its change's (changes.md CH14): its readers, and the people and
// seats it asks, whichever session asked and whatever task the change is for.
export async function userMayRead(ctx: Ctx, userId: Id<"users">, row: DecisionRow): Promise<boolean> {
  // A priority card is its person's alone, whoever can read the session it sits in (THE RULE on isPriorityCard).
  if (isPriorityCard(row)) return priorityCardVisibleTo(row, userId);
  const people = (row.asked_user_ids ?? [row.user_id]).map(String);
  if (people.includes(String(userId))) return true;
  for (const hop of row.hops ?? []) {
    const role = await ctx.db.get(hop.role_id);
    if (role && (await roleGrants(ctx as any, userId, role, () => false))) return true;
  }
  if (row.change_id) {
    const change: Doc<"code_changes"> | null = await ctx.db.get(row.change_id);
    return !!change && canReadChange(ctx, userId, change);
  }
  const conversation = await ctx.db.get(row.conversation_id);
  if (conversation && (await canAccessConversation(ctx as any, userId, conversation))) return true;
  if (row.workflow_run_id && row.task_id) {
    const task = await ctx.db.get(row.task_id);
    if (task && (await canAccessTask(ctx as any, userId, task))) return true;
  }
  return false;
}

/** Whether every member of the team `workspace` names may read a decision, by userMayRead's own rules: the change
 *  it is about is in that team's workspace, or, for any other card, the asking conversation is shared with the team in
 *  full or the problem a run asks about is in its workspace. */
export async function everyMemberMayRead(ctx: Ctx, row: DecisionRow, workspace: string): Promise<boolean> {
  if (isPriorityCard(row)) return false;
  if (row.change_id) {
    const change: Doc<"code_changes"> | null = await ctx.db.get(row.change_id);
    return change?.workspace === workspace;
  }
  const conversation: Doc<"conversations"> | null = await ctx.db.get(row.conversation_id);
  if (conversation && !isExpiredTemporary(conversation) && `team:${conversation.team_id}` === workspace && (await teamReadLevel(ctx as any, conversation)) === "content") return true;
  const task: Doc<"tasks"> | null = row.workflow_run_id && row.task_id ? await ctx.db.get(row.task_id) : null;
  return !!task && task.workspace === workspace;
}

/** Whether the card's whole routed team may read its words, so a task filed in that team may quote them. */
export async function teamMayRead(ctx: Ctx, row: DecisionRow): Promise<boolean> {
  return !!row.team_id && (await everyMemberMayRead(ctx, row, `team:${row.team_id}`));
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

type Hop = NonNullable<DecisionRow["hops"]>[number];

/**
 * A card's ladder with each role a reader's pass brought there marked (`by_reader`). A pass from before the mark left
 * its role unmarked: on or after that pass, the role's line is the pass's own or was written since, so it counts as the
 * pass's; an earlier line is the ladder's. This reads `passed_to` and the lines' times, so whatever replaces either
 * writes these back, and one that keeps the pass writes markedPass with them.
 */
export function markedHops(row: Handed & Pick<DecisionRow, "hops">): Hop[] {
  const pass = row.passed_to;
  const unmarked = pass?.kind === "role" && pass.by_holder === undefined && !handedByHolder(row) ? pass : undefined;
  return (row.hops ?? []).map((h) => (unmarked && !h.by_reader && String(h.role_id) === unmarked.id && h.at >= (unmarked.at ?? 0) ? { ...h, by_reader: true } : h));
}

/** The card's pass with who made it settled, so its ladder's lines may be written again without being read as the pass's. */
export const markedPass = (row: Handed): Pick<DecisionRow, "passed_to"> => (row.passed_to ? { passed_to: { ...row.passed_to, by_holder: handedByHolder(row) } } : {});

/**
 * The people whose Ship a card takes: those it was asked of, and whoever one of them handed it to. Anyone who can read
 * a card may take it over to answer it, which moves it to their queue (passCore) and gives their Ship no weight; a card that can Ship stays in its people's queue as well (askedAfter).
 */
export function answerOwners(row: Handed): Id<"users">[] {
  const asked = row.asked_user_ids ?? [row.user_id];
  if (!row.passed_to) return asked;
  const from = row.passed_to.from ?? [row.user_id];
  return row.passed_to.kind === "user" && handedByHolder(row) ? [...from, ...asked] : row.passed_to.owners ?? from;
}

/**
 * What a card asked again writes about its people. One a role holds is taken back to, and takes the Ship of, the people
 * it asks now; whether its pass came from someone who held it was settled when they passed it.
 */
export function askedAgain(row: Handed & Pick<DecisionRow, "hops">, people: Id<"users">[]): Partial<Pick<DecisionRow, "asked_user_ids" | "passed_to" | "hops">> {
  if (row.passed_to?.kind !== "role") return { asked_user_ids: people };
  return { asked_user_ids: people, passed_to: { ...row.passed_to, from: people, owners: undefined, by_holder: handedByHolder(row) }, ...(row.hops ? { hops: markedHops(row) } : {}) };
}

// Whether an option or a gate's edge ships, by its route or its words, a leading key ("[S] Ship") left out: the stricter
// reading of each, since an answer that reads as anything else is let through.
const ships = (o: { label?: unknown; route?: string } | undefined): boolean =>
  shipOption(o) || optionIsShip(o?.label) || verdictOfOption(o?.label === undefined ? undefined : String(o.label)) === "ship";

type Shippable = Pick<DecisionRow, "options" | "workflow_run_id" | "card">;
export const canShip = (row: Shippable): boolean => !!row.workflow_run_id || !!row.card || row.options.some(ships);

/**
 * Whom a card is asked of once it is given to `to`. A holder's hand-off moves it to them. A reader's take-over of a card
 * that can Ship adds them and takes it from nobody who had it: their Ship does not count, so the owners keep the card in
 * their queue, and the reading of it that being asked gives them. A trial's question sits in nobody's queue until the
 * team assigns it, so assigning it moves it whole.
 */
export function askedAfter(row: Handed & Shippable & Pick<DecisionRow, "trial">, to: Id<"users">[], byHolder: boolean): Id<"users">[] {
  if (byHolder || row.trial || !canShip(row)) return to;
  const owners = answerOwners(row);
  const has = (ids: Id<"users">[], id: Id<"users">) => ids.some((x) => String(x) === String(id));
  const had = (row.asked_user_ids ?? [row.user_id]).filter((id) => has(owners, id));
  const keep = had.length ? had : owners;
  return [...keep, ...to.filter((id) => !has(keep, id))];
}

/** The people who may group a card into a stack: its own people and the account that asked it. Whether the stack may then answer it is its owner's standing (lib/stackAuthority). */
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
  const hop = markedHops(row).find((h) => String(h.role_id) === String(roleId));
  if (hop) return !!hop.by_reader;
  return row.passed_to?.kind === "role" && row.passed_to.id === String(roleId) && !handedByHolder(row);
}

/**
 * Whether this person has the card to give: one whose Ship it takes, or an admin of its team, who shares its cards out
 * (decisionShareOut). The account a role runs as may move a card the role holds, which gives nobody a Ship: a role's
 * answer is the role's, never its host's.
 */
export async function mayHandOn(ctx: Ctx, userId: Id<"users">, row: Handed, teamId: Id<"teams"> | undefined): Promise<boolean> {
  if (answerOwners(row).some((id) => String(id) === String(userId))) return true;
  return !!teamId && (await isTeamAdmin(ctx as any, userId, teamId));
}

// What the key S means on a card that can Ship where no edge is known by it: the run's graph is not pinned, or no run is
// at hand. On any other question it is an answer like any word.
const SHIP_EDGE = [{ key: "S", label: "Ship" }];

type GateRead = { response: string; edges: ReadonlyArray<{ key: string; label: string }> };

/** Whether an answer is a Ship: by the option picked, or by the words typed with none picked (a gate's own edges with `gate`). */
export function answersShip(row: Shippable, verdict: { status: string; answer_index?: number; answer_text?: string }, gate?: GateRead): boolean {
  if (verdict.status !== "answered") return false;
  const typed = verdict.answer_index === undefined ? verdict.answer_text ?? "" : "";
  const edge = matchGateChoice(gate?.response ?? (namesGateKey(typed) ? typed : ""), [...(gate?.edges ?? []), ...(gate || canShip(row) ? SHIP_EDGE : [])]);
  // Gate keys use the runner's matcher above. Free text must name the whole choice.
  const words = typed.trim().toLowerCase();
  return ships(row.options[verdict.answer_index ?? -1]) || ships(edge) ||
    (!!words && canShip(row) && (words === "ship" || row.options.some((o) => o.label.trim().toLowerCase() === words && ships(o))));
}

/**
 * Whether a person gave this answer themself: signed in on the web or the phone, or by a text from their own number.
 * An api token alone says only whose machine asked, and every agent on that machine holds it.
 */
export const answeredInPerson = (by: { kind: string; user_id?: Id<"users">; via?: unknown; agent_tab?: boolean; signed_in?: boolean; texted?: boolean }): boolean =>
  by.kind === "user" && !!by.user_id && !carriedByAgent(by) && (!!by.signed_in || !!by.texted);

/**
 * Whether an answer to a run's gate card is a merge yes from someone outside the card's owner set
 * (answerOwners). Such a yes is no answer to the gate: the run goes back to its presenting station, which
 * asks the right people again (sessionDecisions settleGateRun). A role or policy answering under a grant is the
 * owners' own delegation, so only a person's answer is read here. `gate` is what the run would go by: the words it is
 * handed and its edges. A reader with no run at hand goes by the words typed with no option picked.
 */
export function approvalOutsideOwners(
  row: Handed & Shippable,
  verdict: { status: string; answer_index?: number; answer_text?: string },
  by: { kind: string; user_id?: Id<"users"> },
  gate?: GateRead,
): boolean {
  if (by.kind !== "user" || !by.user_id || !answersShip(row, verdict, gate)) return false;
  return !answerOwners(row).some((id) => String(id) === String(by.user_id));
}

/** The same of a card already answered, for a reader that comes to it later. */
export const shippedByOutsider = (card: DecisionRow, gate?: Parameters<typeof approvalOutsideOwners>[3]): boolean =>
  card.answered_by?.kind === "user" && approvalOutsideOwners(card, card, { kind: "user", user_id: card.answered_by.id as Id<"users"> }, gate);
