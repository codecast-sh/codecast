import { mutation, query, internalMutation } from "./functions";
import { refuseNewWorkOn } from "./lib/recordsMachine";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { deviceTokenCaller, verifyApiToken } from "./apiTokens";
import { isTeamAdmin, PRIVATE_LOCK, resolveCreationPrivacy } from "./privacy";
import { findConversationByAnyRef, findConversationByAnyRefWhere } from "./conversationSessionLookup";
import { checkoutDevice, queueRunOnDaemon, resumeRunMachine, runMachine, runWorkflowCommandsSince } from "./lib/runMachine";
export { checkoutDevice, queueRunOnDaemon };
import { killConversation } from "./conversations";
import { answerRefusal, askCore, finalizeAnswer, joinStack, normalizeVerdict, personMayResolve, refreshHolder, userMayRead, withdrawCore, type AnsweredBy } from "./sessionDecisions";
import { tellAskerRefused } from "./decisionReaders";
import { outlivesStation } from "./lib/closeAside";
import { adoptedCategory } from "./lib/decisionCategory";
import { LIVE_RUN_STATUSES } from "./lib/parkedWake";
import { createStackCore } from "./decisionStacks";
import { projectLeadRole } from "./lib/orgAccess";
import { CARD_GATE_NODE_ID, costParts, lineRunOutcome, type ChangeCard } from "@codecast/shared/contracts/changeCard";
import { strandedPending, tookPastStart } from "@codecast/shared/contracts/runStart";
import { sourceTakesSessionChange } from "@codecast/shared/contracts/flowPool";
import { owedBy } from "@codecast/shared/changeLifecycle";
import { landingSince, type ShippingRun, type ShippingRuns, type ShippingShipper } from "@codecast/shared/contracts/deployTargets";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { canAccessConversation, canAccessTask, canAccessPlan, canReadRun, computeWorkspaceKey, linkReaderFor, type LinkReader, parseWorkspaceKey, requireAccessiblePlan, requireAccessibleTask, resolveWorkspaceKey, RUNNER_LEFT, runnerLeft, workspaceGrantsAccess } from "./lib/access";
import { patchTask } from "./lib/taskWrite";
import { repairedClosedAt, repairedLineStatus, statusHistory } from "./lib/lineCauseRepair";
import { moveTaskStatus } from "./tasks";
import { noticeCardWaiting } from "./lineNotices";
import { createDataContext } from "./data";
import { askTrialGate, trialProjectOf } from "./lineTrial";
import { gateAnswerOf, gateChoiceIndex, gateKeptOn, gateMirror, gateResponseOf, standingCard, stripGateKey } from "./lib/gateChoices";
import { shippedByOutsider } from "./lib/decisionAccess";
import { namesGateKey } from "@codecast/shared/contracts/gateReply";
import { adoptedReask, gateReaskNote } from "./lib/gateReask";
import { stationStay } from "./lib/stationStay";
import { newLineMemo, runSuperseded, type LineMemo } from "./lib/superseded";
import { openRunPrice } from "./lib/trialRunPrices";
import { isLineRunSlug, lineRouteFor } from "./workflows";
import { recordRoutineRunGraph, recordScriptRunGraph } from "./flowLibrary";
import { lentStartRefusal, libraryOfRun, runFlowVersions, teamLibraryFlowFor } from "./flowVersions";
import { GATE_COMPOSES_CARDS, ingestSnapshotArgs } from "./lib/workflowGraphValidators";
import { requeueForSweep } from "./orgLine";
import { admitRoleRun } from "./lib/lineLoad";
import { notStarted } from "./lineRefusal";
import { checkoutOriginOf, flowNeeds } from "./lib/linePlacement";
import { PUSH_NEED } from "./lib/pushAccess";
import { flowRepository } from "./lib/flowRoute";
import { askedCheckout, flowToStart, placeNamedRun, roundFirstOf, assertStartsHere, unfitFor } from "./runPlacement";
import { ANY_MACHINE, type AnyPlace, ROOM_WAIT_MS, anywhereRow, bindStart, leaveUntaken, movedOff, moveStart, placeWaiting } from "./lib/anyMachine";
import { growPool } from "./lib/poolGrowth";
import { withRunnerNames } from "./lib/runnerNames";
import { placeName } from "./lib/runDevicePlace";
import { navPromptField } from "./userMessagesFilter";
import { retainSessionCreator } from "./sessionLaunch";
import { isSessionOwner } from "./sessionOwners";
import { withAgentSessions } from "./lib/runAgentSessions";
import { boundSessionsOf, changeSessionOf, handoffSessionsOf } from "./lib/taskOwner";
import { closeRunningStations, endRunFields } from "./lib/runEnd";
import { closeRequestsOfEndedRun } from "./lib/ciClosing";
import { landAgainRefusal } from "./lib/landAgain";
import { closeDeployOfStoppedRun } from "./lib/deployRows";
import { scheduleFailedTell, tellOwed, tellSpawnerRunStopped } from "./runStopTell";
import { graphOfVersion, pinnedVersionOf, repinToReported, rowAtVersion, runWorkflowOf, versionToPin } from "./lib/runGraph";
import { claimPress, scheduleRunApprovalPost } from "./lib/changeApprovalRows";
import { markKept } from "./lib/changeGate";
import { headOfRun } from "./lib/shipCover";
import { goesOnRefusal, liveRunRefusal } from "./lib/changeLock";
import { runWorkKey, sameRunWork } from "./lib/changeKey";
import { changeOpen, requireChange } from "./lib/codeChangeRead";
import { GATE_PRESENT_AGAIN, runLive } from "./lib/runLive";
import { taskStillOf } from "./lib/changeTasks";
import { landedSince } from "./lib/unlandedChange";
import { changeWordsOf, graphForRunner, knowsChanges, moveRunBranch, reportRefusal, runStarted, startOfRun, type RunChangeArgs } from "./lib/runChange";
import { runEndStatus, settleRunTask, settleRunWork } from "./lib/runTaskEnd";
import { changeSourceValidator, resolveChangeArgs } from "./codeChangesSchema";
import { isPriorityCard } from "./lib/priorityCardAccess";
import { workspaceOfArgs } from "./lib/workspaceArg";
import { checkVerdictOf, shipTrackOf } from "./lib/shipTrack";
import { waitFactsOf } from "./lib/shipPulse";
import { followUpFailure, prUnseen, type WithScheduler } from "./flowStops";
import { runRepository } from "./runRepository";
import { noMemoryFor, startedInRun } from "./lib/sessionStarts";
import { memoryCaller, startedByCaller } from "./lib/noMemoryDecide";
import type { CancelThen } from "./lib/owedRules";

export { withAgentSessions };

type Ctx = { db: any };

// ── the-line.md L8: runs belong to the workspace ─────────────────────────────
//
// `workspace` is ACCESS (one equality per read), `team_id` is ROUTING. A run
// bound to a task or plan lives where that work item lives, so a teammate
// who can read the task can read its run. An unbound run follows the privacy
// its primary session was created with (the directory rule), which is what
// computeWorkspaceKey reads for a linked conversation.
export async function runScope(
  ctx: Ctx,
  userId: Id<"users">,
  opts: { task?: any; plan?: any; conversation?: { team_id?: Id<"teams">; is_private?: boolean; auto_shared?: boolean; team_visibility?: string } | null },
): Promise<{ workspace: string; team_id: Id<"teams"> | undefined }> {
  const item = opts.task ?? opts.plan;
  if (item) return { workspace: await resolveWorkspaceKey(ctx, item), team_id: item.team_id };
  const conv = opts.conversation ?? null;
  return {
    workspace: computeWorkspaceKey({ user_id: userId, team_id: conv?.team_id }, conv),
    team_id: conv?.team_id,
  };
}

// Owner always; otherwise the run's ACCESS key must grant the viewer. The
// stored key when present, the write-time compute for rows minted before
// the backfill (they resolve personal to their owner).
export { canReadRun };

// ── LE16: status follows the line ────────────────────────────────────────────

export { runEndStatus, settleRunTask };

// ── the-line.md L4: a gate is a decision ─────────────────────────────────────

export type GateChoice = { key: string; label: string; description?: string; target: string };

// The graph's `stack="Launch checklist"` attribute (the-line.md L4): one
// stack per run, created on the first gate and appended to by every later
// gate. The run's previous gate decision still sits on gate_decision_id when
// the next gate pauses, and its stack_id names the run's stack. A `ds-N`
// reference is passed through as an existing stack.
async function gateStackRef(ctx: Ctx, userId: Id<"users">, run: any, stack: string | undefined): Promise<string | undefined> {
  if (!stack) return undefined;
  if (/^ds-\d+$/.test(stack)) return stack;
  const previous = run.gate_decision_id ? await ctx.db.get(run.gate_decision_id) : null;
  if (previous?.stack_id) {
    const existing = await ctx.db.get(previous.stack_id);
    if (existing) {
      // The gates come one at a time, so answering the last one closed the
      // stack; the next gate reopens it, the way a reopened answer does.
      if (existing.status === "done") await ctx.db.patch(existing._id, { status: "open", updated_at: Date.now() });
      return existing.short_id;
    }
  }
  const created = await createStackCore(ctx, userId, { title: stack, team_id: run.team_id ?? undefined, client_key: `run:${run._id}` });
  return created.error ? undefined : created.short_id;
}

/** A task's comments, for the handoffs changeSessionOf reads. */
async function taskCommentsOf(ctx: Ctx, taskId: Id<"tasks">) {
  return ctx.db.query("task_comments").withIndex("by_task_id", (q: any) => q.eq("task_id", taskId)).collect();
}

/** The session of the station a gate names (`asker=`), by any ref the runner sends (its hand's short id, or a full
 *  session id). A short id is only a 7-char prefix and collides across accounts, so the run's own sessions win: one
 *  stamped with the run, or a hand nested under the run's session (isRunHand: hands carry no stamp); then a session of
 *  the run's owner; then any match. Taking the newest match outright sent ct-104807's gate to another account's
 *  session that shared its Build hand's short id, so the card the hand posted (sd-6274) never stood. */
export async function stationSession(
  ctx: Ctx,
  ref: string | undefined,
  run: { _id: Id<"workflow_runs">; user_id?: unknown; primary_conversation_id?: unknown },
): Promise<Doc<"conversations"> | null> {
  if (!ref) return null;
  const ofRun = (c: any) => String(c.workflow_run_id ?? "") === String(run._id) || (!!run.primary_conversation_id && isRunHand(c, run));
  const rank = (c: any) => (ofRun(c) ? 0 : String(c.user_id ?? "") === String(run.user_id ?? "") ? 1 : 2);
  return (await findConversationByAnyRefWhere(ctx as any, ref, () => true, rank)) as Doc<"conversations"> | null;
}

export async function openDecisionOf(ctx: Ctx, conversationId: Id<"conversations">) {
  const rows = (await Promise.all((["pending", "checking"] as const).map((status) => ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conversationId).eq("status", status)).collect()))).flat();
  // A priority card sitting in the session is not its question (lib/priorityCardAccess).
  return rows.filter((d: any) => !d.workflow_run_id && !isPriorityCard(d)).sort((a: any, b: any) => b.created_at - a.created_at)[0] ?? null;
}

// Pause the run at a gate and ask the person through the one rail every
// human question uses (the-line.md L4). The asker is the session that
// started the run (so the ladder and grants apply), else the run's primary
// conversation. gate_prompt / gate_choices stay on the run as a mirror for
// old readers and for the key map the answer rides back on.
export async function pauseAtGateCore(
  ctx: Ctx,
  auth: { userId: Id<"users"> },
  args: { run_id: Id<"workflow_runs">; node_id: string; prompt: string; choices: GateChoice[]; doc_md?: string; category?: string; stack?: string; card?: ChangeCard; proposal?: unknown; judge_fix?: unknown; asker_session_id?: string; asker?: string; reask_since?: string[]; head_sha?: string },
) {
  const run = await ctx.db.get(args.run_id);
  if (!run || String(run.user_id) !== String(auth.userId)) return { error: "Not found" };

  const now = Date.now();
  // A run that is over asks nobody (runOver). The card its presenting station posted on the way to this gate is the
  // run's question, so it goes with the run: a runner from before runOver carries on to here.
  const over = runOver(run);
  if (over) {
    const station = await stationSession(ctx, args.asker_session_id, run);
    const card = station && isRunHand(station, run) ? await openDecisionOf(ctx, station._id) : null;
    const why = over.ended.reason ?? over.ended.status;
    if (card) await withdrawCore(ctx, card as any, now, undefined, `The run that asked it was over (${why}) before its gate took the question up, so an answer would drive nothing.`);
    return { error: `the run is over (${why})`, ...over };
  }
  // A trial project's run asks nobody (lineTrial.ts): the gate becomes a
  // trial card, before any stack or decision exists for it.
  const trialTask = run.task_id ? await ctx.db.get(run.task_id) : null;
  const trialProject = await trialProjectOf(ctx, trialTask);
  if (trialProject && trialTask) {
    await ctx.db.patch(args.run_id, {
      status: "paused",
      current_node_id: args.node_id,
      gate_node_id: args.node_id,
      gate_prompt: args.prompt,
      gate_choices: args.choices.map((c) => ({ key: c.key, label: c.label, target: c.target })),
      gate_response: undefined,
      gate_decision_id: undefined,
      updated_at: now,
    });
    if (trialTask.status !== "dropped") await moveTaskStatus(ctx, trialTask, "in_review", { actorUserId: run.user_id, now });
    return askTrialGate(ctx, run, trialTask, trialProject, args, now);
  }
  // Resolved before the patch below clears the previous gate's decision id.
  const stackRef = await gateStackRef(ctx, auth.userId, run, args.stack);
  // The mirror carries only key, label and target (the stored shape).
  const mirror = args.choices.map((c) => ({ key: c.key, label: c.label, target: c.target }));
  await ctx.db.patch(args.run_id, {
    status: "paused",
    current_node_id: args.node_id,
    gate_node_id: args.node_id,
    gate_prompt: args.prompt,
    gate_choices: mirror,
    gate_response: undefined,
    gate_decision_id: undefined,
    updated_at: now,
  });

  // The station the task waits at is the one the gate parks it in: the
  // decision is bound there so a blocking gate holds the task (L5). A dropped
  // task stays dropped: the line decided it (LE16).
  const held = await taskStillOf(ctx, run);
  if (held && held.status !== "dropped") await moveTaskStatus(ctx, held, "in_review", { actorUserId: run.user_id, now });
  const task = held ? await ctx.db.get(held._id) : null;

  let decision: { id: Id<"session_decisions">; short_id?: string } | null = null;
  // The station the gate names (`asker=`) presents the decision from its own session, so it lives in the thread that
  // wrote it and a person can talk to that session before answering. The gate takes the card that session posted and
  // asks nothing of its own: an answered card is the gate's answer at once, and with no card standing nobody is asked
  // and the run goes back to the station to present one.
  const station = await stationSession(ctx, args.asker_session_id, run);
  const own = station ? await standingCard(ctx, run, station._id, args.node_id, { node: args.asker, session: args.asker_session_id }) : null;
  if (!own && (station || args.asker || !GATE_COMPOSES_CARDS)) return { error: `${args.asker ?? "the presenting station"} posted no card for this gate`, present_again: true };
  // The session's options in its own order, each keyed to the edge it names (an answer routes by option index).
  const choices = own ? gateMirror(own.options, args.choices) : [];
  const answer = own?.status === "answered" ? gateAnswerOf(own, own.options[own.answer_index ?? -1]?.label, choices, args.choices) : undefined;
  if (own && shippedByOutsider(own, answer)) {
    await ctx.db.patch(own._id, { gate_routed_at: now }); // spent, as when it is answered at the gate (settleGateRun)
    return { error: `someone ${own.short_id ?? "its card"} did not ask answered Ship on it`, present_again: true };
  }
  if (own) {
    // A card still waiting (or still with its readers) joins the gate's stack (a trial's runs gather in one the person opens when they review).
    const stackRow = stackRef && own.status !== "answered" ? await ctx.db.query("decision_stacks").withIndex("by_short_id", (q: any) => q.eq("short_id", stackRef)).first() : null;
    await ctx.db.patch(own._id, {
      workflow_run_id: args.run_id,
      gate_node_id: args.node_id,
      blocking: true,
      // Who may answer: a person's category the station named, else the one the flow declares on the gate, else a person.
      category: adoptedCategory(own.category, args.category),
      ...(await adoptedReask(ctx, run, args.node_id, own, args.reask_since)), // a re-ask names the answer it follows (lib/gateReask.ts)
      ...(run.change_id ? { change_id: run.change_id } : {}), // its answer holds for the run's change alone (lib/changeKey.ts)
      ...(task ? { task_id: task._id, station: task.status_id ?? task.status } : run.task_id ? { task_id: undefined, station: undefined } : {}), // off its task, the card is not that task's
      ...(stackRow ? await joinStack(ctx, stackRow, own, now) : {}),
      updated_at: now,
    });
    const adopted: any = await ctx.db.get(own._id);
    if (adopted?.status === "pending") await refreshHolder(ctx, adopted, now);
    const answered = answer ? { gate_response: answer.response, status: "running" as const } : {};
    await ctx.db.patch(args.run_id, { gate_decision_id: own._id, gate_choices: choices, ...answered });
    if (own.status === "checking") await tellAskerRefused(ctx, own._id, now);
    decision = { id: own._id, short_id: own.short_id };
  }
  // A run no session started (a plain shell, say over ssh on another machine) asks from the session its task's change
  // came from (changeSessionOf, what /cli/work/get names to the CLI), so the card opens where the work is, not on the
  // run's own log. The caller must be able to read it.
  const made = !run.spawner_conversation_id && !run.no_subject && task ? await changeSessionOf(ctx, task, await taskCommentsOf(ctx, task._id)) : null;
  const subject = made && (await canAccessConversation(ctx, auth.userId, made)) ? made._id : null;
  const askerId = station?._id ?? run.spawner_conversation_id ?? subject ?? run.primary_conversation_id;
  const asker = decision ? null : askerId ? await ctx.db.get(askerId) : null;
  if (!decision && !asker) return { error: "the gate could not ask anyone: the run has no session to ask from" };
  if (asker) {
    const [first, ...rest] = args.prompt.split("\n");
    const question = first.trim() || args.node_id;
    const body = [await gateReaskNote(ctx, run, args.node_id, asker._id, args.reask_since), rest.join("\n").trim()].filter(Boolean).join("\n\n");
    // The run asks through its asker, which may be a session another account
    // owns (the project lead's, chosen at create for a run started outside a
    // session): ask as that session's owner, or askCore refuses it as not ours.
    const askAs = { userId: asker.user_id as Id<"users"> };
    const ask = (card?: ChangeCard) => askCore(ctx, askAs, {
      session_id: String(asker._id),
      question,
      context_md: body || undefined,
      options: args.choices.map((c) => ({ label: stripGateKey(c.label), ...(c.description ? { description: c.description } : {}) })),
      doc_md: args.doc_md,
      // LE11: the change card the gate decides on, drawn natively by the web.
      card,
      category: args.category,
      stack: stackRef,
      blocking: true,
      task: task?.short_id,
      station: task ? task.status_id ?? task.status : undefined,
      workflow_run_id: args.run_id,
      gate_node_id: args.node_id,
    });
    // A card that fails its contract must not cost the run its gate: the
    // question is asked without it and the card's page stays on the task.
    let asked = await ask(args.card);
    if (asked?.error && args.card) asked = await ask(undefined);
    if (asked && !asked.error) {
      decision = { id: asked.id, short_id: asked.short_id };
      await ctx.db.patch(args.run_id, { gate_decision_id: asked.id });
      // A card waits on a person (LE16): the person holding the decision hears.
      const holder = (asked as { holder?: { kind: string; id: string } }).holder;
      if (task && holder?.kind === "user" && (args.card || args.node_id === CARD_GATE_NODE_ID)) {
        await noticeCardWaiting(ctx, task, holder.id as Id<"users">, asked.short_id, args.card?.headline, run);
      }
    } else {
      // A gate nobody was asked must not wait forever in silence.
      return { error: `the gate could not ask anyone: ${asked?.error ?? "no answer from the decision rail"}` };
    }
  }

  // The commit the card shows, which its Ship covers (lib/shipCover.ts). A card already answered keeps the one it was answered on.
  const shown: any = decision && run.change_id ? await ctx.db.get(decision.id) : null;
  const head = args.head_sha ?? headOfRun(run);
  if (shown && head && head !== shown.shown_head && !(shown.status === "answered" && shown.shown_head)) await ctx.db.patch(shown._id, { shown_head: head });

  // Post gate message to primary conversation
  if (run.primary_conversation_id) {
    const primaryConv = await ctx.db.get(run.primary_conversation_id);
    if (primaryConv) {
      await ctx.db.insert("messages", {
        conversation_id: run.primary_conversation_id,
        role: "assistant",
        content: JSON.stringify({
          __wf: "gate",
          prompt: args.prompt,
          choices: mirror,
          run_id: args.run_id,
          ...(decision ? { decision_id: decision.id, decision_short_id: decision.short_id } : {}),
        }),
        subtype: "workflow_event",
        timestamp: now,
      });
      await ctx.db.patch(run.primary_conversation_id, {
        message_count: (primaryConv.message_count || 0) + 1,
        updated_at: now,
        last_message_role: "assistant",
      });
    }
  }

  return { ok: true, decision_id: decision?.id, decision_short_id: decision?.short_id };
}

