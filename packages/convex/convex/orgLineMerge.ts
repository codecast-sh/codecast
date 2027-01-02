// The line's merge step (docs/architecture/the-line.md L12). A line may end
// in a merge of the approved branch into the default branch when its checks
// pass. Two things allow it, and both are a person's: the role's `merge`
// authority grant (org-hire.md H4: kind write, id "merge", a per_day limit;
// the one the Release Captain template carries) and the line's own switch,
// `org_roles.line_merge`, off unless a person turns it on for that line. The
// runner's merge node asks `check` before it touches git and `record` after
// the push; the second re-reads the allowance inside the write, so two runs
// cannot both take the last merge of the day. A run no role is behind merges
// on a person's word instead (`personAuthorized`): a Ship on a card of the
// change, or, for a run a script station of its own graph cleared to land
// (`clearForMerge`), the person who started it.

import { publicPersonName } from "./lib/personNaming";
import { internalMutation, mutation, query } from "./functions";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { requireRole, userCanAccessRole } from "./lib/orgAccess";
import { canReadRun } from "./workflow_runs";
import { canAccessTask, runnerLeft, RUNNER_LEFT } from "./lib/access";
import { trialProjectOf } from "./lineTrial";
import { countersFor } from "./lib/orgCaps";
import { mergeReportLine } from "./lib/orgRoutine";
import { MERGE_AUTHORITY_ID, MERGE_AUTHORITY_LABEL, mergeAllowance, mergeGrantOf } from "./lib/lineMerge";
export { MERGE_AUTHORITY_ID, MERGE_AUTHORITY_LABEL, mergeAllowance, mergeGrantOf, type MergeAllowance } from "./lib/lineMerge";
import { performSetAuthority } from "./orgRoles";
import { noteOnRun } from "./lib/runNotes";
import { fileVerdict } from "./lib/runVerdict";
import { getAuthenticatedUserId, tellRole } from "./pendingMessages";
import { roleOfRun } from "./lib/actor";
import { roleMergeAllowance } from "./lib/regretRead";
import { leadsTo, REVIEWED, reviewersBefore, reviewsOnce, runWorkflowOf } from "./lib/runGraph";
import { shippedByOutsider } from "./lib/decisionAccess";
import { personVerdict, cardRef, cardsOfChange, isShipAnswer, shipCards, verdictLabel } from "./lib/taskVerdicts";
import { changeEnforced } from "./lib/changeLock";
import { LANDING_MARK_MS, mayLand } from "./lib/changeGate";
import { pressedSince } from "./lib/pressedChange";
import { findConversationBySessionReference } from "./conversationSessionLookup";
import { headOfRun, rebasePath, reviewPassed, shipCovers, showed, type RebaseLink, type Shown } from "./lib/shipCover";
import { pullOfRun } from "./lib/codeChangePull";
import { mints } from "./lib/codeChangeWrite";
import { changeRefusal } from "./lib/codeChangeRead";
import { reportRefusal } from "./lib/runChange";
import { taskStillOf } from "./lib/changeTasks";
import { recordChangeLanded } from "./lib/codeChangeLanded";
import { branchKey, defaultBranchesOf, repositoryOfRun } from "./lib/changeBranch";
import { heldCiApproval, type CiApproval } from "./lib/ciApproval";
import { gateOf, scheduleApprovalPost, scheduleRunApprovalPost } from "./lib/changeApprovalRows";
import { worksOnRepository } from "./lib/runRepository";
import { normalizeRepository, parseOwnerRepo } from "@codecast/shared/contracts";
import { LIVE_RUN_STATUSES } from "@codecast/shared/contracts/shipRun";

/** The pull request a handoff named in its evidence ("PR: <url>", taskClaim
 *  handoffCommentText), or null. */
export function prUrlFromEvidence(evidence: string | null | undefined): string | null {
  const m = (evidence ?? "").match(/^PR:\s*(https?:\/\/\S+)\s*$/m);
  return m ? m[1] : null;
}

// `cast role line <handle> --merge on|off [--per-day N]`: the line's switch
// (logged like the line itself). Turning it on needs a merge
// grant: one the role already holds, or one written here from --per-day in
// the same gesture, through the one authority path.
export async function performSetLineMerge(
  ctx: any,
  userId: Id<"users">,
  args: { role_id: string; on: boolean; per_day?: number; rate?: { bar: number; min: number } | null; from_session?: string; api_token?: string; human_decision?: string },
): Promise<any> {
  let role = await requireRole(ctx, userId, args.role_id, "admin");
  // The mode is a person's alone (regret.md R7): only a signed-in person's request, which the web sends from its
  // confirm review, may set it; a token (a terminal, an agent's session) may not.
  if (args.rate !== undefined && (args.api_token || args.from_session)) throw new Error("Only a person sets how the merge step decides, from the role's settings");
  if (args.rate) {
    if (!(args.rate.bar > 0 && args.rate.bar <= 1)) throw new Error("The rate's bar is a share above 0 and at most 1 (0.9 is 90%)");
    if (!(Number.isInteger(args.rate.min) && args.rate.min >= 1)) throw new Error("The rate needs a whole number of finished changes, at least 1");
  }
  if (role.status === "retired") throw new Error("That role is retired");
  const now = Date.now();
  if (args.on) {
    const held = mergeGrantOf(role, now);
    if (args.per_day !== undefined) {
      if (!(Number.isInteger(args.per_day) && args.per_day >= 1)) throw new Error("--per-day is a whole number of merges a day, at least 1");
      role = await performSetAuthority(ctx, userId, {
        role_id: String(role._id),
        authority: [{ id: MERGE_AUTHORITY_ID, kind: "write", label: held?.label ?? MERGE_AUTHORITY_LABEL, scope: "the project's repository, into its default branch", limit: { per_day: args.per_day }, expires: "90d" }],
        human_decision: args.human_decision,
      });
    } else if (!held) {
      throw new Error("Turning the merge step on needs a merge authority with a daily limit: pass --per-day <n>, or grant one with cast role authority");
    }
  }
  const was = !!role.line_merge;
  if (was !== args.on) {
    await ctx.db.patch(role._id, { line_merge: args.on ? true : undefined, updated_at: now });
    await ctx.db.insert("org_role_history", {
      role_id: role._id, user_id: userId, actor_type: "user", action: "line_merge", field: "line_merge",
      old_value: String(was), new_value: String(args.on), created_at: now,
    });
  }
  // The mode (regret.md R7): a bar sets the rate, null goes back to the count, absent leaves it.
  if (args.rate !== undefined) {
    const before = role.line_merge_rate ? `${role.line_merge_rate.bar}/${role.line_merge_rate.min}` : "count";
    const after = args.rate ? `${args.rate.bar}/${args.rate.min}` : "count";
    if (before !== after) {
      await ctx.db.patch(role._id, { line_merge_rate: args.rate ? { bar: args.rate.bar, min: args.rate.min, set_by: userId, set_at: now } : undefined, updated_at: now });
      await ctx.db.insert("org_role_history", {
        role_id: role._id, user_id: userId, actor_type: "user", action: "line_merge", field: "line_merge_rate",
        old_value: before, new_value: after, created_at: now,
      });
    }
  }
  const updated = await ctx.db.get(role._id);
  return { ...updated, merge: await roleMergeAllowance(ctx, updated, now, true) };
}

