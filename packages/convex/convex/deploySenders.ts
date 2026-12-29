// Which machine sends a target's deploy (docs/architecture/deploys.md DP13). A `here` target runs on the machine that
// published it, or on its `machine` pin; its `standby` machines take a send that machine cannot. One short of room to
// make its tree fails the Send before its command runs, and one whose daemon does not pick the send up leaves it at
// requested: either moves the deploy, the same dp-N, to the next machine that has published the target, is the
// sender's and is online, instead of failing it. Ten of Union's sends failed in a day on one busy Mac (dp-5914 to
// dp-6201), and one waited two hours on a runner that never took it (dp-5862), while another host could have sent each.
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { internalMutation } from "./functions";
import { enqueueConfigCommand } from "./users";
import { ownDevice } from "./lib/ownDevice";
import { deviceDisplayName } from "@codecast/shared/contracts";
import { splitPresentedToken } from "@platform/auth/convex";
import { stopRunOfClosed } from "./deploySendHold";
import { kickDispatch } from "./deployDispatch";
import { mainCommitsAfter } from "./deployTargetsState";
import { latestLiveDeploy } from "./lib/deployRows";

export type Standby = { machine: string; device_id?: string; root?: string };
type Placed = { machine?: string; device_id?: string; root?: string; kept?: true };

/**
 * Where a published target runs. Every checkout's publish carries all of a repository's targets from its own machine,
 * so a target pinned to one machine (`machine`, as a device id or its prefix) moves only with a publish from that
 * machine. A publish from anywhere else keeps the pin, even one by an older cast that drops the key, and keeps the
 * target where it is only when it already runs on its machine (`kept`); otherwise nothing runs it until its machine
 * publishes. A publish from the pinned machine sets the pin as its file says, so dropping the key there unpins the target.
 */
export function placeTarget(declared: string | undefined, row: { machine?: string; device_id?: string; root?: string } | undefined, publisher: { device_id?: string; root?: string }): Placed {
  const pin = declared ?? row?.machine;
  const on = (device: string | undefined) => !!pin && !!device && device.startsWith(pin);
  if (!pin || on(publisher.device_id)) return { machine: declared, device_id: publisher.device_id, root: publisher.root };
  return on(row?.device_id) ? { machine: pin, device_id: row!.device_id, root: row!.root, kept: true } : { machine: pin };
}

/**
 * A target's standby machines after a publish, each with the device and checkout it published from once it has. The
 * file's list stands, `standby = []` clearing it; a publish without the key (an older cast reads past it) keeps the
 * row's. A standby that is the target's own machine is left out.
 */
export function placeStandby(declared: string[] | undefined, row: Standby[] | undefined, publisher: { device_id?: string; root?: string }, placed: Placed): Standby[] | undefined {
  const list = (declared ?? row?.map((s) => s.machine))?.filter((m) => !placed.device_id?.startsWith(m));
  if (!list?.length) return undefined;
  return list.map((machine) => {
    if (publisher.device_id?.startsWith(machine) && publisher.root) return { machine, device_id: publisher.device_id, root: publisher.root };
    const was = row?.find((s) => s.machine === machine && s.device_id);
    return was ? { machine, device_id: was.device_id, root: was.root } : { machine };
  });
}

/** The machines that may send a target, in order: its own, then each standby that has published it. */
export function sendersOf(t: Pick<Doc<"deploy_targets">, "device_id" | "root" | "standby">): Array<{ device_id: string; root: string }> {
  const all = [{ device_id: t.device_id, root: t.root }, ...(t.standby ?? [])];
  return all.filter((s): s is { device_id: string; root: string } => !!s.device_id && !!s.root);
}

/** A Send its machine stopped before the command ran (deployAtCommit.ts): no room to make the target's tree, or a
 *  tree that could not be made or set up there. The note is lineDeploy.ts returnDeploy's. */
export function machineStoppedSend(note: string | undefined): string | null {
  const m = /^Stopped at Send: (.+)/.exec(note ?? "");
  if (!m) return null;
  return /^device (?:short of memory|short of disk|busy):|could not make a worktree|could not be set up/.test(m[1]) ? m[1].split("\n")[0].slice(0, 300) : null;
}

/** A machine whose daemon reported this recently can take a send. */
export const ONLINE_MS = 10 * 60_000;
/** A send no daemon has picked up this long moves to the next machine. */
export const UNCLAIMED_MS = 10 * 60_000;
/** A send no daemon has picked up this long goes to its target's fallback workflow. */
export const FALLBACK_MS = 4 * 60_000;

