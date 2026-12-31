// A subject station with `hold_unchanged` (Union's Fix findings and Revise) does not send back to be checked a change
// its session's turn left as it was. CI, the review and the prompt panel would only find the same, so the station
// tells the session it holds (a message that wakes it) and waits on its next turn; a dormant pin while the task waits
// on a blocker parks that wait (runner.ts waitOnStation). It goes on once the change moves, or once the session leaves
// a comment on the task or change after the brief (not a progress note) saying why it should be checked as it is, which the
// next review reads. A run with no task and no change does not hold: nothing could release it but a change. Of 44 Union runs agents
// cancelled Dec 16–18, 17 were stopped because each turn's end re-checked a branch that had not changed (ct-114124).
import { HELD_UNCHANGED_NOTE } from "@codecast/shared/contracts/lineWords";
import { taskWaiting } from "./parkedClock.js";
import type { NodeOutcome } from "./types.js";

type Call = (route: string, body: Record<string, any>) => Promise<any>;

/** Whether the session commented on the run's task after `since` (a note, a review or a blocker; a progress note
 *  says where it is, not what to check): its word on a finding, for the next review. */
export async function disputedSince(call: Call, taskId: string, conversationId: string, since: number): Promise<boolean> {
  const got = await call("/cli/work/context", { short_id: taskId }).catch(() => null);
  return (got?.comments ?? []).some((c: any) => c?.comment_type !== "progress" && String(c?.conversation_id) === conversationId && Number(c?.created_at) > since);
}

/** The same on the run's change, whose notes name the session each was said by. */
async function disputedOnChange(call: Call, changeId: string, conversationId: string, since: number): Promise<boolean> {
  const got = await call("/cli/code-changes/get", { change: changeId }).catch(() => null);
  return (got?.notes ?? []).some((n: any) => n?.kind !== "progress" && String(n?.session?.conversation_id) === conversationId && Number(n?.created_at) > since);
}

/**
 * The station's outcome once its subject's turn answered (`first`, the change frozen again): while the station holds
 * unchanged and the change did not move and was not disputed, tell the session once, wait for another turn (`again`,
 * given the subject's transcript length now) and freeze again, saying on the run what it waits on. A wait that ends
 * with the session gone quiet says it was held, and on what.
 */
export async function holdUnchanged(o: {
  hold: boolean; nodeId: string; context: Record<string, string>; subject: { shortId: string; conversationId: string }; sentAt: number; taskId?: string; changeId?: string; call: Call;
  say: (note: string) => Promise<unknown>; told?: boolean; tell: (body: string) => Promise<unknown>; count: () => Promise<number>; first: NodeOutcome; again: (count: number) => Promise<NodeOutcome>;
}): Promise<NodeOutcome> {
  const { taskId, changeId, subject, context } = o;
  const ref = taskId ?? changeId;
  const disputed = async () => (!!taskId && await disputedSince(o.call, taskId, subject.conversationId, o.sentAt)) || (!!changeId && await disputedOnChange(o.call, changeId, subject.conversationId, o.sentAt));
  let outcome = o.first;
  // Told already before a resume: the session has the message, and a second costs it a turn.
  let told = !!o.told;
  const heldAt = Date.now();
  while (outcome === "success" && o.hold && ref && context[`${o.nodeId}.moved`] === "false" && !context["change_landed"] && !(await disputed())) {
    const blocker = await taskWaiting(o.call, taskId).catch(() => null);
    const note = `${subject.shortId}'s change is as it was when the findings went, so it is not checked again${blocker ? `; waiting on ${blocker}` : ""}. It goes on once the change moves, or once ${subject.shortId} says on ${ref} why it should be checked as it is.`;
    console.log(`  waiting: ${note}`);
    await o.say(note);
    if (!told) {
      told = true;
      await o.tell(`The run on ${ref} did not send your change back to be checked: it is as it was when the findings went, and you left no comment on ${ref} since. CI, the review and the panel would only find the same. It waits for your next turn: change it, or record why it should be checked as it is (a finding that does not hold, a panel ask you settled with the panel) with \`${taskId ? `cast task comment ${taskId}` : `cast change note ${changeId}`} "<finding>: <why>"\`, which the next review reads.${taskId ? ` If it waits on other work, record that as the task's blocker (\`cast task dep ${taskId} --blocked-by <ct-N|#PR>\`) and pin \`cast state --status dormant\` naming it: the run waits with it.` : ""}`);
    }
    outcome = await o.again(await o.count());
  }
  // The kill note keeps the form the web reads (lineWords.ts HAND_KILLED, cause by station), closed with the held note.
  if (told && context["killed_hand"]) context["last_error"] = `${context["last_error"] ?? `hand ${subject.shortId} killed after ${Math.round((Date.now() - heldAt) / 60_000)}m at ${o.nodeId}`}${HELD_UNCHANGED_NOTE}`;
  return outcome;
}