async function requireToken(ctx: any, apiToken: string): Promise<Id<"users">> {
  const auth = await verifyApiToken(ctx, apiToken);
  if (!auth) throw new Error("Unauthorized");
  return auth.userId;
}

/** A person's word that authorizes a merge no role is behind: who, why, and for a Ship that reaches the commit through
 *  recorded rebases, what git must still confirm. */
export type PersonAuthorization = { user_id: string; why: string; shown?: Shown };
/** What a merge is about: the commit about to land, or the one a merge being recorded now put on the default branch. */
type Landing = { head?: string; merged?: string };

/** Who may merge a run with `cast line merge`, on whoever's account: for a role's line, whoever may use the role, else whoever reads the run. */
const mayMergeRun = (ctx: any, userId: Id<"users">, run: any, role: any): Promise<boolean> => (role ? userCanAccessRole(ctx, userId, role) : canReadRun(ctx, userId, run));

/**
 * Who authorizes this merge. A role's line merges under the role's merge
 * authority and allowance. A run with no role behind it merges on a person's
 * word, which counts against no role's limit (`personAuthorized`).
 */
async function runAndRole(ctx: any, userId: Id<"users">, runRef: string, landing: Landing = {}): Promise<{ run: any; role: any; authorizedBy: PersonAuthorization | null }> {
  const run = await ctx.db.get(runRef as Id<"workflow_runs">);
  if (!run) throw new Error(`No run ${runRef}`);
  const role = await roleOfRun(ctx, run);
  if (!(await mayMergeRun(ctx, userId, run, role))) throw new Error("Forbidden");
  return { run, role, authorizedBy: role ? null : await personAuthorized(ctx, run, landing) };
}

// Every refusal ends with these words: a flow reads them to ask at the card instead (a repo's change flow does).
const NOTHING_AUTHORIZES = "so nothing authorizes the merge";

// "answered Revise on sd-N" / "dismissed sd-N": what a verdict was, for a refusal.
const verdictWords = (card: any, ref = cardRef(card)): string =>
  card.status === "dismissed" ? `dismissed ${ref}` : `answered ${verdictLabel(card)} on ${ref}`;

/** The attempt a run is on: a resume that counts as a new attempt moves it, and a cleared stamp holds only for the
 *  attempt it was written in (`run.merge_cleared.attempt`). */
export const runAttempt = (run: { visits_reset_at?: number; created_at: number }): number => run.visits_reset_at ?? run.created_at;

const isOwnCard = (run: any, d: any): boolean => String(d.workflow_run_id ?? "") === String(run._id) || String(d._id) === String(run.gate_decision_id ?? "");

/** The cards about the change a run carries, and the one the run is paused on whatever it names. */
async function cardsAbout(ctx: any, run: any, statuses: string[]): Promise<any[]> {
  const rows = await cardsOfChange(ctx, run, statuses);
  if (run.gate_decision_id && !rows.some((d) => String(d._id) === String(run.gate_decision_id))) {
    const own = await ctx.db.get(run.gate_decision_id);
    if (own) rows.push(own);
  }
  return rows;
}

/**
 * What people said about the work a run lands: the run's own card still waiting, and the answer that decides. A card
 * counts when it is a gate card (it names a run) that offered Ship; a failure gate's "Reopen" or "Drop the task" is no
 * word on shipping. The cards are those about the run's change (changes.md CH10, lib/changeKey rowsOfWork), never another
 * change's of the same task; for a run with no change, its task's. The run's own `gate_decision_id` is always among them.
 *
 * For a change the newest answer decides, whichever run asked. For a run with none, its own card's does, and then the
 * task's newest from a person. A change's card still with its readers waits as one a person can see does (changeGate
 * awaitedAnswer); a run with no change waits only on the latter, as before changes. `covers` is null for a Ship that did
 * not show the commit landing (lib/shipCover). `newest`: the newest answer a person gave; `asked`: that one, when the run asked a person.
 */
async function answerOn(ctx: any, run: any, { head, merged }: Landing) {
  const asking = run.change_id ? ["pending", "checking"] : ["pending"];
  const rows = await cardsAbout(ctx, run, [...asking, "answered", "dismissed"]);
  const isOwn = (d: any) => isOwnCard(run, d);
  const waiting = rows.find((d) => isOwn(d) && asking.includes(d.status)) ?? null;
  const decided = shipCards(rows).filter((d) => (d.status === "answered" || d.status === "dismissed") && (isOwn(d) || (!!d.workflow_run_id && personVerdict(run, d))));
  const card = (run.change_id ? decided[0] : decided.find(isOwn) ?? decided[0]) ?? null;
  const own = !!card && isOwn(card);
  // The commit a merge being recorded made is not one any card showed, and the last question before the push asked this.
  const covers = card && run.change_id && !merged && isShipAnswer(card) ? await shipCovers(ctx, run, card, own, head) : { shown: null };
  // A Ship on the run's own card that does not count: the run did ask a person, whatever other runs' cards say.
  const uncounted = decided.find((d) => isOwn(d) && isShipAnswer(d) && d.answered_by?.kind === "user" && !personVerdict(run, d)) ?? null;
  const asks = !!uncounted || decided.some((d) => isOwn(d) && personVerdict(run, d));
  const newest = decided.find((d) => personVerdict(run, d)) ?? null;
  return { waiting, card, own, covers, uncounted, newest, asked: asks ? newest : null };
}

const uncovered = (card: any, head?: string) => `the Ship on ${cardRef(card)} showed ${card.shown_head?.slice(0, 10) ?? "no commit"}, not ${head ? head.slice(0, 10) : "what this run lands"}`;

/**
 * The person whose word lets a run no role is behind merge, or a refusal (thrown). Every way a run lands asks mayLand first
 * (lib/changeGate), whoever started it and whatever authorized it before. Then, in order:
 * 1. A card of this run still waiting refuses: the run asked, and nobody has answered.
 * 2. The answer that decides (answerOn). A person's Ship that covers the commit authorizes, as that person; Revise, Drop
 *    or a dismissal refuses, and so does a role's or a policy's Ship on the run's own card, which is no person's.
 * 3. A Ship that does not cover the commit refuses the run that asked it, and says nothing about another run.
 *    A Ship from someone the card did not ask is no verdict (lib/decisionAccess answerOwners).
 * 4. Otherwise a run its own graph cleared to land: the stamp a script station wrote (`clearForMergeCore`) in the
 *    run's current attempt, and the person who started the run (`run.user_id`) authorizes it. Every resume, reask
 *    and land-again drops the stamp, so it is never inferred from what a run lacks. An agent account is no person.
 */
