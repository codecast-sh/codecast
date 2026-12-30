// Where a terminal dialog goes: to its session's people, whatever kind of
// session it is and whichever features its team has on. Its agent side (the
// role or session that owns it, the lead of a worker) is stood down only once
// the dialog is known to have reached a person, and hears it when it has not,
// so exactly one side is told. The answer is written on the row
// (dialog_route), and both readers ask here: the needs-input check and a
// worker's settle.
import { endedEscalationPatch, openDialogOf } from "@codecast/shared/contracts";
import { internal } from "../_generated/api";
import { notifPreview } from "./notifPreview";
import { agentOwnerFor } from "./agentOwnerWaits";
import { escalateWait, waitAudienceOf } from "./inboxOwners";
import { sessionLabel } from "./sessionLabel";
import { deliverSessionNotificationToParties } from "./sessionNotify";
import { notifyDialogWatchers } from "./sessionWatchers";
import { dialogIn } from "./terminalDialog";
import { isSpawnedWorker } from "./workerSettleTrigger";

export function dialogMessage(conv: any, lastMsg: any): string {
  const machine = openDialogOf(conv)?.machine;
  return `${machine ? `Dialog on ${machine}` : "Dialog open"}: ${notifPreview(dialogIn(lastMsg)?.question ?? null) ?? "waiting for an answer"}`;
}

/** The same words, from the card the session shows. */
export async function dialogLine(ctx: any, conv: any): Promise<string> {
  return dialogMessage(conv, await ctx.db
    .query("messages")
    .withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv._id))
    .order("desc")
    .first());
}

/** Sends the open dialog to its people and its subscribers, once. True when it reached one: they
 *  were rung, their alert for the same dialog still stands, or the row now
 *  files under Needs You in their inbox. */
export async function dialogReachesPeople(ctx: any, conv: any): Promise<boolean> {
  if (!openDialogOf(conv)) return false;
  if (conv.dialog_route) return conv.dialog_route === "people";
  // Under the owners model a wait escalated to a person is listed in their
  // Needs You, whatever their notification settings.
  let listed = false;
  const model = await agentOwnerFor(ctx, conv);
  if (model) {
    const audience = await waitAudienceOf(ctx, conv, { agentReachable: false });
    listed = !!audience && (audience.people.length > 0 || !!audience.person);
    if (listed && (model.agent || model.orphaned) && !model.reachedPeople) await escalateWait(ctx, conv);
  }
  const title = sessionLabel(conv), line = await dialogLine(ctx, conv);
  const watching = await notifyDialogWatchers(ctx, conv, title, line);
  const rung = await deliverSessionNotificationToParties(ctx, conv, "session_idle", title, line, watching, { dialog: true });
  const reached = listed || rung;
  const stamp = { dialog_route: reached ? "people" as const : "agent" as const, ...(reached ? { needs_input_notified_key: `${conv.message_count ?? 0}:awaiting_input` } : {}) };
  await ctx.db.patch(conv._id, stamp);
  Object.assign(conv, stamp);
  return reached;
}

/** The needs-input check's reading of an open dialog: "told" when it reached a
 *  person now, "dup" when it had before, null when the check goes on. Only one
 *  that reached nobody goes on to the agent side: a worker's lead hears it
 *  through workerSettle, which routeWaitToAgentOwner counts on. Once the
 *  process stops, the dialog is off the screen. */
export async function routeOpenDialog(ctx: any, conv: any, now: { stopped: boolean; asking: boolean }): Promise<"told" | "dup" | null> {
  if (!openDialogOf(conv)) return null;
  if (now.stopped) {
    const off = endedEscalationPatch(conv, Infinity);
    await ctx.db.patch(conv._id, off);
    Object.assign(conv, off);
    return null;
  }
  if (!now.asking) return null;
  const known = conv.dialog_route !== undefined;
  if (await dialogReachesPeople(ctx, conv)) return known ? "dup" : "told";
  if (!known && isSpawnedWorker(conv)) await ctx.scheduler.runAfter(0, internal.workerSettle.tellParent, { conversation_id: conv._id });
  return null;
}
