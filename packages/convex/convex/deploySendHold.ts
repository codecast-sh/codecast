// A target's sends still running on its machine (docs/architecture/deploys.md DP13): the automatic deploys hold a
// target's next send while its own last send there has not ended (targetSending), or, for a target that starts at
// merge, while MERGE_SENDS of them run (targetSends, deployTargets.ts mergeSendsHold); and a deploy closed by hand
// ends its run so its send ends with it. Kept out of deployTargets.ts and deploys.ts, which read it.
import type { Doc } from "./_generated/dataModel";
import { targetDeploys } from "./deployTargetsState";
import { LINE_DEPLOY_STEPS, deployNoteHeadline } from "@codecast/shared/contracts/lineDeploy";
import { cancelCore } from "./workflow_runs";

/**
 * How long one send holds its target at most, from when it started (or was asked for, before it starts). The Send
 * station times out at 90 minutes, but a runner that dies leaves the station running in its row for good; past this
 * the target may send again.
 */
export const SEND_HOLD_MAX_MS = 3 * 60 * 60_000;

/** A target's deploys read for a send still in progress, newest first. */
const DEPLOYS_SCAN = 10;

/**
 * The deploy of `t` whose send still runs on `t`'s machine, or null. A send ends when its line-deploy run's Send station
 * ends, not when its deploy row closes: a newer deploy of the target that goes live by another path (a GitHub workflow)
 * closes the row as superseded (closeSuperseded) while its Send still runs, and sending again would put a second send
 * of the target on a starved machine (dp-5756, dp-5768, dp-5774, Dec 15). A deploy asked for and not yet started counts
 * too. Only a send on `t`'s machine holds it: a target moved to another machine is not held by its old deploy still
 * sending (or stuck) on the machine it left, as dp-5774's stuck Send held production on intern-box-m4pro (Dec 15).
 * Another target's send on the same machine holds nothing: line-flows' five-minute publish held Union's production
 * auto-deploy that long after its CI verdict (dp-6327, dp-6328, Dec 16).
 */
export async function targetSending(ctx: any, t: Doc<"deploy_targets">, now = Date.now()): Promise<Doc<"deploys"> | null> {
  return (await targetSends(ctx, t, now))[0] ?? null;
}

/** Every deploy of `t` whose send still runs on `t`'s machine (targetSending), newest first. */
export async function targetSends(ctx: any, t: Doc<"deploy_targets">, now = Date.now()): Promise<Doc<"deploys">[]> {
  if (!t.device_id) return [];
  const out: Doc<"deploys">[] = [];
  for (const d of await targetDeploys(ctx, t.workspace, t.name, DEPLOYS_SCAN)) {
    if (d.created_at < now - SEND_HOLD_MAX_MS) break;
    if (d.source !== "codecast" || d.dispatch || (d.repository && d.repository !== t.repository)) continue;
    if (await sending(ctx, d, t.device_id, now)) out.push(d);
  }
  return out;
}

async function sending(ctx: any, d: Doc<"deploys">, device: string, now: number): Promise<boolean> {
  const run = d.run_id ? await ctx.db.get(d.run_id) : null;
  // Where it runs: its run's machine, else the machine it was asked of. A row that names neither (from before either
  // was recorded) is taken to be on the target's machine, as before.
  const on = run?.runner_device ?? d.device_id;
  if (on && on !== device) return false;
  // No run yet: the machine has not picked it up, and it holds only while it is still asked for.
  if (!run) return d.status === "requested";
  if (run.status === "completed" || run.status === "failed") return false;
  const send = (run.node_statuses ?? []).find((n: { node_id: string }) => n.node_id === "send");
  if (!send || send.status === "pending") return d.status === "requested" || d.status === "running";
  return send.status === "running" && (send.started_at ?? d.created_at) > now - SEND_HOLD_MAX_MS;
}

/**
 * Whether a deploy ran, so its failure says something about its commit. A deploy codecast sent ran once its send
 * dispatched what it sends: it named its deploy path's run (url, workflow_run), GitHub took its dispatch, its send's
 * command ran to an exit (sent_at), or its Send passed and a later step (gate, rollout, Live) failed. One that failed
 * before any of that (its runner died in Send, the machine was busy, its worktree timed out, the runner exited before
 * its first step) never tried the commit: dp-6075 failed so on Dec 16 and held Union's green commit for 75 minutes. A
 * deploy another path reported (a marker, a ship pass) is that path's own verdict, and ran.
 */
