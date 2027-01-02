// The machine a change runs on when nobody named one. A session says "ship this"; which machine carries it is codecast's
// business (Ashot, 2026-12-29). The server chooses here, and a start that fails on one machine moves to the next in the
// same transaction, so the session hears of a machine's fault only when no machine could start the change. On
// 2026-12-29 four changes stopped on a full disk, a kept folder and a branch held elsewhere, each on the machine that
// happened to start them, while others stood free.
import { cloudHostBootable, DAEMON_COMMAND_TTL_MS, flowRepositoryOf, isBusyReservation, isConditionReservation, isLoadReservation, isReservedMachine, machineHoldRow } from "@codecast/shared/contracts";
import { CHANGE_MIN_CLI } from "@codecast/shared/contracts/codeChange";
import { compareVersions } from "@codecast/shared/contracts/orgTemplateManifest";
import { isDeviceOnline } from "../ccAccountsShared";
import { outOfUsage } from "./deviceUsage";
import { growPool } from "./poolGrowth";
import { missingAgentOn, takesNoRounds } from "./linePlacement";
import { cannotPush, PUSH_NEED, pushAccess } from "./pushAccess";
import { conditionOver, RESTART_MIN_DISK_BYTES, strain } from "./machineCondition";
import { placeRunOnDevice, type DevicePlace } from "./runDevicePlace";
import { runWorkflowCommandsSince } from "./runMachine";

/** What `place_device` says for "any machine that can". */
export const ANY_MACHINE = "any";
/** The first cast that finds out at the start that its machine cannot push the change, rather than at Land. */
export const ANY_MACHINE_MIN_CLI = "1.1.808";
/** The machines one start tries. A change's own fault fails on each alike, so a few are enough. */
export const START_TRIES = 3;
/** How long a machine that failed a start is taken only after every other. */
const FAILED_START_MS = 60 * 60_000;
/** The runs a machine carries when the pool should have another ready for the next one. */
const FULL_RUNS = 6;
/** How long a run waits for a machine with room before it fails and its session hears why. */
export const ROOM_WAIT_MS = 2 * 60 * 60_000;
/** A machine's own load reading says nothing once older than this. */
const READING_MS = 10 * 60_000;

type Ctx = { db: any };
/** `change`: the run has a change, which only a machine whose cast knows changes may be handed (changes.md CH7). */
type Ask = { origin?: string | null; needs: readonly string[]; tried?: readonly string[]; change?: boolean; now: number };
/** `waits`: machines could carry it, and each is full or asleep, so the run may wait for one. `crowded`: it has a place, and the next may not. `asleep`: the machines that could carry it once woken. */
export type AnyPlace = (Extract<DevicePlace, { device: string }> & { crowded?: true; asleep?: string[] }) | { refusal: string; waits?: { project_path: string }; asleep?: string[] };
type Station = { node_id: string; status: string };

/** What a machine hears that still reports on a run which moved off it, so its runner stops: one drives the run. */
export const movedOff = (run: any, device: string | undefined) =>
  device && device !== run.runner_device && run.anywhere?.tried.includes(device) ? { ended: { status: "failed", reason: "The run moved to another machine" } } : null;

/** The run's record of being codecast's to place. Only the repository's name is kept: a remote's URL can hold a password, and whoever reads the run reads this. */
export const anywhereRow = (origin: string, needs: readonly string[], waiting?: number) => ({ origin: flowRepositoryOf(origin)!, needs: [...needs], tried: [] as string[], ...(waiting ? { waiting } : {}) });

/**
 * A machine says it took the run and is preparing it, before it reports anything else. Only a runner new enough to say
 * so also names its machine in every report and stops when one is refused, so only from such a machine can a silent
 * start be taken away: an older one could come late and drive the run beside its replacement.
 */