export async function personAuthorized(ctx: any, run: any, landing: Landing = {}): Promise<PersonAuthorization> {
  const refused = await mayLand(ctx, run, landing.merged, { merged: !!landing.merged });
  if (refused) throw new Error(`${refused}, ${NOTHING_AUTHORIZES}`);
  const { waiting, card, own, covers } = await answerOn(ctx, run, landing);
  if (waiting) throw new Error(`No role started this run and its card ${cardRef(waiting)} is still waiting on a person, ${NOTHING_AUTHORIZES}`);
  if (card && isShipAnswer(card) && personVerdict(run, card)) {
    if (covers) return { user_id: String(card.answered_by.id), why: `ship on ${own ? "" : "earlier run's "}card ${cardRef(card)}`, ...(covers.shown ? { shown: covers.shown } : {}) };
    if (own) throw new Error(`No role started this run and ${uncovered(card, landing.head)}, ${NOTHING_AUTHORIZES}`);
  } else if (card) {
    if (shippedByOutsider(card)) throw new Error(`No role started this run and someone its card ${cardRef(card)} did not ask answered Ship on it, ${NOTHING_AUTHORIZES}`);
    if (!own) throw new Error(`No role started this run and a person ${verdictWords(card)}, the ${run.change_id ? "change" : "task"}'s newest verdict, ${NOTHING_AUTHORIZES}`);
    const who = card.answered_by?.kind && card.answered_by.kind !== "user" ? `a ${card.answered_by.kind}` : "a person";
    throw new Error(`No role started this run and ${who} ${verdictWords(card, `its card ${cardRef(card)}`)}, ${NOTHING_AUTHORIZES}`);
  }
  const stamp = run.merge_cleared;
  const none = card ? uncovered(card, landing.head) : "no person answered Ship on a card";
  if (!stamp || stamp.attempt !== runAttempt(run)) throw new Error(`No role started this run, its graph did not clear it to land, and ${none}, ${NOTHING_AUTHORIZES}`);
  // It cleared one commit. A run with no change is held to its attempt alone, as before changes.
  const at = run.change_id && !landing.merged ? landing.head ?? headOfRun(run) : undefined;
  if (at && stamp.head_sha && !coversHead(run, stamp.attempt, stamp.head_sha, at)) throw new Error(`No role started this run, its graph cleared ${stamp.head_sha.slice(0, 10)} to land, not ${at.slice(0, 10)}, and ${none}, ${NOTHING_AUTHORIZES}`);
  await requireRunnerPresent(ctx, run);
  const starter: any = await ctx.db.get(run.user_id);
  if (!starter || starter.is_bot) throw new Error(`No role started this run, an agent account started it, and ${none}, ${NOTHING_AUTHORIZES}`);
  const name = publicPersonName(starter) ?? "a person";
  return { user_id: String(run.user_id), why: `cleared by the run's own graph at ${stamp.node_id} (${stamp.why}), started by ${name}` };
}

/**
 * Whether what people said lets a run of a change land with no one to authorize it, as a direct landing does: a run that
 * asked a person needs a Ship that covers the commit, and one that asked nobody needs none (rule 12). The person's newest
 * answer decides: a role's Ship on a later card is no person's, and ends neither their Revise nor what their Ship showed.
 *
 * A run that asked nobody still does not land the commit a person sent back, reviewed again or not. `pull`: it is a merge
 * of the pull request, which no station checked, so there the newest answer decides for the change: a new commit needs a
 * Ship that covers it, or this run's own review.
 */
export async function shipAsked(ctx: any, run: any, head?: string, { pull = false } = {}): Promise<{ refused: string | null; shown: Shown | null }> {
  if (!run.change_id) return { refused: null, shown: null };
  const { waiting, asked, card, uncounted, newest } = await answerOn(ctx, run, { head });
  if (waiting) return { refused: `its card ${cardRef(waiting)} is still waiting on a person`, shown: null };
  if (uncounted && (!asked || card === uncounted)) {
    return { refused: `its card ${cardRef(uncounted)} needs Ship from a person it asked, in person`, shown: null };
  }
  if (!asked) {
    const landing = head || headOfRun(run);
    if (!newest || (await pressedSince(ctx, run, newest))) return { refused: null, shown: null };
    if (!isShipAnswer(newest) && (await showed(ctx, run, newest, landing))) return { refused: `a person ${verdictWords(newest)}, which showed this commit`, shown: null };
    if (!pull) return { refused: null, shown: null };
    const passed = (landing ? reviewPassed(run, landing) : null) ?? (isShipAnswer(newest) ? await shipCovers(ctx, run, newest, false, landing) : null);
    return passed ? { refused: null, shown: passed.shown } : { refused: isShipAnswer(newest) ? uncovered(newest, landing) : `a person ${verdictWords(newest)}`, shown: null };
  }
  if (!isShipAnswer(asked)) return { refused: `a person ${verdictWords(asked)}`, shown: null };
  const covers = await shipCovers(ctx, run, asked, isOwnCard(run, asked), head);
  return covers ? { refused: null, shown: covers.shown } : { refused: uncovered(asked, head), shown: null };
}

/**
 * The Merge station's ask (`/cli/workflow-runs/clear`): the run's own graph cleared it to land with no card. Written
 * only by the run's own runner account, while the run is running, from the station it stands at, and only from a script
 * station: the graph the run executes (the version it pinned, lib/runGraph.ts) names that station `command` (shape
 * parallelogram), the runner reported no session on it, and the run is not waiting on its change's session (a fix
 * station hands work to that session and reports none). It stands on what the server itself recorded in this attempt
 * (unproven): a green CI verdict on the head being merged, posted by a script station of the graph while it ran
 * (recordCiVerdictCore), and a reviewer session station that ran a session and finished, both with edge paths to that
 * station. A flow that only writes its own ci.json and review.json cannot clear. The stamp names the run's attempt, and
 * anything that moves the run back (workflow_runs.resumeRunAt, landAgainCore, a trial rebuild) drops it. An agent that
 * fakes the runner's progress reports could still stamp; whoever holds the owner's token and git can push main anyway.
 * `merged_sha`: the commit GitHub made of the run's pull request, when a person or an earlier attempt merged it already.
 */
export async function clearForMergeCore(ctx: any, userId: Id<"users">, args: { run_id: string; why: string; head_sha?: string; merged_sha?: string; ci_changed?: boolean }, now = Date.now()): Promise<{ run_id: string; node_id: string; attempt: number }> {
  const run = await ctx.db.get(args.run_id as Id<"workflow_runs">);
  if (!run || String(run.user_id) !== String(userId)) throw new Error("Only the run's own runner clears it to land");
  await requireRunnerPresent(ctx, run);
  const why = args.why.trim();
  if (!why) throw new Error("--why says what cleared the run to land");
  const refused = await mayLand(ctx, run, args.merged_sha, { merged: !!args.merged_sha });
  if (refused) throw new Error(`${refused}, ${NOTHING_AUTHORIZES}`);
  if (run.status !== "running" || !run.current_node_id) throw new Error(`The run is ${run.status}: only a running station clears it to land`);
  const station = (run.node_statuses ?? []).find((n: any) => n.node_id === run.current_node_id);
  if (!station || station.status !== "running") throw new Error(`${run.current_node_id} is not running: only the station the run stands at clears it`);
  const graph = await runWorkflowOf(ctx, run);
  const node = (graph?.nodes ?? []).find((n: any) => n.id === run.current_node_id);
  if (station.session_id || run.waiting_on_session || node?.type !== "command") {
    throw new Error(`${run.current_node_id} is not a script station of the run's graph: only a flow's script station clears a run to land`);
  }
  const attempt = runAttempt(run);
  const gap = unproven(graph, run, attempt, args.head_sha);
  if (gap) throw new Error(`${run.current_node_id} cannot clear the run: ${gap}. Only a graph whose CI recorded green on the head it merges and whose reviewer said ship on that head, both leading to it, clears a run to land`);
  // A change to CI's own config can change what green means, so it needs a person's approval that holds for it.
  if ((args.ci_changed || run.ci_verdict?.ci_changed) && !(await ciEditCleared(ctx, run, attempt))) {
    throw new Error("this change edits CI; a person must answer Ship on this run's card");
  }
  await ctx.db.patch(run._id, { merge_cleared: { at: now, node_id: run.current_node_id, why: why.slice(0, 500), by: userId, attempt, ...(args.head_sha ? { head_sha: args.head_sha } : {}) }, updated_at: now });
  return { run_id: String(run._id), node_id: run.current_node_id, attempt };
}

