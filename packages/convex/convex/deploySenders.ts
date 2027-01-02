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
import { runsForWorkspace } from "./lib/accessKeys";
import { deviceDisplayName } from "@codecast/shared/contracts";
import { splitPresentedToken } from "@platform/auth/convex";
import { onDeployStatus } from "./deploys";
import { sendResourceFailure } from "@codecast/shared/contracts/lineDeploy";
import { finalizeParentOpen, expireFinalize, sweepCut } from "./lib/deployFinalize";
import { kickDispatch } from "./deployDispatch";
import { mainCommitsAfter, wentLiveAt } from "./deployTargetsState";
import { latestLiveDeploy } from "./lib/deployRows";
import { diedBeforeSend } from "./lib/deployExitReport";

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

/** What a target holds for placeTarget. The machine of a publisher who left the workspace keeps nothing: the pin stays, and
 *  the target waits for its machine to publish. */
export async function heldPlace<R extends Pick<Doc<"deploy_targets">, "machine" | "publisher_user_id">>(ctx: any, workspace: string, row: R | undefined): Promise<R | { machine?: string } | undefined> {
  return row && !(await runsForWorkspace(ctx, row.publisher_user_id, workspace)) ? { machine: row.machine } : row;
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
 *  tree that could not be made or set up there, or origin did not provide its commit. The note is lineDeploy.ts returnDeploy's. */
export function machineStoppedSend(note: string | undefined): string | null {
  const m = /^Stopped at Send: (.+)/.exec(note ?? "");
  if (!m) return null;
  return MACHINE_STOP.test(m[1]) ? m[1].split("\n")[0].slice(0, 300) : null;
}
const MACHINE_STOP = /^device (?:short of memory|short of disk|cannot fetch commit|busy):|could not make a worktree|could not be set up/;

/**
 * The failure note a runner's exit stands in for, when its machine stopped the Send before the command ran and could
 * not report it: the stop is in what the runner printed. dp-10394 (Dec 31) stopped so, its report timed out, and it
 * read as running for over an hour with every CLI release behind it. Null when the Send may have begun, or another machine says it.
 */
export function unreportedSendStop(d: Doc<"deploys">, args: { api_token?: string; device_id?: string; status?: string; exited?: number; output?: string }): string | null {
  if (args.status || !args.exited || d.status !== "running" || d.entered !== "send" || d.sent_at || d.url || d.send_phase === "publishing") return null;
  if (!d.device_id || reportingDevice(args) !== d.device_id) return null;
  const line = (args.output ?? "").split("\n").map((l) => l.trim()).filter((l) => /^device /.test(l) && MACHINE_STOP.test(l)).at(-1);
  return line ? `Stopped at Send: ${line}` : null;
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
async function moveSend(ctx: any, d: Doc<"deploys">, why: string, now: number, failedPreparation = false): Promise<string | null> {
  // The send moves as whoever it went as: the asker, or the target's publisher for a send that went as them (an
  // automatic send, a pause holder's rollback).
  const left: Doc<"daemon_commands"> | null = d.send_command ? await ctx.db.get(d.send_command) : null;
  const userId = left?.user_id ?? d.started_by?.user_id;
  if (d.send_phase === "publishing" || !d.device_id || (d.sent_at && !failedPreparation) || !userId || !d.repository) return null;
  // Never on to another machine of someone who has left the workspace.
  if (!(await runsForWorkspace(ctx, userId, d.workspace))) return null;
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
      sent_at: undefined,
      url: undefined,
      workflow_run: undefined,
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
export async function fallBackToGithub(ctx: any, d: Doc<"deploys">, t: Doc<"deploy_targets">, command: Doc<"daemon_commands"> | null, why: string, now = Date.now()): Promise<void> {
  if (command && !command.executed_at && !command.claimed_at) await ctx.db.patch(command._id, { executed_at: now, error: `${d.short_id} sent through GitHub` });
  // A deploy asked for with no commit (a press of Deploy) learns it at its machine's first step, which never comes: it
  // takes main's head as codecast has read it, as a GitHub-sent deploy does, so its live reader can finish it.
  const live = d.sha ? null : await latestLiveDeploy(ctx, d.workspace, d.target, t.repository);
  const sha = d.sha ?? (await mainCommitsAfter(ctx, d.workspace, t.repository, live?.sha ?? null, null, live ? wentLiveAt(live) : undefined)).commits.at(-1)?.sha;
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
async function stoppedSendToGithub(ctx: any, d: Doc<"deploys">, why: string, now = Date.now(), did = "stopped the send"): Promise<boolean> {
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
  await fallBackToGithub(ctx, { ...d, ...requested }, t, command, `${name} ${did} (${why})`, now);
  return true;
}

/** A step that could not read its deploy from the server ran nothing: the read comes before the step says it begins and
 *  before its command (dp-10417, Dec 31, whose run was on record). */
const UNREAD_DEPLOY = /^Stopped at [^:\n]+: The codecast backend timed out after \d+ms on \/cli\/deploys\/get\b/;

/** An automatic send skips a machine that could not take one of the target's sends this recently. */
export const SKIP_SENDER_MS = 3 * 60 * 60_000;

/**
 * The deploy of `recent` that shows a target's machine cannot send now: asked of it, and cut on GitHub instead. While
 * there is one, an automatic send goes to GitHub at once. On Dec 31 the Main Mac failed every CLI release for six hours,
 * and each lost minutes there first. A send that went straight to GitHub names no command, so it is no evidence, and the
 * machine gets the next one after SKIP_SENDER_MS. A person's press always asks the machine.
 */
export function senderFailing(t: Pick<Doc<"deploy_targets">, "fallback_workflow" | "device_id">, recent: Doc<"deploys">[], now: number): Doc<"deploys"> | null {
  if (!t.fallback_workflow || !t.device_id) return null;
  return recent.find((d) => sentThroughGithub(d) && !!d.send_command && d.device_id === t.device_id && now - d.created_at < SKIP_SENDER_MS) ?? null;
}

/**
 * A deploy its own machine reports failed while it is still requested, or whose runner there ended with nothing sent and
 * nothing left to go on with it (diedBeforeSend): the failure is the machine's (each step says running before it does
 * anything), and it is cut on GitHub instead. The Main Mac read as
 * online on Dec 31 while its calls to the backend timed out: it took and failed dp-10337, dp-10341, dp-10345 and
 * dp-10351, and no CLI release went out for an hour and a half. Returns whether it went.
 */
export async function failedStartToGithub(ctx: any, d: Doc<"deploys">, args: { api_token?: string; device_id?: string; note?: string; status?: string }, now = Date.now()): Promise<boolean> {
  const unread = args.status === "failed" && UNREAD_DEPLOY.test(args.note ?? "") && diedBeforeSend({ ...d, run_id: undefined });
  if (!unread && ((args.status && d.status !== "requested") || !diedBeforeSend(d))) return false;
  if (!d.device_id || reportingDevice(args) !== d.device_id) return false;
  return await stoppedSendToGithub(ctx, d, (args.note ?? "no cause given").split("\n")[0]!.slice(0, 300), now, `failed before its ${d.status === "requested" ? "first step" : "send"}`);
}

// A finalize cannot publish without the inputs returned at preparing. Older
// unguarded sends with no phase have made no such promise.
function publicationUnclaimed(d: Doc<"deploys">): boolean {
  return d.send_phase === "checkout" || d.send_phase === "preparing" || (!d.send_phase && !!d.finalize_inputs);
}

/** Only a failure before the command started can fall back to GitHub. */
export async function moveStoppedSend(ctx: any, d: Doc<"deploys">, note?: string, now = Date.now()): Promise<string | null> {
  if (!note || !/^Stopped at Send(?:: |\.\n)/.test(note) || d.send_phase === "publishing") return null;
  if (!(await finalizeParentOpen(ctx, d, now))) return null;
  const why = machineStoppedSend(note);
  if (why) return (await moveSend(ctx, d, why, now)) ?? ((await stoppedSendToGithub(ctx, d, why, now)) ? "GitHub" : null);

  // Keep the attempt (and its commit hold) unless a standby takes it.
  if (d.status !== "running" || d.entered !== "send" || !publicationUnclaimed(d)) return null;
  const resource = sendResourceFailure(note);
  return resource ? moveSend(ctx, d, resource, now, true) : null;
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

// End a stale runner's exit retries, but reject its commands before it can publish.
export function staleSender(d: Doc<"deploys">, args: { api_token?: string; device_id?: string; status?: string }): boolean {
  const why = sentThroughGithub(d) ? "was sent through GitHub; this machine does not run it"
    : d.moves?.length && (!d.device_id || reportingDevice(args) !== d.device_id) ? "moved to another machine" : null;
  if (why && args.status !== undefined) throw new Error(`${d.short_id} ${why}`);
  return !!why;
}

/** A moved runner cannot report on the new machine's send. The sweep and this
 * write serialize. Once publication wins, no standby can take it. */
export async function reportSendPhase(ctx: MutationCtx, d: Doc<"deploys">, args: {
  device_id?: string; api_token?: string; status?: string; send_phase?: Doc<"deploys">["send_phase"];
}) {
  const device = reportingDevice(args);
  if (!args.send_phase) return null;
  const next = d.send_phase === "preparing" ? "publishing" : d.send_phase === "publishing" ? null : "preparing";
  if (d.status !== "running" || d.entered !== "send" || d.sent_at || args.status !== "running" ||
      (d.device_id && device !== d.device_id) || args.send_phase !== next) {
    throw new Error(`${d.short_id} cannot enter ${args.send_phase} on this machine`);
  }
  if (!(await finalizeParentOpen(ctx, d, Date.now()))) throw new Error("The CLI cut is closed or out of time");
  await ctx.db.patch(d._id, { send_phase: args.send_phase, updated_at: Date.now() });
  return { short_id: d.short_id, status: d.status, ...(args.send_phase === "preparing" && d.finalize_inputs ? { inputs: d.finalize_inputs } : {}) };
}

/**
 * Ask a deploy's own machine once more, when its command expired there unread and nothing else can take the send. A
 * command lives five minutes, so a machine back after longer never saw it: dp-10408 (Dec 31) sat at requested, its
 * machine online again, until the target's deadline.
 */
async function askAgain(ctx: any, d: Doc<"deploys">, expired: Doc<"daemon_commands">, now: number): Promise<boolean> {
  if (expired.error !== "expired_ttl" || !expired.args || !d.device_id || !(await runsForWorkspace(ctx, expired.user_id, d.workspace))) return false;
  const command = await enqueueConfigCommand(ctx, expired.user_id, "line_deploy", expired.args, d.device_id);
  await ctx.db.patch(d._id, { send_command: command, updated_at: now });
  return true;
}

/**
 * Give a standby the first chance at an offline or unclaimed send. A running send needs proof
 * that its command must claim publication. A Linux finalize always needs the server's manifest.
 */
export const sweepUnclaimedSends = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const moved: string[] = [];
    const targets = (await ctx.db.query("deploy_targets").take(2000)).filter((t) => (t.runs === "here" || t.fallback_workflow || t.standby?.some((s) => s.device_id) || (t.name === "cli-finalize" && t.deadline)) && !t.retired_at);
    for (const t of targets) {
      const recent = await ctx.db
        .query("deploys")
        .withIndex("by_workspace_target_created", (q) => q.eq("workspace", t.workspace).eq("target", t.name))
        .order("desc")
        .take(5);
      for (const d of recent) {
        if (d.repository !== t.repository) continue;
        if (d.finalize_deploy) {
          if (await sweepCut(ctx, d, now)) await onDeployStatus(ctx, d._id);
          continue;
        }
        if (await expireFinalize(ctx, d, t, now)) continue;
        const preparing = d.status === "running" && publicationUnclaimed(d);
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
        } else if (!begun && !offline && !d.finalize_parent && (await askAgain(ctx, d, command, now))) {
          moved.push(`${d.short_id} to ${name} again`);
        }
      }
    }
    return { moved };
  },
});