// Answer the run's open gate with free text (the-line.md L4): text that names a
// gate key outright (the bare key, "K: note", "[K] note"; namesGateKey) picks
// that option; any other words are the person's own and pick none, even when
// they open with a key's letter ("A few concerns" must never approve). The answer goes
// through finalizeAnswer (first writer wins; settleGateRun writes
// gate_response and status running). A run paused before gates were
// decisions has no decision row and is patched directly, as before.
export async function answerGateCore(ctx: Ctx, run: any, response: string, by: AnsweredBy): Promise<{ ok: true } | { error: string }> {
  if (run.status !== "paused") return { error: "Not paused" };
  const now = Date.now();
  const trimmed = response.trim();
  const decision = run.gate_decision_id ? await ctx.db.get(run.gate_decision_id) : null;
  if (decision && decision.status === "pending") {
    // The run panel answers under the same rule as the decision card: anyone
    // who may read the gate may answer it, and its people hear about it.
    if (by.user_id && !(await userMayRead(ctx as any, by.user_id, decision))) return { error: "Unauthorized: not your decision" };
    const idx = namesGateKey(trimmed) ? gateChoiceIndex(run.gate_choices, trimmed) : -1;
    const verdict = normalizeVerdict(decision, idx >= 0
      ? { status: "answered", answer_index: idx, answer_text: trimmed }
      : { status: "answered", answer_text: trimmed });
    if ("error" in verdict) return { error: verdict.error };
    const refusal = await answerRefusal(ctx, decision, by, verdict);
    if (refusal) return { error: refusal };
    await finalizeAnswer(ctx, decision, verdict, by, { deliver: false, now });
    return { ok: true };
  }
  if (decision) return { error: `Gate already ${decision.status}` };
  await ctx.db.patch(run._id, { gate_response: gateResponseOf(undefined, trimmed, undefined, false), status: "running", updated_at: now });
  return { ok: true };
}

// Reading a run is workspace wide (L8); cancelling it is the owner's, or a
// person its open gate was asked of, since cancel withdraws that decision.
/**
 * Whether `userId` answers for a run: the account it runs as, or an owner of its session. A role's run placed on a
 * machine of the team's pool runs as that machine's account and is owned by the seat's person (orgLine.startRoleRun),
 * so both may cancel, resume or re-ask it. A team's bot account has no person of its own, so an admin of its team
 * answers for its runs in the team's workspace, as for its machine (devices.setDeviceSshHost): the Aivery bot's onefix
 * runs on its Mac mini could otherwise be cancelled or resumed only from that machine (Nov 27).
 */
export async function ownsRun(ctx: Ctx, userId: Id<"users">, run: any): Promise<boolean> {
  if (String(run.user_id) === String(userId)) return true;
  if (run.primary_conversation_id && (await isSessionOwner(ctx, run.primary_conversation_id, userId))) return true;
  const ws = parseWorkspaceKey(await resolveWorkspaceKey(ctx, run));
  if (ws?.type !== "team") return false;
  const account = await ctx.db.get(run.user_id);
  return !!account?.is_bot && String(account.team_id) === String(ws.teamId) && (await isTeamAdmin(ctx, userId, ws.teamId));
}

async function canCancelRun(ctx: Ctx, userId: Id<"users">, run: any): Promise<boolean> {
  if (await ownsRun(ctx, userId, run)) return true;
  const decision = run.gate_decision_id ? await ctx.db.get(run.gate_decision_id) : null;
  return !!decision && decision.status === "pending" && personMayResolve(decision, userId);
}

// Cancel a run: its open gate is withdrawn (the-line.md L4) so the queue, stack and ladder learn it is gone; its starter is told.
export async function cancelCore(ctx: Ctx, run: any, now = Date.now(), reason = "Cancelled by user"): Promise<void> {
  if (runOver(run)) return;
  await withdrawOpenGate(ctx, { ...run, status: "failed", fail_reason: reason }, now);
  await ctx.db.patch(run._id, { ...endRunFields(run, "failed", now), fail_reason: reason, updated_at: now });
  await stopStationHands(ctx, run);
  await closeRequestsOfEndedRun(ctx, run._id, now);
  await closeDeployOfStoppedRun(ctx, run, reason, now);
  await tellSpawnerRunStopped(ctx, run, reason);
}

// A station's hand is a session process on a machine, holding the run's
// worktree. It ends with its station: when the runner reports the station
// over (settled, failed, timed out), and, for every hand the run still holds,
// when the run ends however it ends (completed, failed, a Ctrl-C on the
// runner, a cancel). The stop keeps the card: the hand reads ended in the
// inbox with its transcript, and a send restarts it. A runner that is
// restarted or dies (SIGTERM, SIGHUP, a crash) reports nothing, so the hand
// it was waiting on keeps working for the runner that resumes the run
// (runResume.ts). The run's worktree outlives the hand (lineTrialBranch.ts), and so do the sessions it started that have
// a process of their own, the readers its gate waits for among them (outlivesStation). Hands are the node sessions
// nested under the run's own session (runner spawnHand); `nodeIds` limits the stop to those stations.
const isRunHand = (conv: { parent_conversation_id?: unknown }, run: { primary_conversation_id?: unknown }): boolean =>
  String(conv.parent_conversation_id ?? "") === String(run.primary_conversation_id);

export async function stopStationHands(ctx: Ctx, run: any, nodeIds?: string[]): Promise<number> {
  if (run.run_kind === "workflow" || !run.primary_conversation_id) return 0;
  let stopped = 0;
  for (const node of run.node_statuses ?? []) {
    if (!node.session_id || (nodeIds && !nodeIds.includes(node.node_id))) continue;
    const conv: any = await stationSession(ctx, node.session_id, run);
    if (!conv || conv.inbox_killed_at || !isRunHand(conv, run)) continue;
    await killConversation(ctx, run.user_id, { conversation_id: conv._id, mark_completed: true }, { cause: "station_ended", keepWorkspace: true, by: { run_id: String(run._id) }, spare: await outlivesStation(ctx, conv) });
    stopped++;
  }
  return stopped;
}