export async function deployRan(ctx: any, d: Doc<"deploys">): Promise<boolean> {
  if (d.source !== "codecast") return true;
  if (d.url || d.workflow_run || d.dispatch?.state === "sent" || d.sent_at) return true;
  const run = d.run_id ? await ctx.db.get(d.run_id) : null;
  return (run?.node_statuses ?? []).some((n: { node_id: string; status: string }) => n.node_id === "send" && n.status === "completed");
}

/** How long the automatic deploys leave a target after a failure that sent nothing; doubled for each one in a row. */
export const UNTRIED_COOLOFF_MS = 10 * 60_000;
export const UNTRIED_COOLOFF_MAX_MS = 60 * 60_000;

type HistoryRow = { _id: string; short_id: string; status: string; created_at: number };

/**
 * A target's deploys (newest first) read for the automatic deploys. `last` is the newest that tried a commit: one that
 * failed before it dispatched anything says nothing about its commit, so it neither holds the commit back nor hides an
 * older failure that ran. Such failures still space the target's asks out (`cooling`): a machine that fails fast before
 * it sends (short of memory, a busy device) would otherwise be asked again the moment each failure lands, and every
 * failure tells the publisher. The next ask waits until UNTRIED_COOLOFF_MS after the failed one was asked, doubled for
 * each one in a row, so a deploy that sat stuck that long before it failed (a person closing it) is sent again at once.
 */
export async function lastTriedDeploy<H extends HistoryRow>(ctx: any, history: H[], now = Date.now()): Promise<{ last?: H; cooling?: string }> {
  const untried: H[] = [];
  let last: H | undefined;
  for (const h of history) {
    const d = h.status === "failed" ? await ctx.db.get(h._id) : null;
    if (!d || (await deployRan(ctx, d))) { last = h; break; }
    untried.push(h);
  }
  const newest = untried[0];
  const until = newest ? newest.created_at + Math.min(UNTRIED_COOLOFF_MAX_MS, UNTRIED_COOLOFF_MS * 2 ** (untried.length - 1)) : 0;
  const cooling = until > now ? `${newest!.short_id} failed before it sent anything (${untried.length} in a row); sent again after ${new Date(until).toISOString().slice(11, 16)} UTC` : undefined;
  return { last, ...(cooling ? { cooling } : {}) };
}

/**
 * A deploy closed as failed or cancelled by a report from outside its run (a person ending one stuck in Send) ends the
 * run too, through the run cancel `cast workflow cancel` uses: otherwise its Send still holds its target
 * (targetSending, above), and a runner that gets its worktree later sends a stale sha over newer deploys (dp-5774, Dec 15).
 * A run on its own failure path (a step failed, Returned reporting it) is left to finish its Returned station.
 */
export async function stopRunOfClosed(ctx: any, d: Doc<"deploys">, now: number): Promise<void> {
  const run = d.run_id ? await ctx.db.get(d.run_id) : null;
  if (!run || run.status === "completed" || run.status === "failed") return;
  const nodes: Array<{ node_id: string; status: string }> = run.node_statuses ?? [];
  const steps = new Set<string>(LINE_DEPLOY_STEPS);
  if (nodes.some((n) => (steps.has(n.node_id) && n.status === "failed") || (n.node_id === "returned" && n.status !== "pending"))) return;
  const why = deployNoteHeadline(d.note);
  await cancelCore(ctx, run, now, `${d.short_id} was closed as ${d.status}${why ? `: ${why}` : ""}`);
}

/** A deploy's line-deploy steps as its run has them (empty before the run starts). */
export async function deployRunSteps(ctx: any, d: Doc<"deploys">): Promise<Array<{ id: string; status: string }>> {
  const run = d.run_id ? await ctx.db.get(d.run_id) : null;
  return (run?.node_statuses ?? []).map((n: { node_id: string; status: string }) => ({ id: n.node_id, status: n.status }));
}