const nameOf = (device: any, id: string) => (typeof device?.label === "string" ? deviceDisplayName(device) : (device?.display_name ?? id.slice(0, 8)));

/**
 * Move deploy `d`, which its machine could not take for `why`, to its target's next machine: the first sender it has
 * not been on that is the sender's and online. The machine it leaves never runs it: its command, if no daemon has
 * picked it up, is closed. The deploy goes back to requested with no run, so the new machine's run is its own.
 * Returns the machine it went to, or null when none can take it, and then the caller goes on as before.
 */
export async function moveSend(ctx: any, d: Doc<"deploys">, why: string, now = Date.now()): Promise<string | null> {
  // The send moves as whoever it went as: the asker, or the target's publisher for a send that went as them (an
  // automatic send, a pause holder's rollback).
  const left: Doc<"daemon_commands"> | null = d.send_command ? await ctx.db.get(d.send_command) : null;
  const userId = left?.user_id ?? d.started_by?.user_id;
  if (d.send_phase === "publishing" || !d.device_id || d.sent_at || !userId || !d.repository) return null;
  const t: Doc<"deploy_targets"> | undefined = (await ctx.db
    .query("deploy_targets")
    .withIndex("by_workspace_repository", (q: any) => q.eq("workspace", d.workspace).eq("repository", d.repository))
    .take(200)).find((r: Doc<"deploy_targets">) => r.name === d.target && !r.retired_at);
  if (!t || t.runs !== "here") return null;
  const tried = new Set([d.device_id, ...(d.moves ?? []).map((m) => m.from)]);
  for (const s of sendersOf(t)) {
    if (tried.has(s.device_id)) continue;
    const device = await ownDevice(ctx, userId, s.device_id);
    if (!device || now - (device.last_seen ?? 0) > ONLINE_MS) continue;
    const from = nameOf(await ownDevice(ctx, userId, d.device_id), d.device_id);
    const to = nameOf(device, s.device_id);
    if (left && !left.executed_at && !left.claimed_at) await ctx.db.patch(left._id, { executed_at: now, error: `${d.short_id} moved to ${to}` });
    const command: Id<"daemon_commands"> = await enqueueConfigCommand(ctx, userId, "line_deploy", JSON.stringify({ deploy: d.short_id, root: s.root }), s.device_id);
    await ctx.db.patch(d._id, {
      status: "requested",
      device_id: s.device_id,
      send_command: command,
      run_id: undefined,
      finished_at: undefined,
      // The step the machine it leaves said it was entering is not the new machine's (pauseMayCancel).
      entered: undefined,
      send_phase: undefined,
      note: `Moved from ${from} to ${to}: ${why}`.slice(0, 2000),
      moves: [...(d.moves ?? []), { from: d.device_id, to: s.device_id, at: now, why: why.slice(0, 300) }],
      updated_at: now,
    });
    return to;
  }
  return null;
}

/**
 * Send deploy `d` through its target's `fallback_workflow` on GitHub instead of its machine (DP13): the machine's
 * command is closed, so the machine never runs it when it comes back, and the deploy joins codecast's GitHub queue
 * (DP18) with that workflow, whose one-at-a-time check and concurrency group keep it to one cut. It names no commit,
 * so the run builds main's head, which holds the deploy's commit and every CLI commit after it. It names the deploy,
 * which the cut and its finalize carry in their run-names, so their runs land on it (deployTargetsCi.ts
 * recordFallbackCut).
 */
export async function fallBackToGithub(ctx: any, d: Doc<"deploys">, t: Doc<"deploy_targets">, command: Doc<"daemon_commands">, why: string, now = Date.now()): Promise<void> {
  if (!command.executed_at && !command.claimed_at) await ctx.db.patch(command._id, { executed_at: now, error: `${d.short_id} sent through GitHub` });
  // A deploy asked for with no commit (a press of Deploy) learns it at its machine's first step, which never comes: it
  // takes main's head as codecast has read it, as a GitHub-sent deploy does, so its live reader can finish it.
  const sha = d.sha ?? (await mainCommitsAfter(ctx, t.repository, (await latestLiveDeploy(ctx, d.workspace, d.target, t.repository))?.sha ?? null)).commits.at(-1)?.sha;
  await ctx.db.patch(d._id, {
    ...(sha && !d.sha ? { sha } : {}),
    dispatch: { state: "queued", at: now, workflow: t.fallback_workflow!, inputs: { source_commit: "", deploy: d.short_id } },
    note: `${why}: cutting on GitHub`.slice(0, 2000),
    updated_at: now,
  });
  await kickDispatch(ctx, d.workspace, d.target);
}