// A run that ends, however it ends, takes back the question it was waiting
// on: no card stays in the queue, or its notice unread, for a run that is over.
// So does the question a presenting station (a gate's `asker=`) posted for a
// gate that never took it up (its card refused until the run failed): that
// question exists only for the gate, so an answer would drive nothing
// (sd-1072 on ct-61115). What other stations post (a proposal for an
// expectation) is answered on its own and stays.
async function withdrawOpenGate(ctx: Ctx, run: any, now: number): Promise<void> {
  const decision = run.gate_decision_id ? await ctx.db.get(run.gate_decision_id) : null;
  if (decision && (decision.status === "pending" || decision.status === "checking")) await withdrawCore(ctx, decision, now);
  if (!run.primary_conversation_id) return;
  const wf: any = await runWorkflowOf(ctx, run);
  const askers = new Set<string>(((wf?.nodes ?? []) as Array<{ type?: string; asker?: string }>).filter((n) => n.type === "human" && n.asker).map((n) => n.asker!));
  if (!askers.size) return;
  const why = `The run that asked it ${run.status === "failed" && run.fail_reason ? `stopped (${run.fail_reason})` : "ended"} before its gate took the question up, so an answer would drive nothing.`;
  for (const node of run.node_statuses ?? []) {
    if (!node.session_id || !askers.has(node.node_id)) continue;
    const conv: any = await stationSession(ctx, node.session_id, run);
    if (!conv || !isRunHand(conv, run)) continue;
    const open = (await Promise.all((["pending", "checking"] as const).map((status) => ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", status)).collect()))).flat();
    for (const d of open) if (!d.workflow_run_id && !isPriorityCard(d)) await withdrawCore(ctx, d as any, now, undefined, why);
  }
}

// A run created for a task or a change logs into a session of its own, and
// nobody talks in it: the person meets the run on the task or the change (its
// status, its blocker) and in the decision queue (its gates and its card). So
// that log is born stashed and hidden, never a row in the inbox; an ask still
// brings it back (isStashHidden). A run with neither is someone's own workflow
// and stays in their inbox.
function runLogInboxFields(boundAt: number | undefined) {
  return boundAt ? { inbox_stashed_at: boundAt, inbox_stash_hidden: true } : {};
}

// Once, for runs created before runLogInboxFields: stash and hide the log
// session of every task's run that is still a row in someone's inbox.
export const hideTaskRunLogs = internalMutation({
  args: { cursor: v.optional(v.string()), dry: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("workflow_runs").order("desc").paginate({ cursor: args.cursor ?? null, numItems: 200 });
    let hidden = 0;
    for (const run of page.page) {
      if (!(run.task_id || run.change_id) || !run.primary_conversation_id) continue;
      const log = await ctx.db.get(run.primary_conversation_id);
      if (!log || !log.is_workflow_primary || log.inbox_stashed_at || log.inbox_dismissed_at) continue;
      hidden++;
      if (!args.dry) await ctx.db.patch(log._id, runLogInboxFields(Date.now()));
    }
    return { hidden, cursor: page.isDone ? null : page.continueCursor };
  },
});

export const create = mutation({
  args: {
    workflow_id: v.id("workflows"),
    task_id: v.optional(v.id("tasks")),
    plan_id: v.optional(v.id("plans")),
    goal_override: v.optional(v.string()),
    project_path: v.optional(v.string()),
    existing_conversation_id: v.optional(v.id("conversations")),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");

    const workflow = await ctx.db.get(args.workflow_id);
    if (!workflow || workflow.user_id !== userId) throw new Error("Not found");
    // A run binds and moves its task and plan, so the caller must be able to read them.
    const task = args.task_id ? await requireAccessibleTask(ctx, userId, args.task_id) : null;
    const plan = args.plan_id ? await requireAccessiblePlan(ctx, userId, args.plan_id) : null;
    const now = Date.now();
    // A run launched from a person's own session logs into that session.
    const own = args.existing_conversation_id ? await ctx.db.get(args.existing_conversation_id) : null;
    const log = own && own.user_id === userId ? own : undefined;
    const device = await checkoutDevice(ctx, userId, { project_path: args.project_path });
    // The change this start is for: its session's, else its task's. A start that names neither ships none.
    const find = task || log
      ? { source: "named" as const, project_path: args.project_path, ...(log ? { conversation_id: String(log._id) } : {}), ...(task ? { task_id: String(task._id), task_named: true } : {}) }
      : undefined;
    const { run_id: runId } = await createRunCore(ctx, userId, {
      workflow_name: workflow.name,
      workflow_goal: workflow.goal,
      workflow_id: workflow._id,
      task,
      plan,
      goal_override: args.goal_override,
      project_path: args.project_path,
      log,
      now,
      says: { find }, knows_changes: await knowsChanges(ctx, userId, device),
    });
    await queueRunOnDaemon(ctx, userId, runId, { device, now });
    return runId;
  },
});

// The one insert shape for a run: the run row, the bound task or plan patched
// to carry it, the primary conversation the run speaks through, and its
// "started" message. createFromCli calls it for a run the CLI executes
// itself; orgLine.startLineRun calls it for a run the sweep hands to the
// daemon (the-line.md L9). One place, so a field added to runs or to the
// primary conversation lands on both paths.
// LE1.4: a run that has not ended. One cause holds at most one of these.
export { LIVE_RUN_STATUSES };
export const isLiveRunStatus = (status: string | undefined): boolean =>
  (LIVE_RUN_STATUSES as readonly string[]).includes(status ?? "");

/**
 * What a run that is over answers its runner, or null while it is live. A cancel ends the run here while its runner
 * may still be alive, waiting out a hold or inside a station's command; what that runner reports after the end
 * changes nothing, and it stops on this answer (cli runner.ts). Taken as before, a late report carried the run on:
 * five agentwatch runs stopped at their holds on Nov 5 went through Build and Present when the holds ended, so
 * ct-73543 had two cards and ct-63003 merged. A gate card taken back fails the row only until its runner sends the
 * run back to the presenter (presentAgain), so that run is live.
 */
export function runOver(run: { status: string; fail_reason?: string | null }): { ended: { status: string; reason: string | null } } | null {
  if (runLive(run as Doc<"workflow_runs">) || run.fail_reason === GATE_PRESENT_AGAIN) return null;
  return { ended: { status: run.status, reason: run.fail_reason ?? null } };
}

/** The run's pin at its start: a library run reads its flow versions instead, so only another run takes one. A library
 *  run records the repository its flow names, which is where it is placed. */
async function pinFor(ctx: Ctx, workflowId: Id<"workflows"> | undefined, named: Id<"workflow_versions"> | undefined): Promise<{ graph_version_id?: Id<"workflow_versions">; flow_repository?: string }> {
  const row: any = workflowId ? await ctx.db.get(workflowId) : null;
  const flow_repository = flowRepository(row);
  if (!row || row.runs_from === "library") return flow_repository ? { flow_repository } : {};
  const ver = await versionToPin(ctx, workflowId, named);
  return ver ? { graph_version_id: ver._id } : {};
}

/**
 * Whether a run comes out of private work: its starter's session is private (startedPrivately), or one of its task's own
 * sessions is (bound to it, or having handed it off: workedPrivately). The log made for the run is then locked private as
 * it is made, and every session the run starts copies the log (privacy.ts inheritedChildPrivacy), so none is the team's to
 * read for even a moment. No folder rule opens a locked session again; a person may. A run logging into a person's own
 * session (opts.log) leaves it as they have it, and its stations copy that.
 */
const hidden = (c: any) => !!c && computeWorkspaceKey({ user_id: c.user_id }, c).startsWith("user:");
const startedPrivately = async (ctx: Ctx, starter: Id<"conversations"> | undefined): Promise<boolean> => !!starter && hidden(await ctx.db.get(starter));
const workedPrivately = async (ctx: Ctx, task: any): Promise<boolean> =>
  !!task && ((await boundSessionsOf(ctx, task)).some(hidden) || (await handoffSessionsOf(ctx, task, await taskCommentsOf(ctx, task._id))).some(hidden));

export async function createRunCore(
  ctx: Ctx,
  userId: Id<"users">,
  opts: {
    workflow_name: string;
    workflow_goal?: string;
    workflow_id?: Id<"workflows">;
    task?: any;
    plan?: any;
    goal_override?: string;
    project_path?: string;
    spawner_conversation_id?: Id<"conversations">;
    // The spawner is the project lead's standing session standing in for a session that started the run.
    spawner_stand_in?: boolean;
    /** What the run's log takes from the agent without memory that started it and named no spawner (noMemoryDecide startedByCaller). */
    born?: { no_memory?: true; spawned_by_conversation_id?: Id<"conversations"> };
    // Nobody's run: no session stands in for its subject (schema workflow_runs.no_subject).
    no_subject?: boolean;
    // The role whose line starts this run (orgLine.startRoleRun).
    org_role_id?: Id<"org_roles">;
    // The team the primary session routes to when no directory rule names
    // one (a role's team, for a run the sweep starts).
    fallback_team_id?: Id<"teams">;
    // Start a run even though the task's bound run is still live (LE1.4).
    force?: boolean;
    // A new line run on a problem proves against unfixed code: the machine sets
    // the problem's earlier branch aside and starts it again from origin/main
    // (cli lineTrialBranch.ts). Its fix stays on the set-aside branch, prior art.
    fresh_branch?: boolean;
    // The version of workflow_id the run starts on (lib/runGraph.ts versionToPin); the version the row stands at when not given.
    graph_version_id?: Id<"workflow_versions">;
    // The person's own session the run logs into, which stays theirs; without one the run gets a session of its own.
    log?: Doc<"conversations">;
    now?: number;
    // What the start says of its change, who started it, when a machine's account holds the run for them, and whether
    // the machine that will run it knows changes (changes.md CH7). The caller's own process does, having said one.
    says?: RunChangeArgs;
    caller?: Id<"users">;
    knows_changes?: boolean;
  },
): Promise<{ run_id: Id<"workflow_runs">; primary_conversation_id: Id<"conversations">; change: Doc<"code_changes"> | null; task: Doc<"tasks"> | null }> {
  const now = opts.now ?? Date.now();
  // the-line.md L8: stamp the workspace (access) and team (routing) at
  // create, from the bound work item or the primary session's privacy.
  const folder = await resolveCreationPrivacy(ctx, userId, opts.project_path, opts.fallback_team_id);
  const privacy = (await startedPrivately(ctx, opts.spawner_conversation_id)) ? { ...folder, ...PRIVATE_LOCK } : folder;
  const own = await runScope(ctx, userId, { task: opts.task, plan: opts.plan, conversation: opts.log ?? privacy });
  const pins = { workflow_id: opts.workflow_id, ...(await runFlowVersions(ctx, opts.workflow_id)), ...(await pinFor(ctx, opts.workflow_id, opts.graph_version_id)) };
  const at = await runRepository(ctx, userId, opts.project_path);
  const start = await startOfRun(ctx, opts.caller ?? userId, opts.says ?? {}, opts.task ?? null, { graph: pins, knows: opts.knows_changes !== false, repository: at.repository, workspace: own.workspace }, now);
  const { change } = start, task: any = start.task ?? undefined;
  // A task holds one run at a time where the runs have no change, and a problem of the line always.
  const refusal = !change || task?.cause ? await liveRunRefusal(ctx, task, opts.force) : null;
  if (refusal) throw new Error(refusal);
  const scope = change ? { workspace: change.workspace, team_id: change.team_id } : own;
  const runId: Id<"workflow_runs"> = await ctx.db.insert("workflow_runs", {
    user_id: userId,
    ...pins,
    // The name the run started under. When no workflows row backs the run,
    // `cast workflow run-daemon` resolves a shipped template by it (L9).
    workflow_name: opts.workflow_name,
    task_id: task?._id,
    plan_id: opts.plan?._id,
    ...scope,
    ...(opts.spawner_conversation_id ? { spawner_conversation_id: opts.spawner_conversation_id } : {}),
    ...(opts.spawner_conversation_id && opts.spawner_stand_in ? { spawner_stand_in: true } : {}),
    ...(opts.no_subject ? { no_subject: true } : {}),
    ...(opts.org_role_id ? { org_role_id: opts.org_role_id } : {}),
    status: "pending",
    node_statuses: [],
    goal_override: opts.goal_override,
    project_path: opts.project_path, ...at, ...start.fields,
    ...(opts.fresh_branch && task ? { fresh_branch: true } : {}),
    created_at: now,
    updated_at: now,
  });
  if (change) await runStarted(ctx, change, runId, now);

  if (task?.project_id) {
    const project = await ctx.db.get(task.project_id);
    if (project?.line_trial) await openRunPrice(ctx, runId, project._id, now);
  }
  if (task) {
    await moveTaskStatus(ctx, task, "in_progress", { actorUserId: userId, now, extra: { workflow_run_id: runId } });
  }
  if (opts.plan) {
    await ctx.db.patch(opts.plan._id, { workflow_run_id: runId, updated_at: now });
  }

  // A person's session gets the run POINTER only, never is_workflow_primary or the workflow's name as its title: the flag
  // means "this session is the run's log" (isRunLog), and a run log leaves every list a person browses.
  if (opts.log) await ctx.db.patch(opts.log._id, { workflow_run_id: runId });
  const primaryConvId: Id<"conversations"> = opts.log?._id ?? await ctx.db.insert("conversations", {
    runs_in_parent: false,
    user_id: userId,
    ...(await noMemoryFor(ctx, undefined, opts.spawner_conversation_id)), ...opts.born,
    agent_type: "claude_code",
    session_id: `wf-${runId}`,
    title: opts.workflow_name,
    project_path: opts.project_path,
    started_at: now,
    updated_at: now,
    message_count: 0,
    // The log tells of the change, its task's work and what started it, so it is private when any is (changes.md CH14).
    // The task is the one the run ends up with: a start that names only its change, or its branch, has it from there.
    ...privacy, ...(change?.workspace.startsWith("user:") || (await workedPrivately(ctx, task)) ? PRIVATE_LOCK : {}),
    status: "active",
    workflow_run_id: runId,
    is_workflow_primary: true,
    ...runLogInboxFields(task || change ? now : undefined),
  });

  await ctx.db.patch(runId, { primary_conversation_id: primaryConvId });
  // A person's Ship press in the session that asked for this run is the run's approval (changeApprovals.ts).
  await claimPress(ctx, runId, opts.spawner_conversation_id, now);

  await ctx.db.insert("messages", {
    conversation_id: primaryConvId,
    role: "assistant",
    content: JSON.stringify({ __wf: "started", goal: opts.goal_override || opts.workflow_goal || "", workflow_name: opts.workflow_name }),
    subtype: "workflow_event",
    timestamp: now,
  });

  await ctx.db.patch(primaryConvId, { message_count: (opts.log?.message_count ?? 0) + 1, last_message_role: "assistant", updated_at: now });

  return { run_id: runId, primary_conversation_id: primaryConvId, change, task: task ?? null };
}

/**
 * Where a run nobody placed starts, as far as the server can tell with installed CLIs: the asking machine
 * (run_on_device, a detached run), else the machine of the session the caller named as its starter. A spawner the
 * server stood in for the caller (projectLeadSession) names no machine. Undefined: not known.
 */
export function unplacedRunMachine(args: { run_on_device?: string; spawner_session?: string }, spawner: { owner_device_id?: string } | null): string | undefined {
  return args.run_on_device ?? (args.spawner_session ? spawner?.owner_device_id : undefined);
}

// A run started from outside any session (a product's own planner calling
// `cast workflow run --detach`) runs as the lead of its cause's project, the
// way the sweep's runs do (orgLine.startLineRun): its gates climb that role's
// ladder to the person who answers for the project (line-profile.md LP6).
// Without it the card asks nobody.
export async function projectLeadSession(ctx: Ctx, task: any): Promise<any | null> {
  const lead = await projectLeadRole(ctx, task);
  const anchor = lead?.anchor_id ? await ctx.db.get(lead.anchor_id) : null;
  return (anchor as any)?.conversation_id ? await ctx.db.get((anchor as any).conversation_id) : null;
}

export const createFromCli = mutation({
  args: {
    api_token: v.string(),
    workflow_name: v.string(),
    workflow_goal: v.optional(v.string()),
    workflow_id: v.optional(v.string()),
    task_id: v.optional(v.string()),
    plan_id: v.optional(v.string()),
    goal_override: v.optional(v.string()),
    project_path: v.optional(v.string()),
    // Any ref to one of the caller's sessions (see findConversationByAnyRef).
    spawner_session: v.optional(v.string()), caller: v.optional(memoryCaller),
    // No session started the run (a subagent's, or --no-subject): its gates never ask the task's change session.
    no_subject: v.optional(v.boolean()),
    force: v.optional(v.boolean()),
    // Execute on this machine's daemon instead of in the calling process
    // (`cast workflow run --detach`), so a caller that cannot wait (a backend
    // over a remote exec) still starts a full run. `run_on_device` is the
    // caller's own device id, also sent by foreground runs for admission before local execution.
    detach: v.optional(v.boolean()),
    run_on_device: v.optional(v.string()),
    // `cast flow run --device` (ct-98920): the whole run goes to this machine of the caller's, in its checkout of
    // `place_origin` (lib/runDevicePlace), and `placed_change` is the change that machine fetches and freezes there
    // (cli workflow/placedChange.ts). Refused, never moved elsewhere, when the machine is not the caller's or is offline.
    place_device: v.optional(v.string()),
    place_origin: v.optional(v.string()),
    placed_change: v.optional(v.any()),
    // The version the caller's push left (workflows.upsert's version_id): the run pins it, whatever is pushed after.
    workflow_version_id: v.optional(v.string()),
    // The change the run carries, by its short id, and what the start says of it, checked against it (changes.md CH7).
    change_id: v.optional(v.string()), branch: v.optional(v.string()), repository: v.optional(v.string()), pr_number: v.optional(v.number()), source: v.optional(changeSourceValidator),
    // The flow lands a branch: its machine must be able to push to the repository (lib/pushAccess).
    lands: v.optional(v.boolean()),
    // What finds or makes it here, in the mutation that makes the run, when the start names none.
    find: v.optional(v.object(resolveChangeArgs)),
    // The repository's own commands name a task, so the run needs one even where its flow alone would not.
    needs_task: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const result = await deviceTokenCaller(ctx, args.api_token);
    if (!result) throw new Error("Unauthorized");
    const userId = result.userId;

    const now = Date.now();
    // Short ids are sequential, so a task or plan the caller cannot read is
    // refused as missing: a run binds it, moves its status and files under its workspace.
    const taskRow: any = args.task_id
      ? await ctx.db.query("tasks").withIndex("by_short_id", q => q.eq("short_id", args.task_id!)).first()
      : null;
    if (args.task_id && (!taskRow || !(await canAccessTask(ctx, userId, taskRow)))) throw new Error(`Task ${args.task_id} not found`);
    const planRow: any = args.plan_id
      ? await ctx.db.query("plans").withIndex("by_short_id", q => q.eq("short_id", args.plan_id!)).first()
      : null;
    if (args.plan_id && (!planRow || !(await canAccessPlan(ctx, userId, planRow)))) throw new Error(`Plan ${args.plan_id} not found`);
    // An agent without memory that names no spawner (a subagent's run): the log is its own, and no lead it cannot read stands in.
    const { born } = await startedByCaller(ctx, userId, args.spawner_session ? undefined : args.caller);
    const spawner = args.spawner_session
      ? await findConversationByAnyRef(ctx, args.spawner_session, userId)
      : born.no_memory ? null : await projectLeadSession(ctx, taskRow);

    let workflowDocId: any = (await flowToStart(ctx, userId, args.workflow_id, args.workflow_name))?._id;
    let workflowName = args.workflow_name;
    // A line run the daemon executes takes the problem's line version (workflows.lineRouteFor), and a teammate's own
    // copy of a flow its team keeps in the library takes the team's (flowVersions.teamLibraryFlowFor, sd-6638); a run
    // in the calling process runs the graph that process already chose (cast workflow run asks for the version first).
    const route = args.detach && isLineRunSlug(args.workflow_name) ? await lineRouteFor(ctx, userId, taskRow) : null;
    if (route?.waiting) throw new Error(`${taskRow?.short_id ?? "this problem"} waits: ${route.waiting} in its team's live flow`);
    const version = route?.workflow ?? (args.detach ? await teamLibraryFlowFor(ctx, userId, workflowDocId, taskRow?.workspace ?? planRow?.workspace ?? (args.change_id ? (await requireChange(ctx, userId, args.change_id)).workspace : undefined)) : null);
    if (version) { workflowDocId = version._id; workflowName = version.name; }
    const workflowRow: any = workflowDocId ? await ctx.db.get(workflowDocId) : null;
    const repository = flowRepository(workflowRow);
    // A line run: the shipped line or a role's, or a line version (one that serves a scenario).
    const lineRun = isLineRunSlug(args.workflow_name) || !!workflowRow?.serves?.length;
    // Every agent its stations start, in the graph it starts on: a machine that cannot start one of them takes no part of the run.
    const pin = await versionToPin(ctx, workflowDocId, args.workflow_version_id);
    const needs = [...flowNeeds((await graphOfVersion(ctx, pin))?.nodes ?? workflowRow?.nodes), ...(args.lands ? [PUSH_NEED] : [])];
    // The asking machine, where a detached run stays when no pool takes it: held from line runs by an operator, or
    // without a sign-in one of its agents needs, it is no place for this run.
    if (args.place_device && !args.detach) throw new Error("A run placed on a machine is handed to its daemon: pass --detach");
    const named = args.place_device
      ? await placeNamedRun(ctx, userId, { target: args.place_device, asker: args.run_on_device, project_path: args.project_path, origin: args.place_origin, needs, change: !!args.change_id, lineRun, flow: workflowName, repository, now })
      : null;
    // Every machine that could carry it is full or asleep: the run is made, and starts by itself on the first with room.
    const waits = named && "waits" in named && args.placed_change ? named.waits : undefined;
    if (named && "refusal" in named && !waits) throw new Error(`${taskRow?.short_id ?? workflowName} did not start: ${named.refusal}`);
    const chosen = named && "device" in named ? named : null;
    const stays = args.detach && !chosen && !waits;
    const asker: any = stays && args.run_on_device
      ? await ctx.db.query("devices").withIndex("by_user_device", (q) => q.eq("user_id", userId).eq("device_id", args.run_on_device!)).first()
      : null;
    const unfit = stays && (asker || repository) ? unfitFor(asker, { needs, lineRun, flow: workflowName, repository, checkout: repository ? await askedCheckout(ctx, asker, userId, args.project_path) : null, folder: args.project_path, now }) : null;
    // A detached line run on a problem whose role's runs work on a pool of
    // machines takes the sweep's admission (the-line-end-to-end.md LE6): the
    // pool machine with the most free runs, in its checkout, never the asking
    // machine. With the pool full nothing starts, and the problem goes back to
    // the line's queue for the sweep to start in rank order.
    // A machine named outright (`--device`) wins over the pool. A run of any flow on a problem whose asking machine
    // cannot run it (a Union starter on a box whose Claude was signed out, Dec 19) takes the same pool rather than
    // dying at its first station there.
    const lead = args.detach && (lineRun || unfit) && taskRow && !chosen && !waits ? await projectLeadRole(ctx, taskRow) : null;
    const room = lead ? await admitRoleRun(ctx, lead, now, undefined, { needs, repository }) : null;
    // The pool takes the runner's own runs, and anyone's the asking machine cannot run.
    const pooled = room?.pooled && (room.runner === String(userId) || unfit) ? room : null;
    // A run in the calling process has no sign-in or slot of a daemon's to check, but it lands from this machine too.
    const here: any = asker ?? (!args.detach && args.lands && args.run_on_device ? await ctx.db.query("devices").withIndex("by_user_device", (q) => q.eq("user_id", userId).eq("device_id", args.run_on_device!)).first() : null);
    await assertStartsHere(ctx, userId, !pooled ? here : null, { needs: args.detach ? needs : needs.filter((n) => n === PUSH_NEED), origin: checkoutOriginOf(here, args.project_path) ?? args.repository ?? (here ? await askedCheckout(ctx, here, userId, args.project_path) : undefined), now, what: taskRow?.short_id ?? workflowName });
    // The sweep starts the line's own flow, so only a line run waits in its queue; any other refuses with the reason.
    // Refused for what keeps it off the line's machines, and only then for why it needs one.
    if (unfit && (!pooled || ("waiting" in pooled && !lineRun))) throw new Error(await notStarted(ctx, { what: taskRow?.short_id ?? workflowName, task: taskRow, lead, needs, flow: workflowName, repository, unfit, now }));
    if (pooled && "waiting" in pooled) {
      const refusal = await liveRunRefusal(ctx, taskRow, args.force);
      if (refusal) throw new Error(refusal);
      return { run_id: null, queued: await requeueForSweep(ctx, lead, taskRow, userId, now, pooled.waiting, pooled.until), primary_conversation_id: null, spawner_conversation_id: null };
    }
    const place = pooled && "place" in pooled ? pooled.place : undefined;
    const lent = await lentStartRefusal(ctx, { userId, role: lead, runner: room?.runner, host: place?.user, workflowId: workflowDocId });
    if (lent) throw new Error(`${taskRow?.short_id ?? workflowName} did not start: ${lent}.`);
    // A run nobody placed starts on the asking machine, or on the machine of the session that named itself as its
    // starter: none on a machine reserved for its records. The task's lead session (projectLeadSession) is only a
    // stand-in and says nothing about where the run starts. Older foreground clients omit the device, but their token may bind it.
    const foregroundDevice = !args.detach ? result.boundDeviceId : undefined;
    if (!chosen && !place && !waits) await refuseNewWorkOn(ctx, userId, foregroundDevice ?? unplacedRunMachine(args, spawner), taskRow?.short_id ?? workflowName);
    // A place on the team's pool runs as that machine's account, and the caller owns the run (orgLine.startRoleRun).
    const host = (place?.user ?? userId) as Id<"users">;

    // The machine that will hold it, when that is another process than the caller's: known, or the one its checkout picks.
    const runnerDevice = place?.device ?? chosen?.device;
    const placed = args.detach && !waits ? runnerDevice ?? args.run_on_device ?? (await checkoutDevice(ctx, host, { project_path: args.project_path, spawner_conversation_id: spawner?._id })) : undefined;
    const knows = !args.detach || !!waits || (await knowsChanges(ctx, host, placed));
    const { run_id, primary_conversation_id, change, task } = await createRunCore(ctx, host, {
      workflow_name: workflowName,
      workflow_goal: args.workflow_goal,
      workflow_id: workflowDocId || undefined,
      task: taskRow,
      plan: planRow,
      goal_override: args.goal_override,
      project_path: place?.project_path ?? chosen?.project_path ?? waits?.project_path ?? args.project_path,
      spawner_conversation_id: spawner?._id,
      ...(!args.spawner_session ? { spawner_stand_in: true, born } : {}),
      ...(args.no_subject ? { no_subject: true } : {}),
      ...(place ? { org_role_id: lead._id } : {}),
      force: args.force,
      fresh_branch: args.detach && lineRun,
      ...(pin ? { graph_version_id: pin._id } : {}),
      now, caller: userId,
      says: { change_id: args.change_id, branch: args.branch, repository: args.repository, pr_number: args.pr_number, source: args.source, find: args.find, needs_task: args.needs_task }, knows_changes: knows,
    });
    await retainSessionCreator(ctx, primary_conversation_id, userId, host);
    // A placed run names its machine from the start, so the pool counts it there before a runner claims it.
    if (place) await ctx.db.patch(run_id, { runner_device: place.device });
    else if (chosen) await ctx.db.patch(run_id, { runner_device: chosen.device, ...(args.placed_change ? { placed_change: args.placed_change } : {}),
      ...(args.place_device === ANY_MACHINE ? { anywhere: anywhereRow(args.place_origin!, needs) } : {}) });
    else if (waits) await ctx.db.patch(run_id, { placed_change: args.placed_change, anywhere: anywhereRow(args.place_origin!, needs, now) });
    if (waits || (chosen && "crowded" in chosen)) await growPool(ctx, userId, { team: (await ctx.db.get(run_id))?.team_id, origin: args.place_origin!, asleep: (named as AnyPlace).asleep }, now);
    if (args.detach && !waits) await queueRunOnDaemon(ctx, host, run_id, { device: placed, ...(version ? { slug: version.slug } : {}), now });
    // The session the run speaks as, resolved here when the caller had none,
    // so a runner in the foreground asks its failure decisions through it.
    return {
      run_id, primary_conversation_id, spawner_conversation_id: spawner?._id ?? null,
      ...(change ? { change: { change_id: change._id, short_id: change.short_id, workspace: change.workspace, branch: change.branch ?? null }, task_short_id: task?.short_id ?? null } : {}),
      ...(runnerDevice ? { runner_device: runnerDevice } : {}),
      ...(chosen ? { runner_device_name: placeName(chosen.row), project_path: chosen.project_path } : {}),
      ...(waits ? { runner_device_name: "the first of codecast's machines with room", waiting: true } : {}),
    };
  },
});

export const listForWorkflow = query({
  args: { workflow_id: v.id("workflows") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    // Gate on the parent workflow's owner — without this, any authenticated
    // user who guessed a workflow id could read another user's run history.
    const workflow = await ctx.db.get(args.workflow_id);
    if (!workflow || workflow.user_id !== userId) return [];
    const runs = await ctx.db
      .query("workflow_runs")
      .withIndex("by_workflow_id", (q) => q.eq("workflow_id", args.workflow_id))
      .order("desc")
      .take(20);
    // Every feed that writes a run row carries its node sessions: the web
    // overlays all feeds on one collection, so a plain row from here would
    // strip the sessions the detail query attached. Newest runs first.
    const budget = { reads: 200 };
    // Read from the graph each run executes (lib/runGraph.ts), never the row another checkout pushed last.
    const reads = newRunReads();
    return await Promise.all(runs.map(async (r) => ({ ...(await withAgentSessions(ctx, r, budget)), takes_change: sourceTakesSessionChange((await runWorkflowOf(ctx, r, workflow, reads.line.graph))?.source) })));
  },
});

export const get = query({
  args: { id: v.id("workflow_runs") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const run = await ctx.db.get(args.id);
    // the-line.md L8: a teammate who can read the run's workspace reads the run.
    if (!run || !(await canReadRun(ctx, userId, run))) return null;
    const links = linkReaderFor(ctx, userId);
    return await enrichRun(ctx, await withAgentSessions(ctx, run), links);
  },
});

/** The most rows one byIds answer carries. */
export const RUNS_BY_IDS_MAX = 200;

// Web: these runs as they stand now, each as `get` shapes it. The store's runs
// arrive through windowed feeds (listRuns keeps a workspace's newest), so a run
// that ended after it left every window would read live forever; the flow map
// names the workspace's live runs, and the client asks here for any row it
// holds as live that the map does not (useHealLiveRuns), so the row heals.
export const byIds = query({
  // Strings, not ids: one row a client made up (a fixture, a stub) must not fail the whole answer, so each is checked.
  args: { ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const reads = newRunReads();
    const links = linkReaderFor(ctx, userId);
    const budget = { reads: 300 };
    const out = [];
    for (const raw of args.ids.slice(0, RUNS_BY_IDS_MAX)) {
      const id = ctx.db.normalizeId("workflow_runs", raw);
      if (!id) continue;
      const run = await ctx.db.get(id);
      if (!run || !(await canReadRun(ctx, userId, run))) continue;
      out.push(await enrichRun(ctx, await withAgentSessions(ctx, run, budget), links, reads));
    }
    return out;
  },
});

/** The most live run ids one liveIds answer names, across the viewer's workspaces. */
const LIVE_IDS_MAX = 2000;

// Web: every live run (pending, running, paused) in each workspace the viewer
// belongs to, by id. The store's runs arrive through windowed feeds, so a run
// that ended while no tab was open, after it left every window, would read
// live forever; the sync host checks each run it holds as live against this
// answer and asks byIds for any the server no longer holds live
// (useLiveRunsCheck), so the collection itself never shows an ended run as live.
// Each workspace gets an even share of the cap, and `workspaces` names only the
// ones whose live runs fit in it: a workspace holding thousands of stale live
// runs leaves the others checked, rather than every workspace unchecked.
export const liveIds = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { workspaces: [], ids: [], complete: true };
    const teams = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", userId)).collect();
    const all = [`user:${userId}`, ...teams.map((m: any) => `team:${m.team_id}`)];
    const share = Math.floor(LIVE_IDS_MAX / all.length);
    const workspaces: string[] = [];
    const ids: string[] = [];
    for (const workspace of all) {
      const mine: string[] = [];
      for (const status of LIVE_RUN_STATUSES) {
        if (mine.length > share) break;
        const rows = await ctx.db.query("workflow_runs").withIndex("by_workspace_status_updated", (q: any) => q.eq("workspace", workspace).eq("status", status)).take(share + 1 - mine.length);
        for (const r of rows) mine.push(String(r._id));
      }
      if (mine.length > share) continue;
      workspaces.push(workspace);
      ids.push(...mine);
    }
    // `complete`: every workspace is named in full (a client from before `workspaces` named only those trusts no less).
    return { workspaces, ids, complete: workspaces.length === all.length };
  },
});