/**
 * A person's approval holds for the run's CI edit (lib/ciApproval.ts). With no list of the CI files this head edits no
 * earlier approval can stand for it, so Verdicts asks, and the person's Ship on this run's own card clears that merge.
 * It counts any Ship in this attempt, as casts from before ci_files need; ct-110535 narrows it to one answered after
 * CI judged this head (`run.ci_verdict.at`) once every runner reports the files.
 */
async function ciEditCleared(ctx: any, run: any, attempt: number): Promise<boolean> {
  if ((await heldCiApproval(ctx, run)).held) return true;
  return !Array.isArray(run.ci_verdict?.ci_files) && (await personShippedRun(ctx, run, attempt));
}

/** A person answered Ship on one of this run's own cards in this attempt. */
async function personShippedRun(ctx: any, run: any, attempt: number): Promise<boolean> {
  return (await cardsAbout(ctx, run, ["answered"])).some((d) => isOwnCard(run, d) && isShipAnswer(d) && personVerdict(run, d) && (d.resolved_at ?? 0) >= attempt);
}

/** Whether a review of `reviewed` covers `head` in this attempt: that head, or one the recorded rebases lead to from it. */
export const coversHead = (run: any, attempt: number, reviewed: string, head: string): boolean =>
  !!rebasePath((run.station_rebases ?? []).filter((r: any) => r.attempt === attempt), reviewed, head);

/** What the run has not proven in this attempt, or null: a green CI verdict the server holds for `head` from a
 *  station that leads to the one the run stands at, and the reviewer's ship, reported by the reviewer node's own
 *  session, on that head, or on the head the station's own recorded rebase turned into it. */
function unproven(graph: any, run: any, attempt: number, head: string | undefined): string | null {
  const reaches = (from: string) => leadsTo(graph, from, run.current_node_id);
  const ci = run.ci_verdict;
  if (!ci || ci.attempt !== attempt) return "no CI verdict was recorded in this attempt";
  if (!ci.green) return `CI recorded red on ${ci.head_sha.slice(0, 10)}`;
  if (!head || ci.head_sha !== head) return `CI's green is on ${ci.head_sha.slice(0, 10)}, not on the head being merged (${head ? head.slice(0, 10) : "none named"})`;
  if (!reaches(ci.node_id)) return `the CI station ${ci.node_id} does not lead to it`;
  const review = run.review_verdict;
  if (!review || review.attempt !== attempt) return "no reviewer verdict was recorded in this attempt";
  if (review.verdict !== "ship") return `the reviewer said ${review.verdict}`;
  if (!reaches(review.node_id)) return `the review station ${review.node_id} does not lead to it`;
  if (!coversHead(run, attempt, review.head_sha, head)) return `the reviewer read ${review.head_sha.slice(0, 10)}, not the head being merged (${head.slice(0, 10)}), and no rebase of the station's own turned one into the other`;
  return null;
}

const SHA = /^[0-9a-f]{40}$/;

/** The canonical ids of the calling session: the conversation its agent session id names (or that id itself, when
 *  it is a conversation's), as its full id and as the short id the runner reports on the stations it spawns. With
 *  them, the runs those conversations name: a station is spawned nested under its run's own session, which carries
 *  the run's id and is the primary of its running runs, and a station the runner found by its session id carries it
 *  itself (workflow_runs.reportProgress). */
async function callerIds(ctx: any, userId: Id<"users">, sessionRef: string): Promise<{ ids: Set<string>; runIds: Set<string> }> {
  const ids = new Set<string>();
  const runIds = new Set<string>();
  if (!sessionRef) return { ids, runIds };
  const byAgent = await ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", sessionRef)).take(5);
  const asId = ctx.db.normalizeId?.("conversations", sessionRef);
  const direct = asId ? await ctx.db.get(asId) : null;
  // A Codex session names itself by its thread, which only its managed session holds while the conversation keeps the id codecast gave it.
  const linked = byAgent.length || direct ? null : await findConversationBySessionReference(ctx, sessionRef, userId);
  for (const c of [...byAgent, ...(direct ? [direct] : []), ...(linked ? [linked] : [])]) {
    if (String(c.user_id) !== String(userId)) continue;
    ids.add(String(c._id));
    ids.add(c.short_id ?? String(c._id).slice(0, 7));
    const parent = c.parent_conversation_id ? await ctx.db.get(c.parent_conversation_id) : null;
    for (const runId of [c.workflow_run_id, parent?.workflow_run_id]) if (runId) runIds.add(String(runId));
    // A session that launched several runs points at its newest alone: each running one is read by its primary.
    if (parent) for (const r of await ctx.db.query("workflow_runs").withIndex("by_primary_status", (q: any) => q.eq("primary_conversation_id", parent._id).eq("status", "running")).collect()) runIds.add(String(r._id));
  }
  return { ids, runIds };
}

/** The reviewer stations (type agent, marked `reviewer`, run in this attempt) a session is, among these runs. */
async function reviewerStationsOf(ctx: any, userId: Id<"users">, ids: ReadonlySet<string>, runs: any[], nodeId?: string): Promise<Array<{ run: any; node_id: string; attempt: number }>> {
  const found: Array<{ run: any; node_id: string; attempt: number }> = [];
  for (const run of runs) {
    if (!run || String(run.user_id) !== String(userId) || run.status !== "running") continue;
    const attempt = runAttempt(run);
    const mine = (run.node_statuses ?? []).filter((s: any) => ids.has(String(s.session_id ?? "")) && (s.started_at ?? 0) >= attempt && (!nodeId || s.node_id === nodeId));
    if (!mine.length) continue;
    const nodes = (await runWorkflowOf(ctx, run))?.nodes ?? [];
    for (const s of mine) if (nodes.some((n: any) => n.id === s.node_id && n.type === "agent" && n.reviewer === true)) found.push({ run, node_id: s.node_id, attempt });
  }
  return found;
}

/**
 * `cast flow review-verdict`: the reviewer's verdict and the head it read, reported by the reviewer's own session,
 * so a clearance binds the review to a head. The session names itself, and only itself: the server finds the
 * running run and the reviewer node (type agent, marked `reviewer`, run in this attempt) whose reported session is
 * exactly that session, so a prompt needs to know neither its run nor its node's id in a composed graph.
 * This keeps a confused agent or a stale verdict from counting; it is no defence against a process that holds the
 * account's token, which could push the default branch directly anyway.
 */