/**
 * A Send its machine stopped before the command ran, for want of room (machineStoppedSend), that no standby took:
 * on a target with a `fallback_workflow` it is cut on GitHub at once instead of failing. Failed, it would wait for the
 * next automatic send, which goes to the same busy machine: dp-7593, dp-7597 and dp-7600 each stopped so on Dec 20,
 * and the CLI commits behind them waited 74 minutes until a person sent one by hand. Returns whether it went.
 */
async function stoppedSendToGithub(ctx: any, d: Doc<"deploys">, why: string, now = Date.now()): Promise<boolean> {
  if (d.sent_at || d.send_phase === "publishing" || (d.action ?? "deploy") !== "deploy" || !d.repository || !d.send_command || sentThroughGithub(d)) return false;
  const t: Doc<"deploy_targets"> | undefined = (await ctx.db
    .query("deploy_targets")
    .withIndex("by_workspace_repository", (q: any) => q.eq("workspace", d.workspace).eq("repository", d.repository))
    .take(200)).find((r: Doc<"deploy_targets">) => r.name === d.target && !r.retired_at);
  const command: Doc<"daemon_commands"> | null = await ctx.db.get(d.send_command);
  if (!t?.fallback_workflow || !command) return false;
  const name = d.device_id ? nameOf(command.user_id ? await ownDevice(ctx, command.user_id, d.device_id) : null, d.device_id) : "its machine";
  // Back to requested with no run, as a moved send is: GitHub's dispatch sends only a requested deploy.
  const requested = { status: "requested" as const, run_id: undefined, finished_at: undefined, entered: undefined };
  await ctx.db.patch(d._id, requested);
  await fallBackToGithub(ctx, { ...d, ...requested }, t, command, `${name} stopped the send (${why})`, now);
  return true;
}

/** A Send its machine stopped for want of room goes to a standby machine (moveSend), else GitHub; where it went, or null. */
export async function moveStoppedSend(ctx: any, d: Doc<"deploys">, why: string, now = Date.now()): Promise<string | null> {
  return (await moveSend(ctx, d, why, now)) ?? ((await stoppedSendToGithub(ctx, d, why, now)) ? "GitHub" : null);
}

/**
 * Whether a daemon took a command: it claimed it, or ran it after a claim that failed open (requestCommandClaim gives
 * up on a slow backend and runs the command anyway), which leaves executed_at set and claimed_at not. A command the
 * heartbeat expired was never taken.
 */
export function pickedUp(command: Doc<"daemon_commands"> | null): boolean {
  return !!command && (!!command.claimed_at || (!!command.executed_at && command.error !== "expired_ttl"));
}

/**
 * Whether a daemon took the command longer ago than a machine counts as online: a machine that took a send and has
 * been silent since, with nothing of the deploy's run reported (dp-7510: four hours on Dec 20), never begins it.
 */
function tookLongAgo(command: Doc<"daemon_commands">, now: number): boolean {
  const took = command.claimed_at ?? command.executed_at;
  return took != null && now - took > ONLINE_MS;
}

/**
 * Whether a deploy's send went to GitHub from the machine it was asked of (fallBackToGithub): only that sets the
 * workflow on its dispatch. That machine's runner, coming back, must run none of it.
 */
export function sentThroughGithub(d: Pick<Doc<"deploys">, "dispatch">): boolean {
  return !!d.dispatch?.workflow;
}

export function reportingDevice(reporter: { device_id?: string; api_token?: string }): string | undefined {
  return (reporter.api_token ? splitPresentedToken(reporter.api_token).deviceId : undefined) ?? reporter.device_id;
}

/** A moved runner cannot report on the new machine's send. The sweep and this
 * write serialize. Once publication wins, no standby can take it. */
export async function reportSendPhase(ctx: MutationCtx, d: Doc<"deploys">, args: {
  device_id?: string; api_token?: string; status?: string; send_phase?: Doc<"deploys">["send_phase"];
}) {
  const device = reportingDevice(args);
  if (d.moves?.length && device && device !== d.device_id) throw new Error(`${d.short_id} moved to another machine`);
  if (!args.send_phase) return null;
  if (d.status !== "running" || d.entered !== "send" || d.sent_at || args.status !== "running" ||
      (d.device_id && device !== d.device_id) || d.send_phase !== (args.send_phase === "publishing" ? "preparing" : undefined)) {
    throw new Error(`${d.short_id} cannot enter ${args.send_phase} on this machine`);
  }
  await ctx.db.patch(d._id, { send_phase: args.send_phase, updated_at: Date.now() });
  return { short_id: d.short_id, status: d.status, ...(args.send_phase === "preparing" && d.finalize_inputs ? { inputs: d.finalize_inputs } : {}) };
}