// Web: list the user's dynamic-workflow runs (run_kind=workflow) for the dashboard.
export const listDynamicRuns = query({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const runs = await ctx.db
      .query("workflow_runs")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .order("desc")
      .take(50);
    // Shared budget: newest runs claim lookups first (runs are already desc).
    const budget = { reads: 300 };
    return await Promise.all(
      runs.filter((r) => r.run_kind === "workflow").map((r) => withAgentSessions(ctx, r, budget))
    );
  },
});

// Look up a run by the runtime's external id (wf_<id>). Used to confirm ingest
// and by the dashboard to resolve a run referenced from a conversation event.
export const getByExternalRun = query({
  args: { api_token: v.string(), external_run_id: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return null;
    const run = await ctx.db
      .query("workflow_runs")
      .withIndex("by_external_run", (q) => q.eq("external_run_id", args.external_run_id))
      .first();
    if (!run || run.user_id !== auth.userId) return null;
    return await withAgentSessions(ctx, run);
  },
});

// Web: same lookup with session auth. The inline Workflow tool card only knows the
// runtime's wf_<id> (parsed from the tool result), not the convex document id.
export const getByExternalRunForUser = query({
  args: { external_run_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const run = await ctx.db
      .query("workflow_runs")
      .withIndex("by_external_run", (q) => q.eq("external_run_id", args.external_run_id))
      .first();
    if (!run || run.user_id !== userId) return null;
    return await withAgentSessions(ctx, run);
  },
});

export const respondToGate = mutation({
  args: {
    id: v.id("workflow_runs"),
    response: v.string(),
    agent_tab: v.optional(v.boolean()), // the recorded route (lib/answerRoute.ts)
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    const run = await ctx.db.get(args.id);
    if (!run || !(await canReadRun(ctx, userId, run))) throw new Error("Not found");
    if (run.status !== "paused") throw new Error("Not paused");
    const now = Date.now();
    // the-line.md L4: the response answers the gate's decision.
    const answered = await answerGateCore(ctx, run, args.response, { kind: "user", id: String(userId), user_id: userId, signed_in: true, ...(args.agent_tab ? { agent_tab: true } : {}) });
    if ("error" in answered) throw new Error(answered.error);

    // Post the human's response as a user message to the primary conversation
    if (run.primary_conversation_id) {
      const primaryConv = await ctx.db.get(run.primary_conversation_id);
      if (primaryConv) {
        await ctx.db.insert("messages", {
          conversation_id: run.primary_conversation_id,
          role: "user",
          content: args.response,
          timestamp: now,
          ...navPromptField({ role: "user", content: args.response }),
        });
        await ctx.db.patch(run.primary_conversation_id, {
          message_count: (primaryConv.message_count || 0) + 1,
          updated_at: now,
          last_message_role: "user",
        });
      }
    }
  },
});

export const respondToGateFromCli = mutation({
  args: { api_token: v.string(), run_id: v.id("workflow_runs"), response: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const run = await ctx.db.get(args.run_id);
    if (!run || !(await canReadRun(ctx, auth.userId, run))) return { error: "Not found" };
    // the-line.md L4: the same answer path as the run panel.
    return answerGateCore(ctx, run, args.response, { kind: "user", id: String(auth.userId), user_id: auth.userId });
  },
});

export const getForDaemon = mutation({
  args: { api_token: v.string(), run_id: v.id("workflow_runs") },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const run = await ctx.db.get(args.run_id);
    // Whoever may resume or cancel the run reads it: `cast workflow resume` checks its station against this graph first.
    if (!run || !(await ownsRun(ctx, auth.userId, run))) return { error: "Not found" };
    if (await runnerLeft(ctx, run)) return { error: RUNNER_LEFT };
    const workflow = run.workflow_id ? await ctx.db.get(run.workflow_id) : null;
    let taskShortId: string | undefined;
    if (run.task_id) {
      const task = await ctx.db.get(run.task_id);
      if (task) taskShortId = task.short_id;
    }
    let planShortId: string | undefined;
    if (run.plan_id) {
      const plan = await ctx.db.get(run.plan_id);
      if (plan) planShortId = plan.short_id;
    }

    // A trial run's gate asks nobody: its card waiting at the gate is what a resumed runner waits on (cli runResume.ts), as a decision is elsewhere.
    const gateCard = run.status === "paused" && run.gate_node_id
      ? ((await ctx.db.query("trial_cards").withIndex("by_run", (q: any) => q.eq("run_id", run._id)).collect()) as any[]).find((c) => c.node_id === run.gate_node_id && c.status === "waiting")?.short_id ?? null
      : null;
    const gateAnswer = run.gate_response && run.gate_decision_id ? answeredOptionLabel(await ctx.db.get(run.gate_decision_id)) : undefined;
    return {
      run: { ...run, task_short_id: taskShortId, ...(await changeWordsOf(ctx, run)), plan_short_id: planShortId, gate_card: gateCard, ...(gateAnswer ? { gate_answer: gateAnswer } : {}), ...((await prUnseen(ctx, run)) ? { pr_unseen: true } : {}) },
      workflow: workflow ? await graphForRunner(ctx, run, { ...(await runWorkflowOf(ctx, run, workflow)), ...(await libraryOfRun(ctx, run)) }) : { name: "workflow", goal: run.goal_override, nodes: [], edges: [] },
    };
  },
});