export async function recordReviewVerdictCore(ctx: any, userId: Id<"users">, args: { session_id?: string; verdict: string; head_sha: string | null; round?: string; run_id?: string; node_id?: string; mechanism?: boolean; note?: string }, now = Date.now()): Promise<{ run_id: string; node_id: string; attempt: number; change_id?: string; task_id?: string }> {
  if (args.head_sha !== null && !SHA.test(args.head_sha)) throw new Error(`${args.head_sha} is not a commit sha`);
  if (!["ship", "changes", "rejected"].includes(args.verdict)) throw new Error(`${args.verdict} is not a verdict: ship, changes or rejected`);
  const { ids, runIds } = await callerIds(ctx, userId, String(args.session_id ?? ""));
  if (!ids.size) throw new Error("This session is not one of your sessions codecast knows: a review verdict is recorded from the reviewer station's own session");
  const reviewerOf = (runs: any[]) => reviewerStationsOf(ctx, userId, ids, runs, args.node_id);
  // The run is read by key: the one named, else the ones the caller's conversations name. An account can hold
  // thousands of running runs (parked at a queue for weeks), so scanning them is only the fallback, newest first.
  const get = (id: string) => ctx.db.get(id as Id<"workflow_runs">);
  let found = await reviewerOf(await Promise.all(args.run_id ? [get(args.run_id)] : [...runIds].map(get)));
  if (!args.run_id && !found.length) {
    found = await reviewerOf(await ctx.db.query("workflow_runs").withIndex("by_user_status", (q: any) => q.eq("user_id", userId).eq("status", "running")).order("desc").take(200));
  }
  if (!found.length) throw new Error("This session is no running run's reviewer station in this attempt: only the reviewer station's own session records its review verdict");
  if (found.length > 1) throw new Error(`This session is the reviewer station of ${found.length} running runs; pass --run to name one`);
  const { run, node_id, attempt } = found[0];
  await requireRunnerPresent(ctx, run);
  // A verdict that names no commit is on the one the run last said, or on none: then it answers the flow and covers no landing.
  const head_sha = args.head_sha ?? headOfRun(run) ?? "";
  const note_id = await fileVerdict(ctx, userId, run, { verdict: args.verdict, head_sha, note: args.note, session: String(args.session_id) });
  await ctx.db.patch(run._id, { review_verdict: { node_id, verdict: args.verdict, head_sha, ...(args.round ? { round: args.round.slice(0, 100) } : {}), ...(args.mechanism !== undefined ? { mechanism: args.mechanism } : {}), at: now, attempt, ...(note_id ? { note_id } : {}) }, updated_at: now });
  // The approval status reads the mechanism answer once codecast sees this station finish (changeApprovals.mechanismOf).
  await scheduleRunApprovalPost(ctx, run);
  // What the findings in its note are filed on.
  return { run_id: String(run._id), node_id, attempt, ...(run.change_id ? { change_id: String(run.change_id) } : {}), ...((await taskStillOf(ctx, run)) ? { task_id: String(run.task_id) } : {}) };
}

/**
 * A station of the run rebased its pull request's head onto the default branch and pushed it (Merge before a retest,
 * the PR station waiting for main): the review of `from` covers `to`. Only the run's own runner, from the script
 * station running now. The server cannot tell a rebase from any other commit, so the Merge station checks each link
 * itself before it trusts one (workflow/rebaseRecord.ts verifyRebaseChain); this record says only who claimed it.
 */
export async function recordStationRebaseCore(ctx: any, userId: Id<"users">, args: { run_id: string; from: string; to: string }, now = Date.now()): Promise<{ attempt: number }> {
  if (!SHA.test(args.from) || !SHA.test(args.to) || args.from === args.to) throw new Error("a rebase names two different commit shas");
  const run = await runningScriptStation(ctx, userId, args.run_id, "its rebase");
  const attempt = runAttempt(run);
  const station_rebases = [...(run.station_rebases ?? []), { from: args.from, to: args.to, at: now, attempt }].slice(-10);
  // A rebase of the landing commit (the squash, a carry onto a newer main) moves the landing to the commit about to be pushed.
  const landing = run.landing?.sha === args.from ? { ...run.landing, sha: args.to, at: now } : undefined;
  await ctx.db.patch(run._id, { station_rebases, ...(landing ? { landing } : {}), updated_at: now });
  // The push's own status may have been worked out before this link was stored, and the review covers `to` only through it.
  await scheduleRunApprovalPost(ctx, { ...run, station_rebases, ...(landing ? { landing } : {}) });
  return { attempt };
}

async function requireRunnerPresent(ctx: any, run: Doc<"workflow_runs">): Promise<void> {
  if (await runnerLeft(ctx, run)) throw new Error(RUNNER_LEFT);
}

/** Only the run's own runner, from the script station running now: what a station's own report must come from. */
async function runningScriptStation(ctx: any, userId: Id<"users">, runId: string, what: string): Promise<any> {
  const run = await ctx.db.get(runId as Id<"workflow_runs">);
  if (!run || String(run.user_id) !== String(userId)) throw new Error(`Only the run's own runner records ${what}`);
  await requireRunnerPresent(ctx, run);
  const station = (run.node_statuses ?? []).find((s: any) => s.node_id === run.current_node_id);
  const node = ((await runWorkflowOf(ctx, run))?.nodes ?? []).find((n: any) => n.id === run.current_node_id);
  if (run.status !== "running" || station?.status !== "running" || station.session_id || node?.type !== "command") {
    throw new Error(`${run.current_node_id} is not a running script station: only a station's own script records ${what}`);
  }
  return run;
}

/** Codecast posts its approval status on what a run reports, so a run reports only on a repository its account works on. */
async function requireWorksOn(ctx: any, userId: Id<"users">, repository: string): Promise<void> {
  if ((await gateOf(ctx, repository)) && !(await worksOnRepository(ctx, userId, repository))) throw new Error(`Your account is not in the team that works on ${repository}`);
}

/** A run whose reports never said its repository is in the one it landed or opened its pull request in. Its branch means something only now, so it is asked about as if first said (changes.md CH7). */
async function sayRepository(ctx: any, run: any, repository: string, now: number): Promise<void> {
  // While nothing is recorded a run is left as it was before changes (rule 1).
  if (run.repository || !(run.change_id || (await mints(ctx, repository)))) return;
  const placed = { ...run, repository: normalizeRepository(repository) };
  const refused = run.branch ? await reportRefusal(ctx, { ...placed, branch: undefined }, run.branch, now) : null;
  if (refused) throw changeRefusal("CONFLICT", refused);
  await ctx.db.patch(run._id, { repository: placed.repository });
}

/**
 * `cast flow record-landing`: a station of the run pushed the change as one landing commit (to a branch, for CI), and
 * main is fast-forwarded to exactly that commit, with no pull request. The first sha it reports is what a Ship press is
 * tied to (changeApprovals.ts); each re-push (the commit carried onto a newer main, recorded as a rebase first) moves
 * only `sha`. Every report works the approval status out again for the sha.
 */
export async function recordRunLandingCore(ctx: any, userId: Id<"users">, args: { run_id: string; repository: string; sha: string }, now = Date.now()): Promise<{ first_sha: string }> {
  const run = await runningScriptStation(ctx, userId, args.run_id, "its landing commit");
  if (!SHA.test(args.sha)) throw new Error(`${args.sha} is not a commit sha`);
  const repository = parseOwnerRepo(args.repository);
  if (!repository) throw new Error("A landing's repository is owner/name");
  await requireWorksOn(ctx, userId, repository);
  const same = run.landing?.repository === repository;
  const landing = { ...(same ? run.landing : {}), repository, first_sha: same ? run.landing.first_sha : args.sha, sha: args.sha, at: now };
  await ctx.db.patch(run._id, { landing, updated_at: now });
  await sayRepository(ctx, run, repository, now);
  await scheduleRunApprovalPost(ctx, { ...run, landing });
  return { first_sha: landing.first_sha };
}

