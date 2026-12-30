// A cut and its Linux job share the Send station's clock, including time spent
// signing and moving. The publication claim and closing either row serialize.
import { internal } from "../_generated/api";
import { CLI_SEND_MS, deployFailureSignal } from "@codecast/shared/contracts/lineDeploy";
import type { Doc } from "../_generated/dataModel";
import { stopRunOfClosed } from "../deploySendHold";
import { deployByRef, OPEN } from "./deployRows";

type Deploy = Doc<"deploys">;
const MINUTE = 60_000;
export const CLAIM_MARGIN = 5 * MINUTE;
const FINISH_GRACE = 15 * MINUTE;

export async function sendDeadline(ctx: any, cut: Deploy, now: number) {
  const run = cut.run_id ? await ctx.db.get(cut.run_id) : null;
  const send = run?.node_statuses?.find((s: { node_id: string }) => s.node_id === "send");
  return Math.min(now, send?.started_at ?? now) + CLI_SEND_MS;
}

export async function finalizeParentOpen(ctx: any, job: Deploy, now: number) {
  if (!job.finalize_inputs) return true;
  const cut = job.finalize_parent && await ctx.db.get(job.finalize_parent);
  return !!cut && cut.status === "running" && cut.finalize_deploy === job.short_id &&
    !!cut.send_deadline && now < cut.send_deadline - CLAIM_MARGIN &&
    !!job.finalize_deadline && now < job.finalize_deadline;
}

// The parent changes to failed once, whether the Mac reports or the sweep
// closes it. Schedule its one issue in that transaction, using the Linux error.
export async function fileCutFailure(ctx: any, cut: Deploy) {
  if (!cut.finalize_deploy || !cut.started_by?.user_id) return;
  const job = await deployByRef(ctx, cut.finalize_deploy);
  const cause = job?.status === "failed" && job.note ? `${job.short_id}: ${job.note}` : cut.note;
  const signal = deployFailureSignal(cut, "send", cause ?? null);
  await ctx.scheduler.runAfter(0, internal.signals.ingestAs, { user_id: cut.started_by.user_id, ...signal });
}

async function cancelJob(ctx: any, job: Deploy, now: number, note: string) {
  const command = job.send_command ? await ctx.db.get(job.send_command) : null;
  if (command && !command.claimed_at && !command.executed_at) await ctx.db.patch(command._id, { executed_at: now, error: note });
  const closed = { status: "cancelled" as const, note, updated_at: now, finished_at: now };
  await ctx.db.patch(job._id, closed);
  await stopRunOfClosed(ctx, { ...job, ...closed }, now);
}

// A failed or stopped Mac cannot revoke a claim already granted. Keep the cut
// open for Linux and the latest.json reader, even if the Mac never comes back.
export function awaitingPublication(job: Deploy, now: number) {
  return job.send_phase === "publishing" && (OPEN.has(job.status) || job.status === "live") &&
    now < (job.finalize_deadline ?? 0) + FINISH_GRACE;
}

export async function closeCut(ctx: any, cut: Deploy, now: number, wait = true) {
  if (!cut.finalize_deploy || !OPEN.has(cut.status)) return false;
  const job = await deployByRef(ctx, cut.finalize_deploy);
  if (!job || job.finalize_parent !== cut._id) return false;
  if (job.send_phase === "publishing") {
    if (wait && awaitingPublication(job, now)) {
      await ctx.db.patch(cut._id, { note: `Waiting for ${job.short_id} and latest.json`, updated_at: now });
      return true;
    }
  } else if (OPEN.has(job.status)) {
    await cancelJob(ctx, job, now, "CLI cut ended before publication");
  }
  return false;
}

export async function expireFinalize(ctx: any, job: Deploy, target: Doc<"deploy_targets">, now = Date.now()): Promise<boolean> {
  if (!job.finalize_inputs || !OPEN.has(job.status)) return false;
  const cut: Deploy | null = job.finalize_parent ? await ctx.db.get(job.finalize_parent) : null;
  const hard = job.created_at + (target.deadline ?? 2 * 60 * MINUTE);
  const deadline = job.finalize_deadline ?? hard;
  const publishing = job.send_phase === "publishing";
  if (now < hard && (publishing ? now < deadline + FINISH_GRACE :
      now < deadline && cut?.status === "running" && cut.finalize_deploy === job.short_id)) return false;
  await cancelJob(ctx, job, now, "CLI finalize exceeded its deadline or lost its cut");
  return true;
}

// The runner may disappear without ever reporting a timeout. The existing
// sweep collects the pair. Only the live reader or a marker confirms latest.json.
export async function sweepCut(ctx: any, cut: Deploy, now: number): Promise<boolean> {
  if (!cut.finalize_deploy || cut.status !== "running") return false;
  const job = await deployByRef(ctx, cut.finalize_deploy);
  if (!job || job.finalize_parent !== cut._id) return false;
  const deadline = job.finalize_deadline ?? job.created_at;
  if (awaitingPublication(job, now)) return false;
  if (OPEN.has(job.status)) {
    if (now < deadline) return false;
    await cancelJob(ctx, job, now, "CLI finalize exceeded its deadline");
  }
  const note = job.status === "failed" && job.note ? `Linux finalize ${job.short_id} failed: ${job.note}`
    : job.status === "live" ? "Linux finished but latest.json did not confirm the release"
    : `Linux finalize ${job.short_id} ${OPEN.has(job.status) ? "timed out" : job.status}`;
  const failed = { status: "failed" as const, finished_at: now, updated_at: now, note };
  await ctx.db.patch(cut._id, failed);
  await stopRunOfClosed(ctx, { ...cut, ...failed }, now);
  return true;
}