export const updateProgress = mutation({
  args: {
    api_token: v.string(),
    run_id: v.id("workflow_runs"),
    current_node_id: v.string(),
    // A report about the runner alone (its machine, its graph) names no node: a resumed run waiting for a place at a
    // capped station is not in it yet, and its station starts only once the place is its own.
    node_id: v.optional(v.string()),
    node_status: v.optional(v.union(v.literal("running"), v.literal("completed"), v.literal("failed"))),
    outcome: v.optional(v.string()),
    session_id: v.optional(v.string()),
    run_status: v.optional(v.union(v.literal("running"), v.literal("completed"), v.literal("failed"))),
    fail_reason: v.optional(v.string()),
    // the-line.md L7: a chain step's output head, shown on the run's node.
    result_preview: v.optional(v.string()),

    // LE14: the runner's hash of the graph it executes, sent on its first report.
    graph_hash: v.optional(v.string()),
    // LE14: each station's own hash in that graph (parser.graphNodeHashes).
    graph_nodes: v.optional(v.array(v.object({ id: v.string(), h: v.string() }))),
    // The machine driving the run (runResume.ts) and the session its change came from, sent when a runner takes it.
    runner_device: v.optional(v.string()), subject_conversation_id: v.optional(v.string()), branch: v.optional(v.string()), binds: v.optional(v.boolean()), // binds: lib/anyMachine bindStart
    // What a call node cost (learning-loop.md LL1, LL10).
    cost_usd: v.optional(v.number()),
    // How many times the run has entered the node (its limit is the graph's max_visits).
    visits: v.optional(v.number()),
    free_visit: v.optional(v.boolean()), // a free entry (no visit spent): one asked again in place keeps its clock (stationStay)
    // The run waits on the session its change came from (flows.md FL4); null once it settled.
    waiting_on_session: v.optional(v.union(v.null(), v.object({ node_id: v.string(), conversation_id: v.string(), since: v.number(), note: v.string(), blocked: v.optional(v.boolean()) }))),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const run = await ctx.db.get(args.run_id);
    if (!run || run.user_id !== auth.userId) return { error: "Not found" };
    const over = runOver(run) ?? movedOff(run, args.runner_device);
    if (over) return over;
    const now = Date.now();
    // Nothing the machine of someone who left reports moves the team's run or its task: the run ends here.
    if (await runnerLeft(ctx, run)) {
      await cancelCore(ctx, run, now, RUNNER_LEFT);
      return { ended: { status: "failed", reason: RUNNER_LEFT } };
    }
    // A run its change no longer names, or on a branch that is another change's, is told to stop (changes.md CH7).
    const stop = await reportRefusal(ctx, run, args.branch, now);
    if (stop) {
      await cancelCore(ctx, run, now, stop);
      await settleRunWork(ctx, run, "failed", stop, now);
      return runOver({ status: "failed", fail_reason: stop })!;
    }
    // Its machine could not start it: another one does, and nothing has failed.
    if (args.run_status === "failed" && args.node_id === "start" && (await moveStart(ctx, run, now, { queue: (device) => queueRunOnDaemon(ctx, run.user_id, run._id, { device, now }) }))) return { ok: true };
    if (args.binds) return await bindStart(ctx, run, args.runner_device, now);
    // A runner that loaded another version of its own graph moves the run's pin onto it (lib/runGraph.ts).
    const repin = args.graph_hash ? await repinToReported(ctx, run, args.graph_hash) : {};
    if (args.graph_hash) await recordRoutineRunGraph(ctx, { ...run, ...repin }, args.graph_hash, now);
    const nodeStatuses = [...run.node_statuses];
    const existing = args.node_id && args.node_status ? nodeStatuses.findIndex((n) => n.node_id === args.node_id) : -1;
    const prev = existing >= 0 ? nodeStatuses[existing] : undefined;
    const { entering, asks } = stationStay(prev, args, run); // a new visit starts the clock; an ask in place keeps it
    const nodeEntry = !args.node_id || !args.node_status ? null : {
      node_id: args.node_id,
      status: args.node_status,
      outcome: args.outcome,
      session_id: args.session_id ?? prev?.session_id,
      result_preview: args.result_preview ?? (entering ? undefined : prev?.result_preview),
      ...(args.cost_usd !== undefined || prev?.cost_usd !== undefined ? { cost_usd: (prev?.cost_usd ?? 0) + (args.cost_usd ?? 0) } : {}),
      ...(args.visits !== undefined || prev?.visits !== undefined ? { visits: args.visits ?? prev?.visits } : {}), ...(asks !== undefined ? { asks } : {}),
      started_at: entering ? now : (prev?.started_at ?? now),
      completed_at: args.node_status !== "running" ? now : undefined,
    };

    if (nodeEntry && existing >= 0) {
      nodeStatuses[existing] = nodeEntry;
    } else if (nodeEntry) {
      nodeStatuses.push(nodeEntry);
    }
    const ending = args.run_status === "completed" || args.run_status === "failed" ? args.run_status : null;

    await ctx.db.patch(args.run_id, {
      current_node_id: args.current_node_id,
      node_statuses: ending ? closeRunningStations(nodeStatuses, ending, now) : nodeStatuses,
      // Named only when it moves, so a progress report stays off parked_wake_kind's run recompute (lib/parkedWake.ts).
      ...(args.run_status && args.run_status !== run.status ? { status: args.run_status } : {}),
      fail_reason: args.fail_reason,
      // A runner's first report names the graph it loaded, so a restart a re-pin asked for has happened.
      ...(args.graph_hash ? { graph_hash: args.graph_hash, restart_runner_at: undefined, ...repin } : {}),
      ...(args.graph_nodes?.length ? { graph_nodes: args.graph_nodes } : {}),
      ...(args.runner_device ? { runner_device: args.runner_device } : {}), ...(args.branch ? { branch: args.branch } : {}), ...(args.subject_conversation_id ? { subject_conversation_id: ctx.db.normalizeId("conversations", args.subject_conversation_id) ?? undefined } : {}),
      ...(args.waiting_on_session !== undefined || args.run_status === "completed" || args.run_status === "failed"
        ? { waiting_on_session: args.run_status === "completed" || args.run_status === "failed" ? undefined : (args.waiting_on_session ?? undefined) }
        : {}),
      // A place at a capped station is the run's until it reports another station or ends.
      // The station that asked the last question before a push ended, so nothing of the run is going onto main now (changes.md CH10).
      ...(run.landing_asked_at !== undefined && !run.landing_carried && (ending || args.current_node_id !== run.current_node_id || (args.node_id === run.current_node_id && args.node_status && args.node_status !== "running")) ? { landing_asked_at: undefined } : {}),
      ...(run.station_place && (args.current_node_id !== run.station_place.node_id || args.run_status === "completed" || args.run_status === "failed") ? { station_place: undefined } : {}),
      updated_at: now,
    });

    // The gate went on from its card's answer (an edge's key, or a question back to its presenter): the card is spent (standingCard).
    if (nodeEntry?.status === "completed" && args.outcome !== "failure" && args.node_id === run.gate_node_id && run.gate_decision_id && run.status === "running") await ctx.db.patch(run.gate_decision_id, { gate_routed_at: now });
    // The reviewer station finished: its mechanism answer now counts for the approval status (changeApprovals.mechanismOf).
    if (nodeEntry?.status === "completed" && run.review_verdict?.node_id === args.node_id) await scheduleRunApprovalPost(ctx, run);

    // Link the session conversation to this workflow run
    if (args.session_id) {
      const sessionId = args.session_id;
      const conv = await ctx.db
        .query("conversations")
        .withIndex("by_session_id", (q) => q.eq("session_id", sessionId))
        .first();
      if (conv && conv.user_id === auth.userId) {
        const isFirst = !run.primary_session_id;
        await ctx.db.patch(conv._id, {
          workflow_run_id: args.run_id,
          is_workflow_sub: !isFirst,
          // A station the run started takes the flag of the run (lib/noMemory.ts): the run's primary, else the session that started it.
          ...(startedInRun(conv, run) ? await noMemoryFor(ctx, undefined, run.primary_conversation_id, run.spawner_conversation_id) : {}),
        });
        if (isFirst) {
          await ctx.db.patch(args.run_id, {
            primary_session_id: sessionId,
            updated_at: now,
          });
        }
      }
    }

    // A runner that reports its run over (a signal while it waits at a gate)
    // leaves no open gate behind. The run is already patched past its pause,
    // so the withdraw keeps this report's fail_reason.
    if (args.run_status === "completed" || args.run_status === "failed") await withdrawOpenGate(ctx, { ...run, node_statuses: nodeStatuses, status: args.run_status, fail_reason: args.fail_reason ?? run.fail_reason }, now);
    const endsRun = args.run_status === "completed" || args.run_status === "failed";
    // The landing CI it still had queued is nobody's now (lib/ciClosing.ts).
    if (endsRun) await closeRequestsOfEndedRun(ctx, args.run_id, now);
    // A personal run's end is the only witness of its deploy (lib/runDeploy.ts), recorded apart from this report.
    if (endsRun && run.workspace?.startsWith("user:")) await ctx.scheduler.runAfter(0, internal.runDeploys.record, { run_id: args.run_id });
    if (endsRun || (nodeEntry && args.node_status !== "running")) {
      await stopStationHands(ctx, { ...run, node_statuses: nodeStatuses }, endsRun ? undefined : [args.node_id!]);
    }

    // Sync status to bound task/plan
    if (args.run_status) {
      const planId = (run as any).plan_id;

      await settleRunWork(ctx, { ...run, node_statuses: nodeStatuses }, args.run_status, args.fail_reason, now);
      // A stop exit files the stop and a run its machine killed resumes itself, each in its own transaction (flowStops.ts).
      if (args.run_status === "failed") await followUpFailure(ctx, args.run_id, args.fail_reason);

      if (planId) {
        const planUpdates: Record<string, any> = { updated_at: now };
        if (args.run_status === "completed") {
          const entries = ((await ctx.db.get(planId)) as any)?.entries || [];
          entries.push({ type: "progress", timestamp: now, content: "Workflow run completed" });
          planUpdates.entries = entries;
        }
        await ctx.db.patch(planId, planUpdates);
      }
    }

    // Post progress message to primary conversation
    if (nodeEntry && run.primary_conversation_id && args.node_id !== "start") {
      const primaryConv = await ctx.db.get(run.primary_conversation_id);
      if (primaryConv) {
        const workflow = await runWorkflowOf(ctx, run);
        const nodeInfo = workflow?.nodes?.find((n: any) => n.id === args.node_id);
        const nodeLabel = nodeInfo?.label ?? args.node_id;
        const nodeType = nodeInfo?.type ?? "agent";
        const wfType = args.node_status === "running" ? "node_start"
          : args.node_status === "completed" ? "node_done"
          : "node_failed";
        await ctx.db.insert("messages", {
          conversation_id: run.primary_conversation_id,
          role: "assistant",
          content: JSON.stringify({ __wf: wfType, node_id: args.node_id, node_label: nodeLabel, node_type: nodeType, session_id: args.session_id }),
          subtype: "workflow_event",
          timestamp: now,
        });
        const newCount = (primaryConv.message_count || 0) + 1;
        await ctx.db.patch(run.primary_conversation_id, {
          message_count: newCount,
          updated_at: now,
          last_message_role: "assistant",
          // Mark completed when workflow finishes
          ...(args.run_status === "completed" || args.run_status === "failed" ? { status: "completed" as const } : {}),
        });
      }
    }

    return { ok: true };
  },
});

// Ingest a dynamic-workflow (Anthropic) run from the runtime's on-disk snapshot
// (<session>/workflows/wf_<id>.json). Upserts by external_run_id so the daemon can
// re-post on every snapshot change. run_kind="workflow" distinguishes these from our
// routine/DOT-graph runs, which share this table and the existing run UI.
const INGEST_LIVE_STATUSES = new Set<string>(LIVE_RUN_STATUSES);
export function ingestRunStatus(status: string): "pending" | "running" | "paused" | "completed" | "failed" {
  if (INGEST_LIVE_STATUSES.has(status) || status === "completed") return status as "pending" | "running" | "paused" | "completed";
  return "failed";
}

export const ingestSnapshot = mutation({
  args: ingestSnapshotArgs,
  handler: async (ctx, { graph, ...args }) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const now = Date.now();

    // The runtime's own vocabulary is wider than ours: a stopped run (TaskStop,
    // Esc, its host exiting) snapshots as "killed". Anything we don't know is
    // a run that is OVER, never one that is running, or its bar and the host
    // card's "waiting on the fleet" stay up forever. A stop lands the way
    // cancelCore records one: failed, with the reason.
    const runStatus = ingestRunStatus(args.status);
    const failReason = runStatus === "failed" && args.status !== "failed" ? "Stopped" : undefined;
    const agentStatus = (s: string) =>
      s === "done" ? "completed"
      : s === "error" || s === "failed" ? "failed"
      : s === "running" ? "running"
      : "pending";

    const node_statuses = args.agents.map((a) => {
      const st = agentStatus(a.state) as "pending" | "running" | "completed" | "failed";
      return {
        node_id: a.agent_id,
        status: st,
        // The runtime writes each agent's transcript as agent-<agentId>.jsonl, which the
        // daemon syncs as a conversation with that filename as its session_id.
        session_id: `agent-${a.agent_id}`,
        label: a.label,
        phase: a.phase,
        tokens: a.tokens,
        result_preview: a.result_preview,
        activity: a.last_tool_summary || a.last_tool_name,
        started_at: a.started_at,
        completed_at: st === "completed" || st === "failed"
          ? (a.started_at && a.duration_ms ? a.started_at + a.duration_ms : now)
          : undefined,
      };
    });

    const existing = await ctx.db
      .query("workflow_runs")
      .withIndex("by_external_run", (q) => q.eq("external_run_id", args.external_run_id))
      .first();
    if (existing && existing.user_id !== auth.userId) return { error: "Forbidden" };

    // Link the run to the host session's conversation so it shows inline + in the dash
    let primaryConvId = existing?.primary_conversation_id;
    if (!primaryConvId) {
      const conv = await ctx.db
        .query("conversations")
        .withIndex("by_session_id", (q) => q.eq("session_id", args.session_id))
        .first();
      if (conv && conv.user_id === auth.userId) primaryConvId = conv._id;
    }

    const isTerminal = runStatus === "completed" || runStatus === "failed";

    const fields = {
      run_kind: "workflow" as const,
      external_run_id: args.external_run_id,
      workflow_name: args.workflow_name,
      status: runStatus,
      node_statuses,
      phases: args.phases.map(({ title, detail }) => (detail === undefined ? { title } : { title, detail })),
      total_tokens: args.total_tokens,
      agent_count: args.agent_count ?? args.agents.length,
      project_path: args.project_path,
      primary_session_id: args.session_id,
      primary_conversation_id: primaryConvId,
      // Undefined unsets it, so a stopped run that is resumed sheds the reason.
      fail_reason: failReason,
      updated_at: now,
    };

    let runId: Id<"workflow_runs">;
    if (existing) {
      await ctx.db.patch(existing._id, fields);
      runId = existing._id;
    } else {
      // the-line.md L8: the run lives where its host session lives.
      const hostConv = primaryConvId ? await ctx.db.get(primaryConvId) : null;
      const scope = await runScope(ctx, auth.userId, { conversation: hostConv });
      runId = await ctx.db.insert("workflow_runs", {
        user_id: auth.userId,
        ...fields,
        ...scope,
        created_at: now,
      });
      // Post one inline anchor message so the run shows in its host conversation.
      // The card reads live run state by run_id, so we post once (on creation), not per update.
      if (primaryConvId) {
        const conv = await ctx.db.get(primaryConvId);
        if (conv) {
          await ctx.db.insert("messages", {
            conversation_id: primaryConvId,
            role: "assistant",
            content: JSON.stringify({ __wf: "workflow_run", run_id: runId, external_run_id: args.external_run_id, name: args.workflow_name }),
            subtype: "workflow_event",
            timestamp: now,
          });
          await ctx.db.patch(primaryConvId, {
            message_count: (conv.message_count || 0) + 1,
            updated_at: now,
            last_message_role: "assistant",
          });
        }
      }
    }
    await recordScriptRunGraph(ctx, runId, existing, graph, now);
    // Stamp the host conversation with its current run, the same link the DOT
    // path writes in updateProgress. This is what feeds the inbox row's
    // workflow_run_status enrichment — without it a session running a workflow
    // has no card-level "workflow running" signal at all. The newest live run
    // holds the pointer: a live run claims it when nothing live holds it or
    // it started later than the run that does. A session can run several at
    // once, and letting each progress post claim it rewrote the conversation
    // on every post, which re-pushed the whole inbox list to every client.
    // A terminal snapshot only claims it when nothing is stamped yet, so a
    // finished wave's final re-post can't steal the pointer back from the
    // wave that's running now.
    //
    // The pointer only, never is_workflow_primary: a dynamic run's host is a
    // person's own session that called the Workflow tool mid-conversation, not
    // a log the line opened for the run (those are born with the flag, in
    // create/createFromCli, with a wf-<runId> session_id). The flag says "this
    // session IS the run's log", and claiming it for a real session took its
    // composer away for a RunLogEndedBar the moment the run ended, hid its card
    // from the inbox with the task run logs, and barred it from hosting a
    // decision discussion.
    if (primaryConvId) {
      const conv = await ctx.db.get(primaryConvId);
      if (conv && conv.workflow_run_id !== runId) {
        const held = conv.workflow_run_id ? await ctx.db.get(conv.workflow_run_id) : null;
        const heldLive = !!held && held.status !== "completed" && held.status !== "failed";
        const claims = isTerminal
          ? !conv.workflow_run_id
          : !heldLive || (held.created_at ?? 0) < (existing?.created_at ?? now);
        if (claims) await ctx.db.patch(primaryConvId, { workflow_run_id: runId });
      }
    }
    return { ok: true, run_id: runId };
  },
});

export const setPrimarySession = mutation({
  args: {
    api_token: v.string(),
    run_id: v.id("workflow_runs"),
    primary_session_id: v.string(),
    tmux_session: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const run = await ctx.db.get(args.run_id);
    if (!run || run.user_id !== auth.userId) return { error: "Not found" };
    await ctx.db.patch(args.run_id, {
      primary_session_id: args.primary_session_id,
      tmux_session: args.tmux_session,
      updated_at: Date.now(),
    });
    return { ok: true };
  },
});

// the-line.md L4: a gate is a decision. See pauseAtGateCore.
// Repair: a paused run whose gate asked nobody (its ask failed) is asked
// again from the prompt and choices the run stored. The runner waiting on it
// picks the answer up through poll-gate as usual.
export const reaskGate = internalMutation({
  args: { run_id: v.id("workflow_runs") },
  handler: async (ctx, args) => {
    const run: any = await ctx.db.get(args.run_id);
    if (!run || run.status !== "paused" || run.gate_decision_id || !run.gate_prompt) return { error: "not a paused run with an unasked gate" };
    return pauseAtGateCore(ctx, { userId: run.user_id }, {
      run_id: args.run_id,
      node_id: run.gate_node_id ?? run.current_node_id,
      prompt: run.gate_prompt,
      choices: run.gate_choices ?? [],
    });
  },
});

