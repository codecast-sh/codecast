// One send at a time per target (docs/architecture/deploys.md DP13): the automatic deploys hold a target's next send
// while its own last send on its machine has not ended, and a deploy closed by hand ends its run so its send ends with
// it. Kept out of deployTargets.ts and deploys.ts, which read it.
import type { Doc } from "./_generated/dataModel";
import { mainAtOf, targetDeploys } from "./deployTargetsState";
import { LINE_DEPLOY_STEPS, deployNoteHeadline } from "@codecast/shared/contracts/lineDeploy";
import { cancelCore } from "./workflow_runs";

/**
 * How long one send holds its target at most, from when it started (or was asked for, before it starts). The Send
 * station times out at 90 minutes, but a runner that dies leaves the station running in its row for good; past this
 * the target may send again.
 */
export const SEND_HOLD_MAX_MS = 3 * 60 * 60_000;

/**
 * A CLI cut that Linux publishes now (deployTargetRequest.queueFinalize): the signing Mac is done with it, so it no
 * longer holds the cli target, and the next release builds while this one publishes. The next one's own publishing waits
 * for this one's to end, and until it has begun that release holds the target, so one publishes and one is cut at a time.
 */
export const publishing = (d: Pick<Doc<"deploys">, "finalize_deploy">): boolean => !!d.finalize_deploy;

/**
 * Which of the `waiting` commits (newest first) an automatic deploy may send while `open` is going out: all of them with
 * nothing open, those after the release being published (above), none otherwise.
 */
export async function sendable<C extends { sha: string; at: number }>(ctx: any, t: Doc<"deploy_targets">, open: { _id: string } | null, waiting: () => Promise<C[]>): Promise<C[]> {
  if (!open) return await waiting();
  const ahead: Doc<"deploys"> | null = await ctx.db.get(open._id);
  const at = ahead?.sha && publishing(ahead) ? await mainAtOf(ctx, t.workspace, t.repository, ahead.sha) : null;
  return at == null ? [] : (await waiting()).filter((c) => c.sha !== ahead!.sha && c.at > at);
}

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
  if (!t.device_id) return null;
  for (const d of await targetDeploys(ctx, t.workspace, t.name, DEPLOYS_SCAN)) {
    if (d.created_at < now - SEND_HOLD_MAX_MS) break;
    if (d.source !== "codecast" || d.dispatch || publishing(d) || (d.repository && d.repository !== t.repository)) continue;
    if (await sending(ctx, d, t.device_id, now)) return d;
  }
  return null;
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
 * its first step) never tried the commit: dp-6075 failed so on Dec 16 and held Union's green commit for 75 minutes.
 * Nor did one whose GitHub run ended before a runner took any of its jobs (`no_runner`), whoever dispatched it: dp-7978's
 * macOS job waited 16 minutes for a runner on Dec 22 and was cancelled. Any other deploy another path reported (a
 * marker, a ship pass) is that path's own verdict, and ran.
 */
export async function deployRan(ctx: any, d: Doc<"deploys">): Promise<boolean> {
  if (d.no_runner) return false;
  if (d.source !== "codecast") return true;
  if (d.url || d.workflow_run || d.dispatch?.state === "sent" || d.sent_at) return true;
  const run = d.run_id ? await ctx.db.get(d.run_id) : null;
  return (run?.node_statuses ?? []).some((n: { node_id: string; status: string }) => n.node_id === "send" && n.status === "completed");
}

/** How long the automatic deploys leave a target after a failure that sent nothing; doubled for each one in a row. */
export const UNTRIED_COOLOFF_MS = 10 * 60_000;
export const UNTRIED_COOLOFF_MAX_MS = 60 * 60_000;

/**
 * When a commit an automatic deploy tried and failed is sent once more, or null when that failure holds it. A commit
 * is sent only while no CI has failed it, so when the send command fails on its own machine the machine is as likely at
 * fault: dp-10035's build broke on the signing Mac on Dec 30, six minutes after the same Mac built the release before
 * it, and seven commits then waited for somebody's next one. A second failure of the commit holds it. A deploy a person
 * asked for, a rollback, one that named a GitHub run, passed its Send, or had begun to publish is never sent again.
 */
export async function sentOnceMoreAt(ctx: any, d: Doc<"deploys">): Promise<number | null> {
  if (d.status !== "failed" || d.source !== "codecast" || d.trigger !== "schedule" || d.action === "rollback" || !d.sha || !d.sent_at) return null;
  if (d.url || d.workflow_run || d.dispatch || d.finalize_deploy || d.finalize_parent || d.send_phase === "publishing") return null;
  if ((await deployRunSteps(ctx, d)).some((s) => s.id === "send" && s.status === "completed")) return null;
  // An earlier one that never ran (a busy machine) was no try of the commit.
  for (const o of await targetDeploys(ctx, d.workspace, d.target, DEPLOYS_SCAN)) {
    if (o._id !== d._id && o.sha === d.sha && o.status === "failed" && o.created_at <= d.created_at && (await deployRan(ctx, o))) return null;
  }
  return (d.finished_at ?? d.sent_at) + UNTRIED_COOLOFF_MS;
}

type HistoryRow = { _id: string; short_id: string; status: string; created_at: number };

/**
 * A target's deploys (newest first) read for the automatic deploys. `last` is the newest that tried a commit: one that
 * failed before it ran anything says nothing about its commit, so it neither holds the commit back nor hides an
 * older failure that ran. Such failures still space the target's asks out (`cooling`): a machine that fails fast before
 * it sends (short of memory, a busy device) would otherwise be asked again the moment each failure lands, and every
 * failure tells the publisher. The next ask waits until UNTRIED_COOLOFF_MS after the failed one was asked, doubled for
 * each one in a row, so a deploy that sat stuck that long before it failed (a person closing it) is sent again at once.
 */
export async function lastTriedDeploy<H extends HistoryRow>(ctx: any, history: H[], now = Date.now()): Promise<{ last?: H; cooling?: string }> {
  const untried: Array<H & { no_runner?: boolean }> = [];
  let last: H | undefined;
  for (const h of history) {
    const d = h.status === "failed" ? await ctx.db.get(h._id) : null;
    if (!d || (await deployRan(ctx, d))) { last = h; break; }
    untried.push({ ...h, no_runner: d.no_runner });
  }
  const newest = untried[0];
  const until = newest ? newest.created_at + Math.min(UNTRIED_COOLOFF_MAX_MS, UNTRIED_COOLOFF_MS * 2 ** (untried.length - 1)) : 0;
  const cooling = until > now ? `${newest!.short_id} ${newest!.no_runner ? "found no GitHub runner free" : "failed before it sent anything"} (${untried.length} in a row); sent again after ${new Date(until).toISOString().slice(11, 16)} UTC` : undefined;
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