export const recordRunLanding = mutation({
  args: { api_token: v.string(), run_id: v.string(), repository: v.string(), sha: v.string() },
  handler: async (ctx, { api_token, ...args }) => recordRunLandingCore(ctx, await requireToken(ctx, api_token), args),
});

/**
 * The PR station opened (or found) the run's pull request and pushed a head: the run's own runner, from the script
 * station running now, as a rebase is recorded. The first head it reports is the one a Ship press is tied to
 * (changeApprovals.ts); a later round moves only `head_sha`. Every report re-posts the approval status.
 */
export async function recordRunPrCore(ctx: any, userId: Id<"users">, args: { run_id: string; repository: string; number: number; head_sha: string }, now = Date.now()): Promise<{ first_head_sha: string }> {
  const run = await runningScriptStation(ctx, userId, args.run_id, "the run's pull request");
  if (!SHA.test(args.head_sha)) throw new Error(`${args.head_sha} is not a commit sha`);
  const repository = parseOwnerRepo(args.repository);
  if (!repository || !Number.isInteger(args.number) || args.number < 1) throw new Error("A pull request is owner/name and a number");
  await requireWorksOn(ctx, userId, repository);
  const same = run.pr && run.pr.repository === repository && run.pr.number === args.number;
  const first_head_sha = same ? run.pr.first_head_sha : args.head_sha;
  await ctx.db.patch(run._id, { pr: { repository, number: args.number, first_head_sha, head_sha: args.head_sha, at: now }, updated_at: now });
  await sayRepository(ctx, run, repository, now);
  await pullOfRun(ctx, run, { repository, number: args.number }, now);
  await scheduleApprovalPost(ctx, repository, args.number);
  return { first_head_sha };
}

export const recordRunPr = mutation({
  args: { api_token: v.string(), run_id: v.string(), repository: v.string(), number: v.number(), head_sha: v.string() },
  handler: async (ctx, { api_token, ...args }) => recordRunPrCore(ctx, await requireToken(ctx, api_token), args),
});

type ReviewRead = { verdict: string; head_sha: string; node_id: string };
export type MergeProof = {
  review: ReviewRead | null;
  rebases: RebaseLink[];
  ci_held: CiApproval;
  ci_shipped: boolean;
  /** A verdict must cover the commit that lands: the run's graph has a reviewer station that leads to the one it stands
   *  at, and is no flow that reviews once and has done so (reviewsOnce). */
  review_required: boolean;
  /** `change_enforce`: a head no verdict covers is refused, or only said. */
  enforce: boolean;
  /** The same two for a direct landing, from any attempt: a verdict names a commit, and the commit is the same. */
  direct: { review: ReviewRead | null; rebases: RebaseLink[] };
  /** Why a direct landing has no ship verdict to stand on, in words to refuse with, or to say while `enforce` is off.
   *  Null when it has one, or needs none: whether that verdict covers the head is then the landing's to check in git. */
  unreviewed: string | null;
  /** Why the run may not land at all (mayLand), in words to refuse with, whatever `enforce` says. */
  closed: string | null;
  /** What the person this run asked said about the commit landing: why it may not land, and what git must confirm. */
  ship: { refused: string | null; shown: Shown | null };
};

/** What the server holds that a merge stands on: the reviewer's verdict and the head it read, and the recorded rebase
 *  links, of this attempt for a pull request and of any for a direct landing (changes.md CH10). The landing station
 *  verifies the chain from that head itself, and trusts no file for it. */
export async function mergeProofCore(ctx: any, userId: Id<"users">, runId: string, head?: string): Promise<MergeProof> {
  const run = await ctx.db.get(runId as Id<"workflow_runs">);
  if (!run || String(run.user_id) !== String(userId)) throw new Error("Only the run's own runner reads what its merge stands on");
  const attempt = runAttempt(run);
  const last = run.review_verdict;
  const review: ReviewRead | null = last ? { verdict: last.verdict, head_sha: last.head_sha, node_id: last.node_id } : null;
  const links = (rows: any[]): RebaseLink[] => rows.map((x) => ({ from: x.from, to: x.to }));
  const recorded: any[] = run.station_rebases ?? [];
  const graph = await runWorkflowOf(ctx, run);
  const review_required = reviewersBefore(graph, run.current_node_id).length > 0 && !(review && REVIEWED.has(review.verdict) && reviewsOnce(graph, run.current_node_id));
  return {
    review: last?.attempt === attempt ? review : null,
    rebases: links(recorded.filter((x) => x.attempt === attempt)),
    review_required,
    enforce: await changeEnforced(ctx),
    closed: await mayLand(ctx, run),
    ship: await shipAsked(ctx, run, head),
    direct: { review, rebases: links(recorded) },
    unreviewed: !review_required || review?.verdict === "ship" ? null
      : review ? `the reviewer said ${review.verdict} on ${review.head_sha.slice(0, 10)}` : "no review verdict is recorded on this run",
    // Whether a person's approval holds for the change's CI edit (lib/ciApproval.ts): Verdicts merges on it without a card.
    ci_held: await heldCiApproval(ctx, run),
    // Read by casts from before ci_held, which pair it with their own approval file; ct-110535 removes it.
    ci_shipped: await personShippedRun(ctx, run, attempt),
  };
}

export const mergeProof = query({
  args: { api_token: v.string(), run_id: v.string(), head_sha: v.optional(v.string()) },
  handler: async (ctx, { api_token, run_id, head_sha }) => mergeProofCore(ctx, await requireToken(ctx, api_token), run_id, head_sha),
});

/** Whether a person's machine holds the lease a run waits in line for, so it may land that run in its batch (cli landBatch.ts). */
async function carriesRun(ctx: any, userId: Id<"users">, run: Doc<"workflow_runs">, now: number): Promise<boolean> {
  const repository = repositoryOfRun(run);
  const leases: Doc<"repo_leases">[] = repository ? await ctx.db.query("repo_leases").withIndex("by_repository", (q: any) => q.eq("repository", repository)).collect() : [];
  return leases.some((l) => l.holder_run_id && String(l.holder_user_id) === String(userId) && l.expires_at > now && (l.waiters ?? []).some((w) => w.run_id === String(run._id)));
}

/**
 * The last question, straight before a push (changes.md CH10, rules 8 and 9): may this commit of the run still land? A
 * yes marks the run as landing, which holds off a Drop until the caller takes back the `mark` it was given (`going`
 * false, after a push that did not go through), the station ends, or ten minutes pass. A mark asked for by anyone but the
 * run's own station (`landing_carried`) outlives that station and only lapses. A second yes while a mark stands moves it
 * and is given none: neither caller can then end the other's landing. Whoever may merge the run
 * asks it (`cast line merge`, from a ship session on whoever's account), and a batch's holder asks it for every run it
 * carries. `shown`: the rebases a yes rests on, for the caller to confirm in git before it pushes. A holder who may not
 * merge the run is told none: the run it carries confirmed them in its own checkout before it joined the line.
 */
