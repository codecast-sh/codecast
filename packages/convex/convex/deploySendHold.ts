// One send at a time on a deploy machine (docs/architecture/deploys.md DP13): the automatic deploys hold a target's
// next send while any send placed on its machine has not ended. Kept out of deployTargets.ts, which reads it.
import type { Doc } from "./_generated/dataModel";
import { targetDeploys } from "./deployTargetsState";

/**
 * How long one send holds its machine at most, from when it started (or was asked for, before it starts). The Send
 * station times out at 90 minutes, but a runner that dies leaves the station running in its row for good; past this
 * the machine is free again.
 */
export const SEND_HOLD_MAX_MS = 3 * 60 * 60_000;

/** A target's deploys read for a send still in progress, newest first. */
const DEPLOYS_SCAN = 10;

/**
 * The deploy whose send still runs on the machine `t` sends from, or null. A send ends when its line-deploy run's Send
 * station ends, not when its deploy row closes: a newer deploy of the target that goes live by another path (a
 * GitHub workflow) closes the row as superseded (closeSuperseded) while its Send still runs, and the machine is still
 * busy with it. A deploy asked for and not yet started counts too, so one cron pass sends one target per machine.
 */
export async function sendOnDevice(ctx: any, t: Doc<"deploy_targets">, now = Date.now()): Promise<Doc<"deploys"> | null> {
  if (!t.device_id) return null;
  const onDevice = ((await ctx.db.query("deploy_targets").take(500)) as Doc<"deploy_targets">[])
    .filter((r) => r.device_id === t.device_id && r.runs === "here" && !r.retired_at);
  for (const r of onDevice) {
    for (const d of await targetDeploys(ctx, r.workspace, r.name, DEPLOYS_SCAN)) {
      if (d.created_at < now - SEND_HOLD_MAX_MS) break;
      if (d.source !== "codecast" || d.dispatch || (d.repository && d.repository !== r.repository)) continue;
      if (await sending(ctx, d, now)) return d;
    }
  }
  return null;
}

async function sending(ctx: any, d: Doc<"deploys">, now: number): Promise<boolean> {
  const run = d.run_id ? await ctx.db.get(d.run_id) : null;
  // No run yet: the machine has not picked it up, and it holds only while it is still asked for.
  if (!run) return d.status === "requested";
  if (run.status === "completed" || run.status === "failed") return false;
  const send = (run.node_statuses ?? []).find((n: { node_id: string }) => n.node_id === "send");
  if (!send || send.status === "pending") return d.status === "requested" || d.status === "running";
  return send.status === "running" && (send.started_at ?? d.created_at) > now - SEND_HOLD_MAX_MS;
}