export const pauseAtGate = mutation({
  args: {
    api_token: v.string(),
    run_id: v.id("workflow_runs"),
    node_id: v.string(),
    prompt: v.string(),
    choices: v.array(v.object({ key: v.string(), label: v.string(), description: v.optional(v.string()), target: v.string() })),
    doc_md: v.optional(v.string()),
    category: v.optional(v.string()),
    stack: v.optional(v.string()),
    card: v.optional(v.any()),
    /** The proposal gate's card (shared/contracts/proposalCard): a trial card carries it; the decision rail does not read it yet. */
    proposal: v.optional(v.any()),
    /** The judge route's card (shared/contracts/judgeFix) for the project's reviewer: a trial card carries it; the decision rail does not read it yet. */
    judge_fix: v.optional(v.any()),
    /** The session of the station the gate names (`asker=`): the gate takes the card it posted, and asks nothing of its own. */
    asker_session_id: v.optional(v.string()),
    /** The station the gate names (`asker=`), sent even before it ran: a gate with a presenter never asks a question of its own. */
    asker: v.optional(v.string()),
    /** What stopped the run since a gate was last answered (a conflict, a review's findings, a refused approval): a re-asked card names it. */
    reask_since: v.optional(v.array(v.string())),
    /** The commit the card shows, which its Ship covers (lib/shipCover.ts). A runner from before it sends none. */
    head_sha: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const { api_token: _t, ...rest } = args;
    if (await runnerLeft(ctx, await ctx.db.get(args.run_id))) return { error: RUNNER_LEFT };
    return pauseAtGateCore(ctx, auth, rest);
  },
});

export const pollGateResponse = mutation({
  args: {
    api_token: v.string(),
    run_id: v.id("workflow_runs"),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const run = await ctx.db.get(args.run_id);
    if (!run || run.user_id !== auth.userId) return { error: "Not found" };

    // A key picked with no note still carries its option's words to the next hand (runResume withOptionWords).
    const answer = run.gate_response && run.gate_decision_id ? answeredOptionLabel(await ctx.db.get(run.gate_decision_id)) : undefined;
    const first = await roundFirstOf(ctx, run);
    return {
      status: run.status,
      gate_response: run.gate_response ?? null,
      ...(first ? { round_first: first } : {}),
      ...(answer ? { gate_answer: answer } : {}),
      ...(run.status === "failed" && run.fail_reason === GATE_PRESENT_AGAIN ? { present_again: true } : {}),
    };
  },
});

// The live runs a machine drives (runner_device), for its daemon's sweep:
// one whose runner is gone there is resumed where it stands (cli runResume.ts).
/**
 * A place at a station that takes only so many runs at once (the line
 * profile's caps.stations). The runner asks before the station starts, and a
 * run refused waits outside it, the station's clock not started: Eval proofs
 * queued for the eval host's slots inside Eval's clock, and ct-68695 was killed
 * an hour in with 91 of 95 cases drawn (2026-10-29). Counted over the
 * workspace's running runs holding a place there, in one transaction, so two
 * runners asking together never both take the last one. A run that already
 * holds the place (its runner resumed it) keeps it.
 */
export const admitToStation = mutation({
  args: { api_token: v.string(), run_id: v.id("workflow_runs"), node_id: v.string(), cap: v.number() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const run = await ctx.db.get(args.run_id);
    if (!run || run.user_id !== auth.userId) return { error: "Not found" };
    if (run.station_place?.node_id === args.node_id || !run.workspace) return { admitted: true };
    // Only the runs holding a place there: the workspace's running runs are thousands, parked at a queue for weeks.
    const inside = (await ctx.db.query("workflow_runs")
      .withIndex("by_workspace_status_place", (q) => q.eq("workspace", run.workspace!).eq("status", "running").eq("station_place.node_id", args.node_id))
      .take(Math.max(0, Math.ceil(args.cap)))).length;
    if (inside >= args.cap) return { admitted: false, inside, cap: args.cap };
    await ctx.db.patch(run._id, { station_place: { node_id: args.node_id, at: Date.now() } });
    return { admitted: true, inside: inside + 1, cap: args.cap };
  },
});

/** Rows runsAtStations reads at most, across every station it is asked for; past them the answer says it is not whole. */
export const STATION_RUNS_MAX = 2000;
/** About as many bytes as runsAtStations reads before it stops: a run row carries its node_statuses, and a query may
 *  read only so much (Union's live flow view failed at 100 MB on Nov 22). */
export const STATION_BYTES_MAX = 24 * 1024 * 1024;

/** A run row's rough size: its node_statuses' result previews dominate it. */
const rowBytes = (r: any): number => 1024 + (r.node_statuses ?? []).reduce((n: number, s: any) => n + 256 + (s?.result_preview?.length ?? 0) + (s?.error?.length ?? 0), 0);

/** The result a station last reported on a run, or null. */
function lastResult(statuses: any[], node: string): string | null {
  for (let i = statuses.length - 1; i >= 0; i--) if (statuses[i]?.node_id === node) return statuses[i].result_preview ?? null;
  return null;
}

/**
 * Every running run of one flow standing at the named stations, as compact rows: a line's own queue reads them to
 * see all the runs that wait beside it and the ones it waits on. Union's onefix Queue read `cast workflow runs`,
 * whose 200 most recently updated rows dropped the runs that had waited longest, so those were never let in
 * (Nov 20, 2026, about 400 of 600 waiting). Each station is one index range (by_workspace_status_node); the read
 * stops at STATION_RUNS_MAX rows or STATION_BYTES_MAX bytes and then says it is `truncated`. A station's result
 * rides along only where it is asked for.
 */
export async function runsAtStations(ctx: Ctx, workspace: string, args: { workflow_name: string; stations: string[]; results?: string[]; tasks?: boolean }) {
  const results = [...new Set(args.results ?? [])];
  const names = new Map<string, string | undefined>();
  const nameOf = async (r: Doc<"workflow_runs">): Promise<string | undefined> => {
    if (r.workflow_name || !r.workflow_id) return r.workflow_name;
    const id = String(r.workflow_id);
    if (!names.has(id)) names.set(id, ((await ctx.db.get(r.workflow_id)) as any)?.name);
    return names.get(id);
  };
  const runs = [];
  let read = 0;
  let bytes = 0;
  let truncated = false;
  stations: for (const station of [...new Set(args.stations)]) {
    const range = ctx.db.query("workflow_runs")
      .withIndex("by_workspace_status_node", (q: any) => q.eq("workspace", workspace).eq("status", "running").eq("current_node_id", station));
    for await (const r of range as AsyncIterable<Doc<"workflow_runs">>) {
      if (read >= STATION_RUNS_MAX || bytes >= STATION_BYTES_MAX) { truncated = true; break stations; }
      read++;
      bytes += rowBytes(r);
      if ((await nameOf(r)) !== args.workflow_name) continue;
      const task = args.tasks && r.task_id ? await ctx.db.get(r.task_id) : null;
      runs.push({
        _id: r._id,
        task_id: r.task_id ?? null,
        ...(args.tasks ? { task_short_id: task && (await resolveWorkspaceKey(ctx, task)) === workspace ? (task as any).short_id ?? null : null, change_short_id: (await changeWordsOf(ctx, r)).change_short_id ?? null } : {}),
        ...(r.change_id ? { change_id: r.change_id } : {}),
        current_node_id: station,
        runner_device: r.runner_device ?? null,
        created_at: r.created_at,
        updated_at: r.updated_at,
        results: Object.fromEntries(results.map((node) => [node, lastResult(r.node_statuses ?? [], node)])),
      });
    }
  }
  return { runs, truncated };
}

/** `cast flow runs <flow> --at <stations>`: runsAtStations for a member of the team. */
export const listRunsAtStations = query({
  args: {
    api_token: v.string(),
    team_id: v.id("teams"),
    workflow_name: v.string(),
    stations: v.array(v.string()),
    results: v.optional(v.array(v.string())),
    tasks: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const db = await createDataContext(ctx, { userId: auth.userId, workspace: "team", team_id: args.team_id });
    const { api_token: _t, team_id: _team, ...rest } = args;
    return runsAtStations(ctx, db.workspaceKey, rest);
  },
});

export const liveRunsForDevice = mutation({
  args: { api_token: v.string(), device: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const runs = [];
    for (const status of ["running", "paused"] as const) {
      const rows = await ctx.db.query("workflow_runs")
        .withIndex("by_runner_device_status", (q) => q.eq("runner_device", args.device).eq("status", status))
        .take(100);
      runs.push(...rows.filter((r) => r.user_id === auth.userId).map((r) => ({ run_id: r._id, status: r.status, current_node_id: r.current_node_id ?? null, updated_at: r.updated_at, restart_at: r.restart_runner_at ?? null, attempt: r.visits_reset_at ?? r.created_at })));
    }
    await tellOwed(ctx, auth.userId, Date.now());
    await startWaitingRuns(ctx, auth.userId, Date.now());
    return { runs, failed: await failStrandedPendingRuns(ctx, auth.userId, Date.now()) };
  },
});

// The machine that starts a run must keep a worktree holding the change's branch, so the run goes on from another (lib/runChange).
export const moveBranch = mutation({
  args: { api_token: v.string(), run_id: v.id("workflow_runs"), runner_device: v.optional(v.string()), branch: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const run = await ctx.db.get(args.run_id);
    if (!run || run.user_id !== auth.userId) return { error: "Not found" };
    if (movedOff(run, args.runner_device)) return { error: "the run moved to another machine" };
    const refused = await moveRunBranch(ctx, run, args.branch, Date.now());
    return refused ? { error: refused } : { ok: true };
  },
});

// The machine that took a pending run is still making its worktree. It leaves the row's updated_at alone, which says when
// the machine took the run. Asked by the run's owner, like every report of its machine; one the run moved off keeps it no longer.
export const reportPreparing = mutation({
  args: { api_token: v.string(), run_id: v.id("workflow_runs"), runner_device: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const run = await ctx.db.get(args.run_id);
    if (!run || run.user_id !== auth.userId) return { error: "Not found" };
    const moved = movedOff(run, args.runner_device);
    if (moved) return moved;
    if (run.status === "pending") await ctx.db.patch(run._id, { preparing_at: Date.now() });
    return { ok: true };
  },
});

/** Runs made while no machine had room, oldest first: each starts where there is some now, or fails once it waited too long. */
async function startWaitingRuns(ctx: Ctx & WithScheduler, userId: Id<"users">, now: number): Promise<void> {
  const waiting = (await ctx.db.query("workflow_runs").withIndex("by_user_status", (q: any) => q.eq("user_id", userId).eq("status", "pending")).take(200))
    .filter((r: any) => r.anywhere?.waiting).sort((a: any, b: any) => a.anywhere.waiting - b.anywhere.waiting);
  // A later run that asks for the same as one just left waiting would find the same, so it is not looked at.
  const full = new Set<string>();
  for (const run of waiting) {
    const ask = JSON.stringify([run.team_id, run.anywhere.origin, run.anywhere.needs]);
    const left = await runnerLeft(ctx, run);
    if (!left && full.has(ask)) continue;
    if (!left && (await placeWaiting(ctx, run, now, (device) => queueRunOnDaemon(ctx, run.user_id, run._id, { device, now })))) continue;
    if (left || now - run.anywhere.waiting >= ROOM_WAIT_MS) {
      await cancelCore(ctx, run, now, left ? RUNNER_LEFT : `No machine had room for it in ${ROOM_WAIT_MS / 3_600_000} hours`);
      await scheduleFailedTell(ctx, run._id, now);
      await ctx.scheduler.runAfter(0, internal.owedChanges.note, { run_id: run._id, at: now });
      continue;
    }
    full.add(ask);
  }
}

// A pending run is waiting for a machine to start it. Once a daemon has taken
// its run_workflow command, a runner claims it once the run's worktree stands,
// which may wait its turn there and says so meanwhile (reportPreparing). One
// whose machine fell silent (strandedPending) has no runner and never will
// (its pane died before the runner claimed it, or a second launch of the same
// command killed the first). Left alone it sat pending for hours: off the
// Failed list, holding a live-run slot. It fails here, named, as its machine's
// death, which resumes it (machineDeaths.ts). A run no machine has taken yet
// (offline) stays pending.
export async function failStrandedPendingRuns(ctx: Ctx & WithScheduler, userId: Id<"users">, now: number): Promise<string[]> {
  const pending = await ctx.db.query("workflow_runs").withIndex("by_user_status", (q: any) => q.eq("user_id", userId).eq("status", "pending")).take(200);
  const left = new Set<string>();
  for (const run of pending) if (!(await runnerLeft(ctx, run)) && (await leaveUntaken(ctx, run, now, (device) => queueRunOnDaemon(ctx, run.user_id, run._id, { device, now })))) left.add(run._id);
  const stale = pending.filter((r: any) => !left.has(r._id) && !r.anywhere?.waiting && strandedPending(r, r.updated_at, now));
  const failed: string[] = [];
  for (const run of stale) {
    if (!(await runnerLeft(ctx, run)) && (await moveStart(ctx, run, now, { silent: true, queue: (device) => queueRunOnDaemon(ctx, run.user_id, run._id, { device, now }) }))) continue;
    // The run's command is queued with the run, so it executed after the run was created, or after the resume that
    // put it back to pending as a new attempt (resumeRunAt): a command its first launch took does not count again.
    const commands = await runWorkflowCommandsSince(ctx, run, run.visits_reset_at ?? run.created_at);
    if (!commands.length) continue;
    // A command can wait minutes for its daemon, and the machine's time starts when the daemon takes it.
    const since = Math.max(run.updated_at, ...commands.map((c) => c.executed_at));
    if (!strandedPending(run, since, now)) continue;
    const ago = (at: number) => `${Math.round((now - at) / 60_000)} minutes ago`;
    const heard = run.preparing_at && run.preparing_at >= since ? `, was last heard from ${ago(run.preparing_at)}` : "";
    await cancelCore(ctx, run, now, `No runner started it: a machine took the run ${ago(since)}${heard} and nothing claimed it. Rerun it.`);
    await ctx.scheduler.runAfter(0, internal.machineDeaths.noteMachineDeath, { run_id: run._id });
    await scheduleFailedTell(ctx, run._id, now);
    await ctx.scheduler.runAfter(0, internal.owedChanges.note, { run_id: run._id, at: now });
    failed.push(String(run._id));
  }
  return failed;
}

// A run whose runner died continues where it stands (cli runResume.ts): its
// machine's daemon runs `cast workflow run-daemon`, which resumes a mid-run
// row, keeping every station's work and every gate's answer. The run's owner
// asks, like cancel.
export async function resumeRunCore(ctx: Ctx, userId: Id<"users">, runId: Id<"workflow_runs">): Promise<{ ok: true }> {
  const run = await ctx.db.get(runId);
  if (!run || !(await canReadRun(ctx, userId, run))) throw new ConvexError("Run not found");
  if (!(await canCancelRun(ctx, userId, run))) throw new ConvexError("Only the run's owner can resume it");
  if (run.status !== "running" && run.status !== "paused") throw new ConvexError(`The run is ${run.status}: nothing to resume`);
  const now = Date.now();
  await queueRunOnDaemon(ctx, run.user_id, run._id, { device: await runMachine(ctx, run), now, existingRun: true });
  await ctx.db.patch(run._id, { resume_requested_at: now, updated_at: now });
  return { ok: true };
}
/**
 * A run goes back to `node` and its machine's daemon drives it from there, keeping what it made. Nothing it asked
 * stays on the row (except an answer it already went on from, gateKeptOn), nor what its last cancel said, nor its graph's clearance to land (merge_cleared), a problem its failure blocked is unblocked, and `fresh_branch` has the machine read the line's
 * graph as it is now. A decision the run waited on is the caller's to settle after, once the run no longer waits on it.
 * A run no runner took past its start made nothing to keep, and no runner continues it (runStart.ts): it goes back to
 * pending, as a new run is, a new attempt its machine starts from the top. `from_start` says it did.
 */
export async function resumeRunAt(ctx: Ctx, _by: Id<"users">, run: Doc<"workflow_runs">, node: string, now: number, opts: { newAttempt?: boolean } = {}): Promise<{ from_start: boolean }> {
  const machine = await resumeRunMachine(ctx, run, !isLiveRunStatus(run.status));
  const fromStart = !tookPastStart(run);
  const at = fromStart ? { status: "pending" as const, current_node_id: undefined } : { status: "running" as const, current_node_id: node };
  // A station the run stood at when its runner stopped reads running until a runner reports it again; one the run no
  // longer goes on from never will, so it goes back to pending (ct-97276: Hold read running beside the resumed Guard).
  const node_statuses = (run.node_statuses ?? []).map((n) => (n.status === "running" && (fromStart || n.node_id !== node) ? { ...n, status: "pending" as const, started_at: undefined, activity: undefined } : n));
  const gate = (await gateKeptOn(ctx, run, node)) ?? { gate_node_id: undefined, gate_prompt: undefined, gate_choices: undefined, gate_response: undefined, gate_decision_id: undefined };
  await ctx.db.patch(run._id, { ...at, node_statuses, fail_reason: undefined, fresh_branch: true, ...gate, resume_queued: undefined, cancel_then: undefined, merge_cleared: undefined, ...markKept(run, now), ...(opts.newAttempt || fromStart ? { visits_reset_at: now } : {}), updated_at: now });
  const task = run.task_id ? await ctx.db.get(run.task_id) : null;
  if (task?.execution_status === "blocked") await patchTask(ctx, task, { execution_status: undefined, execution_concerns: undefined });
  // The machine's daemon takes commands for its own account: the run's, whoever asked for the resume.
  await queueRunOnDaemon(ctx, run.user_id, run._id, { device: machine, now, existingRun: true });
  return { from_start: fromStart };
}