export async function askLandingCore(ctx: any, userId: Id<"users">, args: { run_id: string; head_sha: string; going: boolean; mark?: number }, now = Date.now()): Promise<{ refused: string | null; shown: Shown | null; mark?: number }> {
  const run: Doc<"workflow_runs"> | null = await ctx.db.get(args.run_id as Id<"workflow_runs">);
  const merges = !!run && (String(run.user_id) === String(userId) || (await mayMergeRun(ctx, userId, run, await roleOfRun(ctx, run))));
  if (!run || !(merges || (await carriesRun(ctx, userId, run, now)))) throw new Error("Only whoever may merge the run, or the landing that carries it, asks whether it may land");
  let said: { refused: string | null; shown: Shown | null } = { refused: null, shown: null };
  if (args.going) {
    if (run.user_id === userId) await requireRunnerPresent(ctx, run);
    const refused = (await mayLand(ctx, run, args.head_sha)) ?? (run.change_id && !LIVE_RUN_STATUSES.has(run.status) ? `the run is ${run.status}` : null);
    said = refused ? { refused, shown: null } : await shipAsked(ctx, run, args.head_sha);
  }
  const { refused } = said;
  const standing = run.landing_asked_at;
  // Given to a caller with no mark standing, or one that renews its own by naming it.
  let given: { mark?: number } = {};
  if (args.going && !refused && run.change_id) {
    const at = Math.max(now, (standing ?? 0) + 1);
    // Asked for by someone other than its runner, or by the landing that carries it in line, the yes outlives its own
    // station's end. So does one that stood when its own station asked again.
    const carried = String(run.user_id) !== String(userId) || (await carriesRun(ctx, userId, run, now)) || (standing !== undefined && !!run.landing_carried && standing + LANDING_MARK_MS > now);
    await ctx.db.patch(run._id, { landing_asked_at: at, landing_carried: carried || undefined });
    if (standing === undefined || standing === args.mark) given = { mark: at };
  } else if (!args.going && standing !== undefined && standing === args.mark) await ctx.db.patch(run._id, { landing_asked_at: undefined });
  // Whose change another person's run ships is not the holder's to read.
  return { ...(merges ? said : { refused: refused ? "its change may not land now" : null, shown: null }), ...given };
}

export const askLanding = mutation({
  args: { api_token: v.string(), run_id: v.string(), head_sha: v.string(), going: v.boolean(), mark: v.optional(v.number()) },
  handler: async (ctx, { api_token, ...args }) => askLandingCore(ctx, await requireToken(ctx, api_token), args),
});

export const recordReviewVerdict = mutation({
  args: { api_token: v.string(), session_id: v.optional(v.string()), verdict: v.string(), head_sha: v.string(), round: v.optional(v.string()), run_id: v.optional(v.string()), node_id: v.optional(v.string()), mechanism: v.optional(v.boolean()), note: v.optional(v.string()) },
  handler: async (ctx, { api_token, ...args }) => recordReviewVerdictCore(ctx, await requireToken(ctx, api_token), args),
});

/** `cast task verdict` from the reviewer station of a run that has a change: the run holds its verdict, whichever command filed it (changes.md CH11). From anyone else it is the task's alone. */
export const taskVerdict = internalMutation({
  args: { run_id: v.id("workflow_runs"), user_id: v.id("users"), session_id: v.string(), verdict: v.string(), note: v.optional(v.string()) },
  handler: async (ctx, args): Promise<void> => {
    const run = await ctx.db.get(args.run_id);
    if (!run?.change_id || !(await reviewerStationsOf(ctx, args.user_id, (await callerIds(ctx, args.user_id, args.session_id)).ids, [run])).length) return;
    const verdict = args.verdict === "approve" ? "ship" : args.verdict === "reject" ? "rejected" : "changes";
    await recordReviewVerdictCore(ctx, args.user_id, { run_id: String(run._id), session_id: args.session_id, verdict, head_sha: null, note: args.note });
  },
});

export const recordStationRebase = mutation({
  args: { api_token: v.string(), run_id: v.string(), from: v.string(), to: v.string() },
  handler: async (ctx, { api_token, ...args }) => recordStationRebaseCore(ctx, await requireToken(ctx, api_token), args),
});

/**
 * `cast flow ci --run --node`: the CI station's verdict, reported by the station itself while it runs, so a clearance
 * stands on what the server holds rather than on a ci.json any script can write. Only the run's own runner account,
 * for a script station of the run's graph that is running now, in this attempt, with no session on it.
 */
export async function recordCiVerdictCore(ctx: any, userId: Id<"users">, args: { run_id: string; node_id: string; green: boolean; head_sha: string; ci_changed?: boolean; ci_files?: string[] }, now = Date.now()): Promise<{ attempt: number }> {
  const run = await ctx.db.get(args.run_id as Id<"workflow_runs">);
  if (!run || String(run.user_id) !== String(userId)) throw new Error("Only the run's own runner records its CI verdict");
  await requireRunnerPresent(ctx, run);
  if (run.status !== "running") throw new Error(`The run is ${run.status}: only a running CI station records a verdict`);
  if (!/^[0-9a-f]{40}$/.test(args.head_sha)) throw new Error(`${args.head_sha} is not a commit sha`);
  const attempt = runAttempt(run);
  const node = ((await runWorkflowOf(ctx, run))?.nodes ?? []).find((n: any) => n.id === args.node_id);
  const station = (run.node_statuses ?? []).find((s: any) => s.node_id === args.node_id);
  if (node?.type !== "command" || station?.status !== "running" || station.session_id || (station.started_at ?? 0) < attempt) {
    throw new Error(`${args.node_id} is not a running script station of the run's graph: only the CI station records a verdict, while it runs`);
  }
  // The CI files are kept only beside ci_changed: a list with no CI edit approves nothing.
  const ciFiles = args.ci_changed && args.ci_files ? { ci_files: [...new Set(args.ci_files)].sort() } : {};
  await ctx.db.patch(run._id, { ci_verdict: { node_id: args.node_id, green: args.green, head_sha: args.head_sha, ...(args.ci_changed ? { ci_changed: true } : {}), ...ciFiles, at: now, attempt }, updated_at: now });
  return { attempt };
}

export const recordCiVerdict = mutation({
  args: { api_token: v.string(), run_id: v.string(), node_id: v.string(), green: v.boolean(), head_sha: v.string(), ci_changed: v.optional(v.boolean()), ci_files: v.optional(v.array(v.string())) },
  handler: async (ctx, { api_token, ...args }) => recordCiVerdictCore(ctx, await requireToken(ctx, api_token), args),
});

export const clearForMerge = mutation({
  args: { api_token: v.string(), run_id: v.string(), why: v.string(), head_sha: v.optional(v.string()), merged_sha: v.optional(v.string()), ci_changed: v.optional(v.boolean()) },
  handler: async (ctx, { api_token, ...args }) => clearForMergeCore(ctx, await requireToken(ctx, api_token), args),
});

const PERSON_ALLOWANCE = { on: true, used: 0, limit: null, grant: null, allowed: true, reason: null, mode: "count" as const, bar: null, measured: null };