export async function bindStart(ctx: Ctx, run: any, device: string | undefined, now: number): Promise<{ ok: true }> {
  if (run.anywhere && run.status === "pending" && device === run.runner_device) await ctx.db.patch(run._id, { anywhere: { ...run.anywhere, bound: device }, updated_at: now });
  return { ok: true };
}

/** Whether a run has done nothing yet but start. */
export const onlyStarted = (run: { node_statuses?: ReadonlyArray<Station> | null }) => (run.node_statuses ?? []).every((n) => n.node_id === "start" || n.status === "pending");

/** A machine's own last reading, or null when it is too old to say anything. */
async function readingOf(ctx: Ctx, device: any, now: number): Promise<any | null> {
  const row = await ctx.db.query("machine_resources").withIndex("by_user_device", (q: any) => q.eq("user_id", device.user_id).eq("device_id", device.device_id)).first();
  return row && now - row.received_at < READING_MS ? { ...row.snapshot.sample, at: row.received_at } : null;
}

/** What keeps a change off this machine for its state: a disk measured as too small for a run, or a note of a shortage its readings do not answer. Load and usage only make it a later choice (reluctance). */
function shortOfRoom(held: any, s: any, now: number): boolean {
  if (s?.diskFreeBytes !== undefined && s.diskFreeBytes < RESTART_MIN_DISK_BYTES) return true;
  return isConditionReservation(held) && !isBusyReservation(held) && !conditionOver(held, s, now);
}

/** How little a machine should be chosen: no usage left (a run there waits hours, where a failed start moves on at once),
 *  set aside as overloaded or out of usage with no reading that says otherwise, a start it failed lately, then how strained
 *  it is, then the runs it already carries. A note of overload counts as one step more of strain
 *  where a fresh reading says how strained: on 2027-01-02 each change went to a machine at seven times its cores, while one noted as busy stood at twice. */
async function reluctance(ctx: Ctx, device: any, s: any, now: number): Promise<number[]> {
  const runs = (status: string) => ctx.db.query("workflow_runs").withIndex("by_runner_device_status", (q: any) => q.eq("runner_device", device.device_id).eq("status", status));
  const [running, pending, failed] = await Promise.all([runs("running").take(50), runs("pending").take(50), runs("failed").order("desc").take(5)]);
  const failedStart = now - (device.start_failed_at ?? 0) < FAILED_START_MS || failed.some((r: any) => r.placed_change && now - r.updated_at < FAILED_START_MS && onlyStarted(r));
  const noted = isBusyReservation(device) && !conditionOver(device, s, now);
  const measured = noted && isLoadReservation(device) && s?.load1 !== undefined;
  return [outOfUsage(device, now) ? 1 : 0, noted && !measured ? 1 : 0, failedStart ? 1 : 0, (s ? strain(s) : 0) + (measured ? 1 : 0), running.length + pending.length];
}

/**
 * The person's cloud machine best placed to carry a change now, or why there is none. Their own computers are never
 * chosen, nor a machine set aside for something else: those stay the choice of whoever names them. A note that only
 * says what state a machine is in gives way to the machine's own readings; one set aside as overloaded, with none that
 * says otherwise, comes after every other with usage left.
 */
