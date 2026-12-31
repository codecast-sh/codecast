// The runner's exit report on a deploy (ct-112105). The daemon that ran `cast line deploy run` says how it exited and
// hands over the redacted tail of what it printed, and sends it until the server takes it: dp-5862's exit was lost to
// load shedding (Dec 15) and the deploy sat at requested for two hours, its output kept nowhere.
//
// deploys.report takes it as its status-less form. A leaf: it imports no module that defines functions, since one of
// those (deploySendHold) reaches deploys.ts and the cycle leaves exitReportArgs uninitialized when deploys.ts loads.
// What it needs from those modules comes in as arguments.

import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { DEPLOY_OUTPUT_TAIL_MAX } from "@codecast/shared/contracts/deploys";

/** deploys.report's arguments for the exit form: the exit code and the tail of stdout and stderr. */
export const exitReportArgs = { exited: v.optional(v.number()), output: v.optional(v.string()) };

export const keptTail = (output: string): string => output.slice(-DEPLOY_OUTPUT_TAIL_MAX);

/**
 * Whether nothing of a deploy was sent and nothing can go on with it once its runner has ended: still requested, or said
 * to be running by a step before Send with no run on record. dp-10371 (Dec 31) was the second: its machine could reach
 * the server for neither its run's record nor its failure report, and the deploy held up every release after it.
 */
export const diedBeforeSend = (d: Pick<Doc<"deploys">, "status" | "entered" | "sent_at" | "url" | "send_phase" | "run_id">): boolean =>
  !d.entered && !d.sent_at && !d.url && d.send_phase !== "publishing" && (d.status === "requested" || (d.status === "running" && !d.run_id));

/**
 * A non-zero exit fails a deploy still at requested, since no step ever started and nothing else will report it, in a
 * note naming the machine and the cause line the runner sent. A deploy a step already moved keeps its status and note
 * and only gains the tail, since a parked run may still
 * resume; one that died before its send with no run on record fails too (diedBeforeSend). A second copy changes nothing the first wrote.
 */
export async function reportExit(
  ctx: any,
  d: Doc<"deploys">,
  args: { exited?: number; output?: string; note?: string },
  o: { onStatus: (ctx: any, id: Id<"deploys">) => Promise<void>; stopRun: (ctx: any, d: Doc<"deploys">, now: number) => Promise<void>; noteMax: number },
): Promise<{ short_id: string; status: Doc<"deploys">["status"] }> {
  if (args.exited === undefined) throw new Error("A deploy report names a status, or the runner's exit");
  const now = Date.now();
  const patch: Partial<Doc<"deploys">> = { updated_at: now };
  if (args.output !== undefined) patch.output_tail = keptTail(args.output);
  if (args.exited !== 0 && diedBeforeSend(d)) {
    patch.status = "failed";
    patch.finished_at = now;
    patch.note = `The deploy's runner${d.machine ? ` on ${d.machine}` : ""} exited ${args.exited} before its ${d.status === "requested" ? "first step" : "send"}${args.note ? `: ${args.note}` : ""}`.slice(0, o.noteMax);
    if (d.superseded_by) patch.superseded_by = undefined;
  }
  await ctx.db.patch(d._id, patch);
  if (patch.status && patch.status !== d.status) {
    await o.onStatus(ctx, d._id);
    await o.stopRun(ctx, { ...d, ...patch }, now);
  }
  return { short_id: d.short_id, status: patch.status ?? d.status };
}