/**
 * `cast workflow reask`: the decision a run put to a person is asked again by the stations as they are now. The run
 * waits at a gate, or it failed while standing at one (its question went with it). It picks up at `at`, else at the
 * station that asks the gate (`asker`, read from the graph by the CLI, which also stops the old runner), else at the
 * gate itself; the old decision is withdrawn once the run no longer waits on it, so it reads as replaced and the
 * withdrawal cannot fail the run. A trial run is asked again under its budget (lineTrial.rerunCore). The owner asks.
 */
export async function reaskRunCore(ctx: Ctx, userId: Id<"users">, runId: Id<"workflow_runs">, opts: { at?: string; asker?: string; check?: boolean } = {}, now = Date.now()) {
  const run = await ctx.db.get(runId);
  if (!run || !(await canReadRun(ctx, userId, run))) throw new ConvexError("Run not found");
  if (!(await ownsRun(ctx, userId, run))) throw new ConvexError("Only the run's owner asks its decision again");
  const task = run.task_id ? await ctx.db.get(run.task_id) : null;
  const closed = await goesOnRefusal(ctx, run, task, opts.at?.trim() || opts.asker?.trim() || run.gate_node_id || run.current_node_id);
  if (closed) throw new ConvexError(`${closed}: a closed ${run.change_id ? "change" : "problem"} is not asked again`);
  if (task && (await trialProjectOf(ctx, task))) throw new ConvexError(`${task.short_id} is a trial problem: cast flow trial rerun ${task.short_id} --reask asks it again under the trial's budget`);
  const wf = await runWorkflowOf(ctx, run);
  const gates: Array<{ id?: string; asker?: string }> = ((wf as any)?.nodes ?? []).filter((n: { type?: string }) => n.type === "human");
  // A failed run stood at its gate when it ended at the gate itself, or at the station that presents it (its asker=):
  // a presenter that parked or was cancelled before posting the card leaves the run there, its question never asked.
  const failedAt = run.status === "failed" && run.current_node_id
    ? gates.find((n) => n.id === run.current_node_id) ?? gates.find((n) => n.asker === run.current_node_id)
    : undefined;
  const gate = run.status === "paused" ? run.gate_node_id : failedAt?.id;
  if (!gate) throw new ConvexError(`The run is ${run.status}${run.current_node_id ? ` at ${run.current_node_id}` : ""}: it is not waiting on a decision, and did not end at one`);
  await resumeRunMachine(ctx, run, Boolean(failedAt), true);
  const asked = run.gate_decision_id ? await ctx.db.get(run.gate_decision_id) : null;
  const node = opts.at?.trim() || opts.asker?.trim() || (failedAt ? run.current_node_id! : gate);
  // `check`: every refusal above, and nothing written, so the CLI stops the old runner only for a run that will move.
  if (opts.check) return { run_id: run._id, task: task?.short_id ?? null, resumed_at: node, replaced: null as string | null };
  await resumeRunAt(ctx, userId, run, node, now);
  if (asked?.status === "pending") await withdrawCore(ctx, asked as any, now);
  return { run_id: run._id, task: task?.short_id ?? null, resumed_at: node, replaced: asked?.status === "pending" ? asked.short_id ?? null : null };
}

export const reaskFromCli = mutation({
  args: { api_token: v.string(), run_id: v.id("workflow_runs"), at: v.optional(v.string()), asker: v.optional(v.string()), check: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    return reaskRunCore(ctx, auth.userId, args.run_id, { at: args.at, asker: args.asker, check: args.check });
  },
});

// "Rebase and land": an approved fix whose landing step refused it because the default branch moved on. The run picks
// up at the line's Rebase station on its own machine, keeping its Ship answer and its worktree (the checkpoint's
// context): the branch goes onto the default branch as the remote has it, the project's check runs on the result, and
// Ship lands it; a conflict or a red check sends it back to the builder, as on any run. `fresh_branch` makes the daemon
// read the line's graph file again, so a run from before the Rebase station existed gets it. The run's owner asks.
export async function landAgainCore(ctx: Ctx, userId: Id<"users">, runId: Id<"workflow_runs">): Promise<{ ok: true }> {
  const run = await ctx.db.get(runId);
  if (!run || !(await canReadRun(ctx, userId, run))) throw new ConvexError("Run not found");
  if (!(await canCancelRun(ctx, userId, run))) throw new ConvexError("Only the run's owner can land it");
  const refused = landAgainRefusal(run as any);
  if (refused) throw new ConvexError(refused);
  // A task may be closed by now with its approved fix still to land, as before changes; a closed change lands nothing.
  const closed = await goesOnRefusal(ctx, run, null, "rebase");
  if (closed) throw new ConvexError(`${closed}: a closed change is not landed`);
  // The line the run's machine resumes on must have the Rebase station, or the runner refuses and the run stalls.
  const wf = await runWorkflowOf(ctx, run);
  if (!((wf as any)?.nodes ?? []).some((n: { id?: string }) => n.id === "rebase")) throw new ConvexError("Its line has no Rebase step");
  const device = await runMachine(ctx, run);
  if (!device) throw new ConvexError("The machine that built the fix is not known");
  const now = Date.now();
  await ctx.db.patch(run._id, { status: "running", current_node_id: "rebase", fail_reason: undefined, fresh_branch: true, merge_cleared: undefined, ...markKept(run, now), resume_requested_at: now, updated_at: now });
  await queueRunOnDaemon(ctx, run.user_id, run._id, { device, now, existingRun: true });
  return { ok: true };
}

export const cancel = mutation({
  args: { id: v.id("workflow_runs") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    await cancelRunByPerson(ctx, userId, args.id);
  },
});

// `cast workflow cancel <ct-N|run>` through /cli/workflow-runs/cancel: the
// same stop a person makes from the run's page.
// The stop names the session that ran it and the reason it gave, so a week's cancels can be told apart (superseded,
// stuck, a wrong start) from the run alone (ct-114124): nearly every cancel is an agent's, never a person's button.
export const cancelFromCli = mutation({
  args: { api_token: v.string(), run_id: v.id("workflow_runs"), from_session: v.optional(v.string()), reason: v.optional(v.string()), then: v.optional(v.union(v.literal("requeue"), v.literal("replaced"))) },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Unauthorized");
    const run = await ctx.db.get(args.run_id);
    const was = run?.status;
    const by = args.from_session ? await findConversationByAnyRef(ctx, args.from_session, auth.userId).catch(() => null) : null;
    const who = by?.short_id ? ` (session ${by.short_id})` : "";
    const why = args.reason?.trim().slice(0, 300);
    await cancelRunByPerson(ctx, auth.userId, args.run_id, Date.now(), `Cancelled by user${who}${why ? `: ${why}` : ""}`, args.then ?? (args.from_session ? "unsaid" : "person"));
    return { run_id: args.run_id, was, cancelled: !!run && !runOver(run) };
  },
});

/** A person stops a run: it ends naming them (or in `said`), and its task says so, as when a run fails, instead of
 *  reading in progress with nothing running and nothing to restart it. */
export async function cancelRunByPerson(ctx: Ctx, userId: Id<"users">, runId: Id<"workflow_runs">, now = Date.now(), said?: string, then: CancelThen = "person"): Promise<void> {
  const run = await ctx.db.get(runId);
  if (!run || !(await canReadRun(ctx, userId, run))) throw new Error("Not found");
  if (!(await canCancelRun(ctx, userId, run))) throw new Error("Unauthorized: not your run");
  const live = !runOver(run), name = (await ctx.db.get(userId))?.name;
  const reason = said ?? (name ? `Cancelled by user (${name})` : "Cancelled by user");
  await cancelCore(ctx, run, now, reason);
  if (!live) return;
  await ctx.db.patch(run._id, { cancel_then: then });
  await settleRunWork(ctx, run, "failed", reason, now);
  // A session's cancel leaves the change owed (owedChanges.ts note); a person's own stop stands, and ends what was owed.
  await (ctx as Ctx & WithScheduler).scheduler.runAfter(0, internal.owedChanges.note, { run_id: run._id, at: now });
}

// ── the-line.md L8: the one run list ─────────────────────────────────────────

type ListRunsArgs = { team_id?: Id<"teams">; task_id?: string; change_id?: string; plan_id?: string; run_id?: string; status?: string; limit?: number; slim?: boolean };

async function findByRef(ctx: Ctx, table: "tasks" | "plans", ref: string): Promise<any | null> {
  const byShort = await ctx.db.query(table).withIndex("by_short_id", (q: any) => q.eq("short_id", ref)).first();
  if (byShort) return byShort;
  const id = ctx.db.normalizeId(table, ref);
  return id ? await ctx.db.get(id) : null;
}

// The one list for the web feeder, the scope feed and the task page. Reads
// go through the data context: the viewer's workspace key is resolved by
// createDataContext (team membership is required for a team key), and every
// row is one equality against it. With task_id or plan_id the rows come off
// that item's index, still filtered by the key, so a teammate who can read
// the task can read its run and a stranger reads nothing. Rows minted
// before the backfill (no stored key) resolve personal to their owner.
export async function listRunsCore(ctx: Ctx, userId: Id<"users">, args: ListRunsArgs) {
  const db = await createDataContext(ctx, args.team_id
    ? { userId, workspace: "team", team_id: args.team_id }
    : { userId, workspace: "personal" });
  const key = db.workspaceKey;
  const limit = Math.max(1, Math.min(args.limit ?? 50, 200));

  let rows: any[] = [];
  if (args.run_id) {
    const id = ctx.db.normalizeId("workflow_runs", args.run_id);
    const run = id ? await ctx.db.get(id) : null;
    if (run && (await canReadRun(ctx, userId, run))) rows.push(run);
  } else if (args.change_id) {
    const change = await requireChange(ctx, userId, args.change_id).catch(() => null);
    const all = change ? await ctx.db.query("workflow_runs").withIndex("by_change", (q: any) => q.eq("change_id", change._id)).order("desc").take(limit * 4) : [];
    for (const r of all) if (await canReadRun(ctx, userId, r)) rows.push(r);
  } else if (args.task_id || args.plan_id) {
    const item = args.task_id ? await findByRef(ctx, "tasks", args.task_id) : await findByRef(ctx, "plans", args.plan_id!);
    if (!item) return [];
    const allowed = args.task_id ? await canAccessTask(ctx, userId, item) : await canAccessPlan(ctx, userId, item);
    if (!allowed) return [];
    const all = args.task_id
      ? await ctx.db.query("workflow_runs").withIndex("by_task", (q: any) => q.eq("task_id", item._id)).order("desc").take(limit * 4)
      : await ctx.db.query("workflow_runs").withIndex("by_plan", (q: any) => q.eq("plan_id", item._id)).order("desc").take(limit * 4);
    for (const r of all) if (await canReadRun(ctx, userId, r)) rows.push(r);
  } else {
    rows = await (args.status
      ? ctx.db.query("workflow_runs").withIndex("by_workspace_status_updated", (q: any) => q.eq("workspace", key).eq("status", args.status))
      : ctx.db.query("workflow_runs").withIndex("by_workspace_updated", (q: any) => q.eq("workspace", key)))
      .order("desc")
      .take(limit * 2);
    if (!args.team_id) {
      // Legacy rows (no stored key yet) ride the owner index, same as the
      // scoped tables' chokepoint does until the backfill retires it.
      const seen = new Set(rows.map((r) => String(r._id)));
      const legacy = await ctx.db
        .query("workflow_runs")
        .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
        .order("desc")
        .take(limit * 2);
      for (const r of legacy) {
        if (seen.has(String(r._id)) || (typeof r.workspace === "string" && r.workspace)) continue;
        rows.push(r);
      }
    }
  }
  const out = rows.filter((r) => !args.status || r.status === args.status);
  out.sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));

  const reads = newRunReads();
  const links = linkReaderFor(ctx, userId);
  // Node sessions ride every feed (see listForWorkflow); the budget keeps a
  // 200 run page bounded, newest runs claiming lookups first.
  const budget = { reads: 300 };
  const shaped = [];
  // `slim` (the CLI's list) leaves the station sessions out: each carries its
  // report and handoff, and 200 runs of them outgrew the call's time limit.
  for (const run of out.slice(0, limit)) shaped.push(await enrichRun(ctx, args.slim ? run : await withAgentSessions(ctx, run, budget), links, reads));
  return shaped;
}

// The option an answered gate decision chose, in its own words. On a line card
// those words are the instruction its card wrote ("Revise it first: find why it
// goes silent on garbled calls"), which the bare key in gate_response lacks.
export function answeredOptionLabel(decision: any): string | undefined {
  return decision?.status === "answered" && typeof decision.answer_index === "number" ? decision.options?.[decision.answer_index]?.label : undefined;
}

// The one shape every run feed hands the web store (the-line.md L10): the
// list and the single run query agree, so a store row replaced by either
// keeps its task, workflow, node label and gate decision chips.
/** What a feed of runs has read already: each workflows row and the graph each pinned version runs, and the
 *  supersession reads (versions, lines, graphs), shared by every run of the feed. */
export type RunReads = { workflows: Map<string, any>; line: LineMemo };
export const newRunReads = (): RunReads => ({ workflows: new Map(), line: newLineMemo() });

/** The graph a run executes, read once per workflow and per version a feed's runs pinned. */
export async function feedWorkflowOf(ctx: Ctx, run: any, reads: RunReads): Promise<any> {
  if (!run.workflow_id) return null;
  const workflows = reads.workflows;
  const wid = String(run.workflow_id);
  if (!workflows.has(wid)) workflows.set(wid, await ctx.db.get(run.workflow_id));
  const at = `${wid}@${run.flow_versions?.[0]?.version_id ?? run.graph_version_id ?? ""}`;
  if (!workflows.has(at)) workflows.set(at, await runWorkflowOf(ctx, run, workflows.get(wid), reads.line.graph));
  return workflows.get(at);
}

/** `links`: whoever the row is read for. The task and plan are named only when they may read them. */
export async function enrichRun(ctx: Ctx, run: any, links: LinkReader, reads: RunReads = newRunReads()) {
  const workflow = await feedWorkflowOf(ctx, run, reads);
  const node = workflow?.nodes?.find((n: any) => n.id === run.current_node_id);
  const task = run.task_id ? await ctx.db.get(run.task_id) : null;
  const named = (await links.may("tasks", task)) ? (task as any) : null;
  const plan = await links.row("plans", run.plan_id);
  const decision = run.gate_decision_id ? await ctx.db.get(run.gate_decision_id) : null;
  return {
    ...run,
    task_short_id: named?.short_id,
    // A carrier's title is its change's, which may be read by fewer than the run is: changeWordsOf says it where it may.
    task_title: named?.carrier_of ? undefined : named?.title,
    ...(await changeWordsOf(ctx, run)),
    // Where the task started (the session it was filed from), so every view of the run can step back to it. Only the
    // id: whoever reads the run may not read that session, so its title comes from the viewer's own store.
    task_origin_conversation_id: named?.created_from_conversation ?? undefined,
    plan_short_id: plan?.short_id,
    workflow_name: run.workflow_name ?? workflow?.name,
    workflow_slug: workflow?.slug,
    // Whether the run carries a session's change (its flow takes a branch and lands it), whichever feed brought the
    // row: the session's Ship control reads its change runs by this.
    takes_change: sourceTakesSessionChange(workflow?.source),
    // What a person reads as the flow's name, read from its workflow row; `workflow_name` stays the key.
    workflow_label: workflow?.label,
    current_node_label: node?.label ?? run.node_statuses?.find((n: any) => n.node_id === run.current_node_id)?.label ?? run.current_node_id,
    gate_decision_short_id: decision?.short_id,
    gate_decision_status: decision?.status,
    // What the last gate was answered with, in the option's own words, and
    // what its card says the run cost (LE16 run report, LE14 versions).
    gate_answer: answeredOptionLabel(decision),
    // How a line run ended (LE16): shipped, dropped, dissolved or parked,
    // so a project reading its runs never re-derives it from station ids.
    line_outcome: lineRunOutcome(run)?.kind,
    // Billed money and the subscription sessions' list price, two kinds never added (changeCard costParts).
    ...(typeof decision?.card?.cost?.usd === "number" ? (({ billed_usd, list_usd }) => ({ card_billed_usd: billed_usd, card_list_usd: list_usd }))(costParts(decision.card.cost)) : {}),
    // line-versions.md LV1: a live run a later run, a dropped station or its problem replaced; null while current.
    superseded: await runSuperseded(ctx, run, task, reads.line),
  };
}