export async function placeAnywhere(ctx: Ctx, userId: unknown, o: Ask): Promise<AnyPlace> {
  const none = { refusal: "no machine can take the change right now" };
  if (!o.origin || !flowRepositoryOf(o.origin)) return none;
  const devices: any[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const fit: Array<{ place: Extract<DevicePlace, { device: string }>; unsaid: number; rank: number[] }> = [];
  const full: Array<Extract<DevicePlace, { device: string }>> = [];
  const asleepToo: string[] = [];
  for (const d of devices) {
    if (!d.is_remote || (isReservedMachine(d, devices) && !isConditionReservation(machineHoldRow(d, devices))) || d.line_hold || o.tried?.includes(d.device_id) || missingAgentOn(d, o.needs, o.now) || takesNoRounds(d, o.needs) || cannotPush(d, o.needs, o.origin)) continue;
    const asleep = !isDeviceOnline(d, o.now);
    if (asleep && !cloudHostBootable({ ...d, online: false }, devices)) continue;
    // A sleeping machine is judged as it will be once awake.
    const awake = asleep ? devices.map((r) => (r === d ? { ...d, last_seen: o.now } : r)) : devices;
    const place = placeRunOnDevice({ devices: awake, target: d.device_id, origin: o.origin, now: o.now });
    if ("refusal" in place || compareVersions(d.cli_version || d.version, ANY_MACHINE_MIN_CLI) < 0 || (o.change && compareVersions(d.cli_version || "0.0.0", CHANGE_MIN_CLI) < 0)) continue;
    const reading = asleep ? null : await readingOf(ctx, d, o.now);
    if (asleep) asleepToo.push(d.device_id);
    if (asleep || shortOfRoom(machineHoldRow(d, devices), reading, o.now)) { full.push(place); continue; }
    // Among those with usage left, one that has not said whether it can push comes after every one that said it can: it may
    // find out only at its start, and three such in a row end the run (chg-282, 2027-01-02).
    const unsaid = o.needs.includes(PUSH_NEED) && pushAccess(d, o.origin) !== true ? 1 : 0;
    fit.push({ place, unsaid, rank: await reluctance(ctx, d, reading, o.now) });
  }
  fit.sort((a, b) => a.rank[0] - b.rank[0] || a.unsaid - b.unsaid || (a.rank.map((r, i) => r - b.rank[i]).find((d) => d !== 0) ?? 0));
  const best = fit[0];
  // The best left is out of usage, overloaded or carries a full load: it takes this one, and the next should find more room.
  if (best) return { ...best.place, ...(best.rank.slice(0, 4).some(Boolean) || best.rank[4] >= FULL_RUNS ? { crowded: true as const, asleep: asleepToo } : {}) };
  return full[0] ? { refusal: "no machine has room for the change right now", waits: { project_path: full[0].project_path }, asleep: asleepToo } : none;
}

/** The order that starts a run on a machine (runMachine.queueRunOnDaemon), handed in so this stays a leaf. */
type Queue = (device: string) => Promise<void>;

/** Puts a pending run on a machine, as if new. */
async function putOn(ctx: Ctx, run: any, place: Extract<DevicePlace, { device: string }>, tried: string[], now: number, queue: Queue): Promise<void> {
  const { waiting: _, ...anywhere } = run.anywhere;
  await ctx.db.patch(run._id, {
    status: "pending", current_node_id: undefined, fail_reason: undefined, node_statuses: (run.node_statuses ?? []).filter((n: Station) => n.node_id !== "start"),
    runner_device: place.device, project_path: place.project_path, anywhere: { ...anywhere, tried, bound: undefined }, updated_at: now,
  });
  await queue(place.device);
}

const askOf = (run: any, tried: string[], now: number): Ask => ({ origin: run.anywhere.origin, needs: run.anywhere.needs, tried, change: !!run.change_id, now });

/** Starts a run that waits for room as soon as a machine has some, and has the pool grow while none does. True when it started. */
export async function placeWaiting(ctx: Ctx, run: any, now: number, queue: Queue): Promise<boolean> {
  if (run.status !== "pending" || !run.anywhere?.waiting) return false;
  const place = await placeAnywhere(ctx, run.user_id, askOf(run, run.anywhere.tried, now));
  if ("refusal" in place || place.crowded) await growPool(ctx, run.user_id, { team: run.team_id, origin: run.anywhere.origin, asleep: place.asleep }, now);
  if ("refusal" in place) return false;
  await putOn(ctx, run, place, run.anywhere.tried, now, queue);
  return true;
}

/**
 * A run codecast placed itself, whose machine could not start it, goes to the next one: true when it did. The run is
 * back to pending as if new, and stays the same run to its session. False for a run somebody placed by name, one that
 * got past its start, or one no other machine can take. `silent`: the machine reported nothing, so the run is taken
 * from it only when it never took the order, or is bound (bindStart).
 */
export async function moveStart(ctx: Ctx, run: any, now: number, o: { queue: Queue; silent?: boolean }): Promise<boolean> {
  if (!run.anywhere || run.anywhere.waiting || !run.placed_change || !onlyStarted(run)) return false;
  const tried = [...new Set([...run.anywhere.tried, ...(run.runner_device ? [run.runner_device] : [])])] as string[];
  if (tried.length >= START_TRIES) return false;
  const waiting: any[] = await ctx.db.query("daemon_commands").withIndex("by_user_pending", (q: any) => q.eq("user_id", run.user_id).eq("executed_at", undefined)).take(500);
  const orders = waiting.filter((c) => c.command === "run_workflow" && c.args?.includes(String(run._id)));
  const untaken = orders.length > 0 && orders.every((c) => !c.claimed_device && !c.claimed_at);
  if (o.silent && !untaken && run.anywhere.bound !== run.runner_device) return false;
  const place = await placeAnywhere(ctx, run.user_id, askOf(run, tried, now));
  if ("refusal" in place) return false;
  const failed = run.runner_device ? await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", run.user_id).eq("device_id", run.runner_device)).first() : null;
  if (failed) await ctx.db.patch(failed._id, { start_failed_at: now });
  // The first machine's order, when it never took it: back online later, it would start the run a second time.
  for (const c of orders) await ctx.db.patch(c._id, { executed_at: now, result: "The run moved to another machine" });
  await putOn(ctx, run, place, tried, now, o.queue);
  return true;
}

/**
 * A start its machine never took goes back to waiting for a machine, and onto the best one there is now: true when it
 * left. Never took: the order expired unread (a machine quiet for five minutes misses it even when it comes back), or it
 * is unread still and the machine is offline. Left alone it stood half an hour and failed (chg-258, 2027-01-02).
 */
export async function leaveUntaken(ctx: Ctx, run: any, now: number, queue: Queue): Promise<boolean> {
  if (run.status !== "pending" || !run.anywhere || run.anywhere.waiting || run.anywhere.bound || !run.runner_device || !onlyStarted(run)) return false;
  const machine = await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", run.user_id).eq("device_id", run.runner_device)).first();
  const offline = !machine || !isDeviceOnline(machine, now);
  const old = now - run.updated_at >= DAEMON_COMMAND_TTL_MS;
  if (!offline && !old) return false;
  const unread: any[] = await ctx.db.query("daemon_commands").withIndex("by_user_pending_device", (q: any) => q.eq("user_id", run.user_id).eq("executed_at", undefined).eq("target_device_id", run.runner_device)).take(500);
  const orders = unread.filter((c) => c.command === "run_workflow" && c.args?.includes(String(run._id)));
  // Only the newest order is this placement's: one withdrawn from the machine before closed in the same instant it was placed.
  const closed = await runWorkflowCommandsSince(ctx, run, run.updated_at);
  const order = [...orders, ...closed].sort((a, b) => b._creationTime - a._creationTime)[0];
  // A claimed one was read, also when it expired before its machine said more: its runner may still come.
  if (!order || order.claimed_at || order.claimed_device || (order.executed_at && order.error !== "expired_ttl")) return false;
  for (const c of orders) await ctx.db.patch(c._id, { executed_at: now, result: "The run moved to another machine" });
  // It missed an order, so it is chosen only after the others for a while.
  if (machine) await ctx.db.patch(machine._id, { start_failed_at: now });
  const left = { runner_device: undefined, anywhere: { ...run.anywhere, waiting: now }, updated_at: now };
  await ctx.db.patch(run._id, left);
  await placeWaiting(ctx, { ...run, ...left }, now, queue);
  return true;
}