/** Before the merge: may this run's line merge now? Never writes. A run no
 *  role is behind says who authorizes it (`authorized`); the trial check
 *  comes after, so a trial project's run never merges whoever said Ship.
 *  `merged`: the commit GitHub made of its pull request already, so this asks as `record` will. */
export async function checkMergeCore(ctx: any, userId: Id<"users">, runId: string, head?: string, merged?: string): Promise<any> {
  const { run, role, authorizedBy } = await runAndRole(ctx, userId, runId, { head, merged });
  // A role's standing authority goes through the same door. After the push `record` still counts it: main holds it.
  const refused = await mayLand(ctx, run, merged, { merged: !!merged });
  if (refused) throw new Error(`${refused}, ${NOTHING_AUTHORIZES}`);
  const task: any = run.task_id ? await ctx.db.get(run.task_id) : null;
  // A trial project's run never merges, whatever graph it runs (lineTrial.ts).
  const trial = (await trialProjectOf(ctx, task)) ? { allowed: false, reason: "a trial project's run stops at the card: nothing merges" } : {};
  return {
    role: role ? { short_id: role.short_id, handle: role.handle, name: role.name } : null,
    // Its title only to a runner who may read it; the merge goes by the id and the pull request.
    task: task ? { short_id: task.short_id, title: (await canAccessTask(ctx, userId, task)) ? task.title : null, pr_url: prUrlFromEvidence(task.verification_evidence) } : null,
    ...(authorizedBy ? { authorized: authorizedBy } : {}),
    ...(role ? await roleMergeAllowance(ctx, role, Date.now()) : PERSON_ALLOWANCE),
    ...trial,
  };
}

export const check = query({
  args: { api_token: v.string(), run_id: v.string(), head_sha: v.optional(v.string()), merged_sha: v.optional(v.string()) },
  handler: async (ctx, args) => checkMergeCore(ctx, await requireToken(ctx, args.api_token), args.run_id, args.head_sha, args.merged_sha),
});

/** A run's recorded merge is its change's landing, when it went into the default branch (changes.md CH9). */
async function landRunsChange(ctx: any, run: any, merge: { sha: string; into: string }, now: number): Promise<void> {
  const change: Doc<"code_changes"> | null = run.change_id ? await ctx.db.get(run.change_id) : null;
  const repository = run.repository ?? change?.repository;
  if (!change || !repository || branchKey(merge.into, await defaultBranchesOf(ctx, { repository, workspace: change.workspace }))) return;
  await recordChangeLanded(ctx, { repository, sha: merge.sha, at: now, run_id: run._id, into: merge.into });
}

const mergedLine = (m: { branch: string; into: string; sha: string; pr_url?: string }) => `merged ${m.branch} into ${m.into} at ${m.sha.slice(0, 10)}${m.pr_url ? ` (${m.pr_url})` : ""}`;

/** After the push: the merge counted against the limit, recorded on the
 *  run, its change and its task, and reported in the role's own thread. Refused when the
 *  allowance is gone by now (the runner then says so and leaves the merge to
 *  a person; the push has already landed, so this is the count, not a gate). */
export async function recordMergeCore(ctx: any, userId: Id<"users">, args: { run_id: string; sha: string; branch: string; into: string; pr_url?: string; observed?: boolean }, now = Date.now()): Promise<any> {
  if (args.observed) {
    // A landing found on the default branch (`cast flow landed`), not a merge the line made: it authorizes nothing,
    // so it needs no role and no Ship, only the run's own runner (its owner). It fills an empty run.merge as where the
    // change landed and never replaces a merge already recorded; it counts against no allowance, says nothing on the
    // task and tells no role.
    const run = await ctx.db.get(args.run_id as Id<"workflow_runs">);
    if (!run) throw new Error(`No run ${args.run_id}`);
    if (run.user_id !== userId) throw new Error("Forbidden");
    await requireRunnerPresent(ctx, run);
    if (run.merge) return { observed: true, kept: run.merge.sha };
    await ctx.db.patch(run._id, { merge: { sha: args.sha, branch: args.branch, into: args.into, at: now, ...(args.pr_url ? { pr_url: args.pr_url } : {}) } });
    await landRunsChange(ctx, run, args, now);
    return { observed: true };
  }
  const { run, role, authorizedBy } = await runAndRole(ctx, userId, args.run_id, { merged: args.sha });
  if (run.user_id === userId) await requireRunnerPresent(ctx, run);
  if (!role) {
    // Authorized by a person: record the merge, who authorized it and why on the run and the task, no role to count it against.
    const by = authorizedBy!;
    await ctx.db.patch(run._id, { merge: { sha: args.sha, branch: args.branch, into: args.into, at: now, ...(args.pr_url ? { pr_url: args.pr_url } : {}), authorized: { user_id: by.user_id as Id<"users">, why: by.why } } });
    await landRunsChange(ctx, run, args, now);
    await noteOnRun(ctx, run, { kind: "review", author: "line", text: `${mergedLine(args)}: authorized by ${by.why}` });
    return { used: 0, limit: null, over: false, reported: false, authorized: by };
  }
  const allowance = await roleMergeAllowance(ctx, role, now);
  const counters = countersFor(role, now);
  const used = (counters.merges ?? 0) + 1;
  await ctx.db.patch(role._id, { counters: { ...counters, merges: used }, updated_at: now });
  await ctx.db.patch(run._id, { merge: { sha: args.sha, branch: args.branch, into: args.into, at: now, ...(args.pr_url ? { pr_url: args.pr_url } : {}) } });
  await landRunsChange(ctx, run, args, now);
  const task: any = run.task_id ? await ctx.db.get(run.task_id) : null;
  const limit = allowance.limit ?? used;
  // The merge is reported by its change where the run has one: its task may have another change's.
  const change: Doc<"code_changes"> | null = run.change_id ? await ctx.db.get(run.change_id) : null;
  const about = change ?? task;
  await noteOnRun(ctx, run, { kind: "review", author: `@${role.handle}`, text: `${mergedLine(args)}: merge ${used} of ${limit} today${change ? ` for @${role.handle}` : ""}` });
  const told = await tellRole(ctx, role._id, {
    content: mergeReportLine({ short_id: about?.short_id ?? null, title: about?.title ?? "", branch: args.branch, sha: args.sha, into: args.into, used, limit }),
    client_id: `line-merge:${run._id}`,
  });
  return { used, limit, over: allowance.limit !== null && used > allowance.limit, reported: !!told };
}

export const record = mutation({
  args: { api_token: v.string(), run_id: v.string(), sha: v.string(), branch: v.string(), into: v.string(), pr_url: v.optional(v.string()), observed: v.optional(v.boolean()) },
  handler: async (ctx, { api_token, ...args }) => recordMergeCore(ctx, await requireToken(ctx, api_token), args),
});

export const setLineMerge = mutation({
  args: { api_token: v.optional(v.string()), role_id: v.string(), on: v.boolean(), per_day: v.optional(v.number()), rate: v.optional(v.union(v.null(), v.object({ bar: v.number(), min: v.number() }))), from_session: v.optional(v.string()) },
  handler: async (ctx, { api_token, ...args }) => {
    const userId = await getAuthenticatedUserId(ctx, api_token);
    if (!userId) throw new Error("Authentication failed: invalid token or session");
    return performSetLineMerge(ctx, userId, { ...args, api_token });
  },
});