export const listRuns = query({
  args: {
    team_id: v.optional(v.id("teams")),
    task_id: v.optional(v.string()),
    change_id: v.optional(v.string()),
    plan_id: v.optional(v.string()),
    status: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    return listRunsCore(ctx, userId, args);
  },
});

// ── the Deploys page's Shipping column ────────────────────────────────────────

/** The statuses of a run still on its way to main. */
const SHIPPING_STATUSES = ["running", "paused", "failed", "pending"] as const;
/** Change runs kept per status, the most recently updated first. */
const SHIPPING_READ = 150;
/** Runs scanned per status for them: other flows' runs are skipped, so a burst of them cannot crowd a change run out. */
const SHIPPING_SCAN = 300;
/** How far back a run's last update, or its merge, may be. */
const SHIPPING_WINDOW_MS = 30 * 86_400_000;
/** A task's runs newer than its Ship run read for a later change run; past this, the Ship run stands. */
const TASK_RUNS_SCAN = 50;
/** Merged change runs read for who pressed Ship, the most recently merged first. */
const SHIPPERS_MERGED_READ = 200;

/** Whether a run's change reached main: its merge step recorded the landing, or its Merged station completed. */
const runMerged = (run: Doc<"workflow_runs">): boolean => !!run.merge || run.node_statuses.some((n) => n.node_id === "land__landed" && n.status === "completed");

/**
 * A workspace's Ship runs (a team's, or a person's own) still on their way to main (deploys.md, the Shipping column): runs of a flow that takes a change,
 * not merged, not superseded, on a change (a task, for a run from before changes) still open, and only the newest run of
 * each (a later round replaces the earlier ones, merged ones included). Slim rows: no station sessions.
 * With them, `shippers`: the change runs of the window, unmerged and merged, with the session that pressed Ship on each.
 */
export async function shippingRunsCore(ctx: Ctx, userId: Id<"users">, workspace: string, now = Date.now()): Promise<ShippingRuns> {
  if (!(await workspaceGrantsAccess(ctx, userId, workspace))) return { runs: [], shippers: [] };
  const since = now - SHIPPING_WINDOW_MS;
  const reads = newRunReads();
  // Whether a run's flow takes a change: its graph, read once per version (feedWorkflowOf).
  const takesChange = async (r: Doc<"workflow_runs">) => sourceTakesSessionChange((await feedWorkflowOf(ctx, r, reads))?.source);
  // Change runs not yet merged, each status's newest; the caps count change runs only.
  const candidates: Doc<"workflow_runs">[] = [];
  for (const status of SHIPPING_STATUSES) {
    let scanned = 0;
    let kept = 0;
    for await (const r of ctx.db
      .query("workflow_runs")
      .withIndex("by_workspace_status_updated", (q: any) => q.eq("workspace", workspace).eq("status", status).gt("updated_at", since))
      .order("desc")) {
      if (++scanned > SHIPPING_SCAN) break;
      if (runMerged(r) || !(await takesChange(r))) continue;
      candidates.push(r);
      if (++kept >= SHIPPING_READ) break;
    }
  }
  const newestPer = new Map<string, Doc<"workflow_runs">>();
  for (const r of candidates) {
    const had = newestPer.get(runWorkKey(r));
    if (!had || r.created_at > had.created_at) newestPer.set(runWorkKey(r), r);
  }
  const kept: Doc<"workflow_runs">[] = [];
  for (const r of newestPer.values()) {
    if (!r.change_id && !r.task_id) { kept.push(r); continue; }
    // The change's newest change run of any status: a later round, merged or not, replaces this one (runSuperseded
    // never judges a failed run). Another flow's later run on the task (a build, an eval) replaces nothing, and neither
    // does a run of another of the task's changes.
    let latest: Doc<"workflow_runs"> | null = null;
    const [index, field] = r.change_id ? ["by_change", "change_id"] as const : ["by_task", "task_id"] as const;
    let scanned = 0;
    for await (const x of ctx.db.query("workflow_runs").withIndex(index, (q: any) => q.eq(field, r[field])).order("desc")) {
      if (String(x._id) === String(r._id) || ++scanned > TASK_RUNS_SCAN) break;
      if (sameRunWork(x, r) && (await takesChange(x))) { latest = x; break; }
    }
    if (!latest) kept.push(r);
  }

  const links = linkReaderFor(ctx, userId);
  const runs: ShippingRun[] = [];
  for (const run of kept) {
    const e = await enrichRun(ctx, run, links, reads);
    // A later run on the task was judged above among change runs only; the other ways a run goes stale stand.
    if (e.superseded && e.superseded.why !== "newer_run") continue;
    const task: Doc<"tasks"> | null = run.task_id ? await ctx.db.get(run.task_id) : null;
    const change = run.change_id ? await ctx.db.get(run.change_id) : null;
    // A run that stopped after its change reached main another way (a batch, by hand) asks nothing of anyone.
    if (change ? !changeOpen(change) : task && (isTerminalTaskStatus(task.status) || (run.status === "failed" && (await landedSince(ctx, run, task))))) continue;
    runs.push({
      _id: run._id,
      status: run.status as ShippingRun["status"],
      task_id: run.task_id ?? null,
      task_short_id: e.task_short_id ?? null,
      task_title: e.task_title ?? null,
      ...(run.change_id ? { change_id: run.change_id, change_short_id: e.change_short_id ?? null, change_title: e.change_title ?? null } : {}),
      workflow_slug: e.workflow_slug ?? null,
      workflow_label: e.workflow_label ?? null,
      current_node_id: run.current_node_id ?? null,
      current_node_label: e.current_node_label ?? null,
      node_statuses: run.node_statuses.map((n) => ({ node_id: n.node_id, status: n.status, ...(n.started_at != null ? { started_at: n.started_at } : {}), ...(n.completed_at != null ? { completed_at: n.completed_at } : {}), ...(n.label ? { label: n.label } : {}), ...(n.session_id ? { driven: true } : {}) })),
      pr: run.pr ?? null,
      fail_reason: run.fail_reason ?? null,
      ...(await waitFactsOf(ctx, userId, run, (await links.may("tasks", task)) ? task : null, links)),
      owed: run.owed && run.owed_look_at ? { why: run.owed.why, since: run.owed.since, by: owedBy(run)! } : null,
      // The stations' own verdicts, which the stepper reads before the station statuses.
      ci_verdict: run.ci_verdict ? { green: run.ci_verdict.green, head_sha: run.ci_verdict.head_sha, at: run.ci_verdict.at } : null,
      review_verdict: run.review_verdict ? { verdict: run.review_verdict.verdict, at: run.review_verdict.at, head_sha: run.review_verdict.head_sha } : null,
      // A verdict binds to the head it read, or one Merge only rebased it onto (shared deployTargets verdictOnHead).
      ...(run.station_rebases?.length ? { station_rebases: run.station_rebases.map((r) => ({ from: r.from, to: r.to })) } : {}),
      check_verdict: checkVerdictOf(run),
      track: shipTrackOf(await feedWorkflowOf(ctx, run, reads), run),
      merge: run.merge ? { sha: run.merge.sha, branch: run.merge.branch, into: run.merge.into, at: run.merge.at, ...(run.merge.pr_url ? { pr_url: run.merge.pr_url } : {}) } : null,
      gate_prompt: run.gate_prompt ?? null,
      gate_node_id: run.gate_node_id ?? null,
      gate_decision_short_id: e.gate_decision_short_id ?? null,
      gate_decision_status: e.gate_decision_status ?? null,
      spawner_conversation_id: run.spawner_conversation_id ?? null,
      // The project lead's standing session given to a run no session started: not who pressed Ship.
      stand_in: !!run.spawner_stand_in,
      origin_conversation_id: e.task_origin_conversation_id ?? null,
      primary_conversation_id: run.primary_conversation_id ?? null,
      project_path: run.project_path ?? null,
      user_id: run.user_id,
      created_at: run.created_at,
      updated_at: run.updated_at,
    });
  }
  runs.sort((a, b) => b.updated_at - a.updated_at);

  // Every change run of the window, merged ones included: who pressed Ship on each, so the page credits a commit on
  // main to that session (by the merged sha, else by its task) rather than to the flow's own station sessions. The
  // unmerged ones are the candidates above; the merged ones come off the sparse merge index, merged within the window.
  const shippers: ShippingShipper[] = [];
  const merged: Doc<"workflow_runs">[] = await ctx.db
    .query("workflow_runs")
    .withIndex("by_workspace_merged", (q: any) => q.eq("workspace", workspace).gt("merge.at", since))
    .order("desc")
    .take(SHIPPERS_MERGED_READ);
  const recent: Doc<"workflow_runs">[] = [...candidates];
  for (const r of merged) if (await takesChange(r)) recent.push(r);
  // Who owns the session that pressed Ship, for a viewer who may read it. The run's own user is the account it runs as,
  // which for a run placed on a shared machine is that machine's owner, not the caller. Session docs are small; the
  // pull request rows this query no longer reads were the cost.
  const owners = new Map<string, Promise<Id<"users"> | null>>();
  const ownerOf = (id: Id<"conversations"> | undefined) => {
    if (!id) return Promise.resolve(null);
    const k = String(id);
    if (!owners.has(k)) owners.set(k, (async () => {
      const c = await ctx.db.get(id);
      return c && (await canAccessConversation(ctx, userId, c)) ? c.user_id : null;
    })());
    return owners.get(k)!;
  };
  for (const run of recent) {
    const landing = run.merge ? landingSince(run.node_statuses) : null;
    if (!sourceTakesSessionChange((await feedWorkflowOf(ctx, run, reads))?.source)) continue;
    shippers.push({
      run_id: run._id,
      task_short_id: (await links.row("tasks", run.task_id))?.short_id ?? null,
      ...(run.change_id ? { change_id: run.change_id } : {}),
      merged_sha: run.merge?.sha ?? null,
      spawner_conversation_id: run.spawner_conversation_id ?? null,
      // A stand-in spawner is the project lead's standing session: the run is its runner's.
      user_id: run.spawner_stand_in ? run.user_id : await ownerOf(run.spawner_conversation_id),
      stand_in: !!run.spawner_stand_in,
      created_at: run.created_at,
      ...(run.merge ? { merged_at: run.merge.at } : {}),
      ...(run.merge && landing != null && landing < run.merge.at ? { landing_at: landing } : {}),
    });
  }
  shippers.sort((a, b) => b.created_at - a.created_at);
  return { runs, shippers };
}

export const shippingRuns = query({
  args: { team_id: v.optional(v.id("teams")), workspace: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { runs: [], shippers: [] };
    return shippingRunsCore(ctx, userId, workspaceOfArgs(args));
  },
});

// `cast workflow runs [--task|--plan]` (the-line.md L10) through /cli/workflow-runs/list.
export const listRunsFromCli = query({
  args: {
    api_token: v.string(),
    team_id: v.optional(v.id("teams")),
    task_id: v.optional(v.string()),
    change_id: v.optional(v.string()),
    plan_id: v.optional(v.string()),
    run_id: v.optional(v.string()),
    status: v.optional(v.string()),
    limit: v.optional(v.number()),
    slim: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return { error: "Unauthorized" };
    const { api_token: _t, ...rest } = args;
    return { runs: await withRunnerNames(ctx, await listRunsCore(ctx, auth.userId, rest)) };
  },
});

// the-line.md L8: rows minted before the workspace field are stamped
// personal to their owner. Run repeatedly until it reports 0.
export const backfillWorkspace = internalMutation({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("workflow_runs")
      .filter((q) => q.eq(q.field("workspace"), undefined))
      .take(args.limit ?? 500);
    for (const r of rows) {
      await ctx.db.patch(r._id, { workspace: computeWorkspaceKey({ user_id: r.user_id }, null) });
    }
    return { stamped: rows.length };
  },
});

// ── LE16 repair: causes the old run end left in review ───────────────────────

/**
 * One time repair (LE16): walk completed runs, and move each line cause the
 * old run end left in review to the status its run decided, through the one
 * status path. `dry_run` reports what it would move without writing.
 * Paged: call again with the returned cursor until `done`.
 */
export const repairLineCauseStatus = internalMutation({
  args: { dry_run: v.boolean(), cursor: v.optional(v.union(v.string(), v.null())), page: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("workflow_runs")
      .withIndex("by_status", (q: any) => q.eq("status", "completed"))
      .paginate({ cursor: args.cursor ?? null, numItems: args.page ?? 200 });
    const moved: Array<{ task: string; from: string; to: string }> = [];
    const restamped: Array<{ task: string; from: number; to: number }> = [];
    let skipped = 0;
    for (const run of page.page) {
      if (!run.task_id) continue;
      const task: any = await ctx.db.get(run.task_id);
      // Only the run the cause is bound to speaks for it now.
      if (!task || String(task.workflow_run_id ?? "") !== String(run._id)) continue;
      // The cause closed when its run reached the end, not when this repair ran.
      const end = lineRunOutcome(run);
      const next = repairedLineStatus(task, run);
      if (!next) {
        const at = repairedClosedAt(task, run, await statusHistory(ctx, task._id));
        if (at !== null) {
          restamped.push({ task: task.short_id, from: task.closed_at, to: at });
          if (!args.dry_run) await patchTask(ctx, task, { closed_at: at });
        }
        continue;
      }
      const history = await statusHistory(ctx, task._id);
      if (history.some((h: any) => h.created_at > run.updated_at)) { skipped++; continue; }
      moved.push({ task: task.short_id, from: task.status, to: next });
      if (!args.dry_run) await moveTaskStatus(ctx, task, next, { actorUserId: run.user_id, runEnd: run, ...(next !== "open" && end ? { closedAt: end.at } : {}) });
    }
    return { scanned: page.page.length, moved, restamped, skipped, cursor: page.continueCursor, done: page.isDone };
  },
});

// The graph a run ran, for a viewer who may read the run (line-map.md LX5):
// a project's causes run more than one graph (codecast's line, a repo's own
// such as Union's AgentWatch), each pushed under the user whose daemon ran
// it, so a teammate reading the project's line reaches the row through the
// run rather than through ownership. The raw row, the shape workflows.webGet
// returns, so it lands in the same store collection.
export const graphOfRun = query({
  args: { run_id: v.id("workflow_runs") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const run = await ctx.db.get(args.run_id);
    if (!run?.workflow_id || !(await canReadRun(ctx, userId, run))) return null;
    const row = await ctx.db.get(run.workflow_id);
    if (!row) return null;
    // A teammate reads the graph, never where it lives: origin names the
    // owner's checkout path and machine.
    if (String(row.user_id) === String(userId)) return row;
    const { origin: _origin, ...shared } = row as typeof row & { origin?: unknown };
    return shared;
  },
});

// The graph a run executes when it pinned a version (lib/runGraph.ts, ct-98653), for a viewer who may read the run:
// its workflows row as of that version, keyed by the version, so runs of one slug on different versions each draw
// their own (web store runGraphs). Null for a run that pinned none; its card reads the row (graphOfRun).
export const pinnedGraphOfRun = query({
  args: { run_id: v.id("workflow_runs") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const run = await ctx.db.get(args.run_id);
    if (!run?.workflow_id || !(await canReadRun(ctx, userId, run))) return null;
    const pinned = await pinnedVersionOf(ctx, run);
    const row = pinned ? await ctx.db.get(run.workflow_id) : null;
    if (!pinned || !row) return null;
    const { origin, _id, _creationTime, ...graph } = rowAtVersion(row, pinned);
    // A teammate reads the graph, never where it lives.
    return { ...graph, _id: String(pinned.ver._id), workflow_id: String(_id), ...(String(row.user_id) === String(userId) && origin ? { origin } : {}) };
  },
});

// Once, for the hosts stamped before the flag meant only "this session is the
// run's log": a person's own session that called the Workflow tool
// (ingestSnapshot) or launched a run from its composer (create with
// existing_conversation_id) was marked the run's log, so it left the inbox and
// the feed with the logs (isRunLog), and an ended run replaced its composer
// with the RunLogEndedBar. A log is born in the same mutation as its run
// (started_at is the run's created_at, session wf-<runId> until the daemon
// rebinds it); a host started before its run. Clears the flag on every host.
export const unmarkRunHosts = internalMutation({
  args: { dry_run: v.boolean(), cursor: v.optional(v.union(v.string(), v.null())), page: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("workflow_runs")
      .paginate({ cursor: args.cursor ?? null, numItems: args.page ?? 200 });
    const cleared: string[] = [];
    for (const run of page.page) {
      if (!run.primary_conversation_id) continue;
      const conv = await ctx.db.get(run.primary_conversation_id);
      if (!conv || !conv.is_workflow_primary) continue;
      const bornWithRun = conv.session_id === `wf-${run._id}` || (conv.started_at ?? 0) >= run.created_at;
      if (bornWithRun) continue;
      cleared.push(conv.session_id);
      if (!args.dry_run) await ctx.db.patch(conv._id, { is_workflow_primary: false });
    }
    return { scanned: page.page.length, cleared, cursor: page.continueCursor, done: page.isDone };
  },
});
