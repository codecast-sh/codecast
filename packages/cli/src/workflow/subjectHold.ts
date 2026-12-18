// A subject station with `hold_unchanged` (Union's Fix findings and Revise) does not send the same change back to be
// checked again. A turn that left the change as it was and disputed nothing on the task is no answer: CI, the review
// and the prompt panel would only find the same, so the station keeps waiting on the session's next turn, under the
// task's blocker when it has one. It goes on once the change moves, or once the session records on the task why a
// finding does not hold (a note after the brief), which the next review reads. Of 44 Union runs agents cancelled
// Dec 16–18, 17 were stopped because each turn's end re-checked a branch that had not changed (ct-114124).
import { taskWaiting } from "./parkedClock.js";
import type { NodeOutcome } from "./types.js";

type Call = (route: string, body: Record<string, any>) => Promise<any>;

/** Whether the session left a note on the run's task after `since`: its word on a finding, for the next review. */
export async function disputedSince(call: Call, taskId: string | undefined, conversationId: string, since: number): Promise<boolean> {
  if (!taskId) return false;
  const got = await call("/cli/work/context", { short_id: taskId }).catch(() => null);
  return (got?.comments ?? []).some((c: any) => c?.comment_type === "note" && String(c.conversation_id) === conversationId && Number(c.created_at) > since);
}

/**
 * The station's outcome once its subject's turn answered (`first`, the change frozen again): while the station holds
 * unchanged and the change did not move and was not disputed, wait for another turn (`again`, given the subject's
 * transcript length now) and freeze again, saying on the run what it waits on.
 */
export async function holdUnchanged(o: {
  hold: boolean; nodeId: string; context: Record<string, string>; subject: { shortId: string; conversationId: string }; sentAt: number; taskId?: string; call: Call;
  say: (note: string) => Promise<unknown>; count: () => Promise<number>; first: NodeOutcome; again: (count: number) => Promise<NodeOutcome>;
}): Promise<NodeOutcome> {
  let outcome = o.first;
  while (outcome === "success" && o.hold && o.context[`${o.nodeId}.moved`] === "false" && !o.context["change_landed"] && !(await disputedSince(o.call, o.taskId, o.subject.conversationId, o.sentAt))) {
    const blocker = await taskWaiting(o.call, o.taskId).catch(() => null);
    const note = `${o.subject.shortId}'s change is as it was when the findings went, so it is not checked again${blocker ? `; waiting on ${blocker}` : ""}. It goes on once the change moves, or once ${o.subject.shortId} says on the task why a finding does not hold (cast task comment ${o.taskId ?? "<task>"} "<finding>: <why>").`;
    console.log(`  waiting: ${note}`);
    await o.say(note);
    outcome = await o.again(await o.count());
  }
  return outcome;
}
