// The one writer of a session's pinned state (cast state, a trigger run's
// report, a goal's outcome). A leaf, so the modules that pin (agentTasks,
// sessionGoals, orgRoles) do not load conversations.ts.
import type { MutationCtx } from "../functions";
import type { Doc } from "../_generated/dataModel";
import { type ThreadStateStatus, closeReturnsOnDone, pinHideFields, threadStateAskRow, threadStateCardLine, threadStateRows } from "@codecast/shared/contracts";
import { type WaitingOnTarget, writeWaitingOn } from "./waitingOn";
import { askClassifier } from "./priorityClassifierHook";
import { resurfaceViewerTriageOnPin } from "./viewerTriage";
import { scheduleClearOnSettle } from "./prClearSettle";
import { scheduleLiveActivityRefresh } from "./liveActivityRefresh";
import { internal } from "../_generated/api";
import { focusHolds } from "./priorityFocus";
import { blockedPersonOf, settleBlockedAsk } from "./blockedAsk";
import { announceBlocked } from "./blockedPush";
import { stageTextAlert } from "./textRail";
import { outcomeOfDeclaration, subagentEnded } from "../subagentFleet";

/** Put `text` in place of a pin's words, keeping its status and time: for
 *  words that may no longer be shown (a brief limited to its owner), or their
 *  return. Declares nothing, so nothing resurfaces or notifies. */
export async function replacePinnedText(ctx: Pick<MutationCtx, "db">, conv: Doc<"conversations">, text: string): Promise<void> {
  if (conv.thread_state && conv.thread_state !== text) await ctx.db.patch(conv._id, { thread_state: text });
}

// The one write path for a pinned thread state (`cast state`, and the brief
// edit that mirrors a role's first line, orgRoles.performBriefEdit). `text`
// is already normalized by the caller.
export async function performSetThreadState(
  ctx: MutationCtx,
  conv: Doc<"conversations">,
  text: string,
  status: ThreadStateStatus,
  result?: string | null,
  serves?: string,
  // What a dormant pin waits on (`--on`); every other pin clears the wait, since the words that declared it are gone.
  waitingOn: WaitingOnTarget | null = null,
): Promise<{ at: number; resurfaced: boolean }> {
  const at = Date.now();
  await writeWaitingOn(ctx, conv, waitingOn);
  if (status !== "blocked") await settleBlockedAsk(ctx, conv);
  await ctx.db.patch(conv._id, {
    thread_state: text,
    thread_state_at: at,
    thread_state_msg_count: conv.message_count ?? 0,
    thread_state_status: status,
    pin_reopened_at: undefined,
    // Every write replaces the result, so a later state never carries an
    // earlier station's report.
    thread_state_result: result ?? undefined,
    thread_state_result_at: result ? at : undefined,
    // A person's answer takes the pin down, and so does the session withdrawing
    // it. A pin written where none stands starts over: the same ask is asked
    // again, and texts again.
    ...(!conv.thread_state && conv.texted_ask ? { texted_ask: undefined } : {}),
  });
  // The pin keeps only the latest; this keeps the trail the priorities pass reads,
  // one row per change of words, status or what it says it serves (an agent
  // re-pinning the same ones adds nothing).
  const changed = text !== conv.thread_state || status !== conv.thread_state_status;
  const newServes = !changed && !!serves && (serves !== (await ctx.db.query("thread_state_events").withIndex("by_conversation_at", (q) => q.eq("conversation_id", conv._id)).order("desc").first())?.serves);
  if (changed || newServes) {
    await ctx.db.insert("thread_state_events", { conversation_id: conv._id, user_id: conv.user_id, at, text, status, ...(serves ? { serves } : {}) });
    // A first pin places the session on a priority, or asks again after a "new" (lib/priorityClassifierHook).
    await askClassifier(ctx, conv, "pin");
  }
  // A `blocked` declaration from a HIDDEN session is a claim on the user's
  // eyes — the same claim `cast trigger complete --needs-attention` makes,
  // cleared the same way (agentTasks.completeTaskRun). If the session is
  // still stashed when the agent declares blocked, nobody is watching by
  // definition (a human send un-stashes at enqueue), so the machine woke it
  // and the human must now be shown. A closed ordinary session a machine woke
  // (isClosedHidden) comes back on `done` too: it delivered something. A
  // role's, anchor's or standing trigger's home does not (closeReturnsOnDone),
  // since its routine runs end done. Otherwise `done` / `dormant` / `working`
  // never resurface anything: stash fails quiet except for asks. Killed rows
  // are exempt — kill tore the agent down; a straggling write must not resurrect.
  // A team session's hides are each person's own: the same rule brings it
  // back for each of them (resurfaceViewerTriageOnPin).
  const returnsOnDone = closeReturnsOnDone(conv);
  const back = pinHideFields(conv, status, returnsOnDone);
  if (back) await ctx.db.patch(conv._id, back);
  const viewersBack = !conv.inbox_killed_at && await resurfaceViewerTriageOnPin(ctx, conv, status, returnsOnDone);
  if (status === "done") await scheduleClearOnSettle(ctx, conv._id);
  const resurfaced = !!back || viewersBack;
  // The pin is the strip's title, and a blocked / done declaration can move
  // the row between Lock Screen statuses: those refresh at once, a reworded
  // working line rides the next routine push.
  await scheduleLiveActivityRefresh(ctx, conv.user_id, { urgent: status !== "working" });
  // A session under a role that declares blocked reaches its role through
  // the needs-input check (org-staffing.md S28), the one door for a waiting
  // episode: a declaration made mid-turn is heard when the turn settles, and
  // one made by a session already at rest is heard now.
  if ((conv.org_role_id || conv.standing_role_id) && status === "blocked") {
    await ctx.scheduler?.runAfter(0, internal.notifications.checkNeedsInput, { conversation_id: conv._id });
  }
  // A person's own session newly declaring blocked reaches their phone: by
  // text if they paired one with blocked sessions on (lib/textRail), by push
  // otherwise (lib/blockedPush). Either carries the ask, not the note, and
  // says the same ask once. A role's sessions
  // reach the role first, as above, and a worker reaches its parent, so
  // neither rings anybody from here.
  else if (status === "blocked" && changed && !conv.inbox_killed_at && !conv.parent_conversation_id) {
    const personId = blockedPersonOf(conv);
    const person = await ctx.db.get(personId);
    if (person) {
      // The ask whole: a card gives a command that ends it a line of its own, an alert has none.
      const ask = threadStateAskRow(threadStateRows(text))?.text.replace(/`/g, "") ?? threadStateCardLine(text);
      // "Only my top priorities" keeps a session outside the set in the bell.
      const held = await focusHolds(ctx, person, conv);
      const texted = !held && !!(await stageTextAlert(ctx, personId, { kind: "blocked", body: ask, conversation_id: conv._id }));
      await announceBlocked(ctx, person, conv, ask, held || texted);
    }
  }
  // A worker declaring done or blocked frees its fleet slot and settles its
  // worktree (subagentFleet.ts).
  const outcome = outcomeOfDeclaration(status);
  if (outcome && conv.parent_conversation_id) await subagentEnded(ctx, conv, outcome);
  return { at, resurfaced };
}