/**
 * Whether a runner's exit report comes from a machine the deploy moved off. The runner there stops once its Send is
 * given away, exits non-zero (an older cast does) and reports it, and that report must not fail a deploy the standby
 * is about to send. The reporting machine is the one the report names, else the one its token is bound to. A report
 * that names neither comes from a machine the deploy left while the deploy's own command is still unclaimed, since no
 * runner of its current machine has started yet.
 */
export async function exitFromMachineLeft(ctx: any, d: Doc<"deploys">, reporter: { device_id?: string; api_token?: string }): Promise<boolean> {
  if (!d.moves?.length) return false;
  // A bound token is presented as `<secret>.<device>`, and authentication has checked that device against its row.
  const device = reportingDevice(reporter);
  if (device) return device !== d.device_id;
  const command = d.send_command ? await ctx.db.get(d.send_command) : null;
  return d.status === "requested" && !pickedUp(command);
}

/** Expire a stranded Linux job even when the next cut arrives between sweeps.
 * Close its command and run as well. A returning worker cannot claim publication. */
export async function expireFinalize(ctx: any, d: Doc<"deploys">, target: Doc<"deploy_targets">, now = Date.now()): Promise<boolean> {
  if (!d.finalize_inputs || !target.deadline || now - d.created_at < target.deadline ||
      (d.status !== "requested" && d.status !== "running")) return false;
  const note = "CLI finalize exceeded its deadline";
  const command = d.send_command ? await ctx.db.get(d.send_command) : null;
  if (command && !command.claimed_at && !command.executed_at) await ctx.db.patch(command._id, { executed_at: now, error: note });
  const closed = { status: "cancelled" as const, note, updated_at: now, finished_at: now };
  await ctx.db.patch(d._id, closed);
  await stopRunOfClosed(ctx, { ...d, ...closed }, now);
  return true;
}

/**
 * Give a standby the first chance at an offline or unclaimed send. Only an explicit preparation
 * phase lets us move a running send, since its script must claim publication before making writes.
 */
export const sweepUnclaimedSends = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const moved: string[] = [];
    const targets = (await ctx.db.query("deploy_targets").take(2000)).filter((t) => (t.fallback_workflow || t.standby?.some((s) => s.device_id) || (t.name === "cli-finalize" && t.deadline)) && !t.retired_at);
    for (const t of targets) {
      const recent = await ctx.db
        .query("deploys")
        .withIndex("by_workspace_target_created", (q) => q.eq("workspace", t.workspace).eq("target", t.name))
        .order("desc")
        .take(5);
      for (const d of recent) {
        if (d.repository !== t.repository || await expireFinalize(ctx, d, t, now)) continue;
        const preparing = d.status === "running" && d.send_phase === "preparing";
        if ((d.status !== "requested" && !preparing) || !d.send_command || d.dispatch || d.sent_at) continue;
        const command = await ctx.db.get(d.send_command);
        const asked = d.moves?.at(-1)?.at ?? d.created_at;
        if (!command) continue;
        const begun = !!(d.run_id || d.sent_at || d.entered);
        if (begun && !preparing) continue;
        const fallback = t.fallback_workflow && (d.action ?? "deploy") === "deploy" && !begun;
        const device = d.device_id ? await ownDevice(ctx, command.user_id, d.device_id) : null;
        const name = d.device_id ? nameOf(device, d.device_id) : "its machine";
        const offline = !device || now - (device.last_seen ?? 0) > ONLINE_MS;
        const wait = fallback ? FALLBACK_MS : UNCLAIMED_MS;
        const why = preparing
          ? offline && now - d.updated_at > ONLINE_MS ? `${name} went offline before publishing` : null
          : pickedUp(command)
          ? offline && tookLongAgo(command, now) ? `${name} went offline after it took the send, before its run began` : null
          : offline ? `${name} is offline`
          : now - asked >= wait ? `${fallback ? name : "its machine"} did not pick the send up in ${wait / 60_000} minutes` : null;
        if (!why) continue;
        const to = await moveSend(ctx, d, why, now);
        if (to) moved.push(`${d.short_id} to ${to}`);
        else if (fallback) {
          await fallBackToGithub(ctx, d, t, command, why, now);
          moved.push(`${d.short_id} to GitHub`);
        }
      }
    }
    return { moved };
  },
});
