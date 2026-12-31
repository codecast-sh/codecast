// Where a line run works (the-line-end-to-end.md LE6): the runner's machines
// that offer a checkout of the role's repository (devices.line_slots), each
// with its own number of runs at once. The role's folder names the checkout
// on the machine it was seated from; its origin, read from that machine's git
// plane, names the repository, and the subpath under the repository root
// names the same folder on every machine in the pool.
//
// A runner with no such machine takes the team's pool: the machines any member
// of the role's team offers for that repository. A run placed on another
// account's machine runs and bills as that account, the way any session placed
// on a teammate's machine does, and the seat's person stays its owner, so its
// cards reach who they reach on the seat's own machine (orgLine.startRoleRun).
import { fromConvexAgentType, isRecordsReservation, machineHoldRow, normalizeGitOrigin, pathUnderRoot, signedOutAgents, worktreeOfPath } from "@codecast/shared/contracts";
import { claudeSignedOut, isDeviceOnline } from "../ccAccountsShared";
import { pickOwnerDevice } from "../deviceRouting";
import { graphOfVersion, versionToPin } from "./runGraph";

type Ctx = { db: any };

/** `held`: an operator holds the machine from line runs (devices.line_hold), or it is reserved for its records, so its `runs` is 0. `no_rounds`: its owner
 *  set it to take no check rounds, so it is 0 for a flow that has one. */
export type LineSlot = { device: string; user: string; root: string; runs: number; working: number; held?: true; no_rounds?: true };
/** A machine that offers the checkout and takes no runs now: `missing` is the sign-in it lacks, null when it is offline. */
export type MachineOut = { device: any; missing: { agent: string; login: string } | null };
export type LinePool = { origin: string; subpath: string; slots: LineSlot[]; out: MachineOut[] };

// A run works while it is pending or running. A run paused at its card, or
// running but blocked on a person's answer, uses no machine.
export const WORKING_RUN_STATUSES = ["pending", "running"] as const;

// A read-only pass (the live flow's view, liveFlows.liveFlowView) counts each
// machine's working runs, and each runner's own, once. Loads are keyed by seat
// and by the agents a flow needs, so leads seated in different folders of one
// checkout, and the view's own count beside its queue's, would each read every
// run on the same machines and every run's task again: Union's view read past
// the 100 MB a query may (Nov 22). A sweep plans through a pass, since its
// planning writes nothing, but starts its runs outside one: each start's check
// (orgLine slotStillFree) must count the runs started before it.
const passes = new WeakMap<object, Map<string, Promise<unknown>>>();

/** A ctx for one read-only pass: what readOnce reads through it is read once. */
export function readOnlyPass<C extends object>(ctx: C): C {
  const pass = Object.create(ctx) as C;
  passes.set(pass, new Map());
  return pass;
}

/** `read`, once per read-only pass and key, and every time outside one. */
export function readOnce<T>(ctx: object, key: string, read: () => Promise<T>): Promise<T> {
  const memo = passes.get(ctx);
  if (!memo) return read();
  if (!memo.has(key)) memo.set(key, read());
  return memo.get(key) as Promise<T>;
}

/** Runs of `runner` that wait on a blocking decision: they hold no slot. */
export async function runsWaitingOnAPerson(ctx: Ctx, runner: string): Promise<Set<string>> {
  const asked: any[] = await ctx.db
    .query("session_decisions")
    .withIndex("by_user_status", (q: any) => q.eq("user_id", runner).eq("status", "pending"))
    .collect();
  return new Set(asked.filter((d) => d.blocking && d.workflow_run_id).map((d) => String(d.workflow_run_id)));
}

/**
 * Whether a line run uses a machine slot: a role's run (a cause's, or a judge
 * diagnosis with no task) or any run with a task or a change, unless it is parked. A run
 * at a blocking decision is parked (`waiting`, runsWaitingOnAPerson), and so
 * is one whose task holds an open wait (a time, a PR, a decision:
 * task-graph.md TG2): its hand sleeps until the wait clears, like a run at a
 * card, and the runner does not kill it at the node's timeout. So is a run at
 * a station its flow marks `parks` (a wait for an eval wallet's room): it takes
 * a slot again once it moves on.
 */
export async function holdsSlot(ctx: Ctx, run: any, waiting: Set<string>): Promise<boolean> {
  if (!(run.org_role_id || run.task_id || run.change_id) || waiting.has(String(run._id))) return false;
  if (await parkedAtStation(ctx, run)) return false;
  const task = run.task_id ? await ctx.db.get(run.task_id) : null;
  return !task?.waiting_since;
}

// The stations that park in each flow version and shared graph doc, read once:
// a version never changes, its snapshot is too large to read per run, and many
// versions share one workflow_version_graphs document (avoiding repeat reads).
const parkingStations = new Map<string, Set<string>>();
const parkingByGraph = new Map<string, Set<string>>();
// flowVersions.ts MAX_RUN_VERSIONS (24) plus graph_version_id (1).
const MAX_PINNED_VERSIONS = 25;

/** Whether `run` stands at a station that parks in a flow version it is pinned to (library flow_versions or repo-file graph_version_id). */
async function parkedAtStation(ctx: Ctx, run: any): Promise<boolean> {
  if (!run.current_node_id) return false;
  const versionIds: string[] = [
    ...(run.graph_version_id ? [String(run.graph_version_id)] : []),
    ...(run.flow_versions ?? []).map((fv: any) => String(fv.version_id)),
  ];
  for (const key of [...new Set(versionIds)].slice(0, MAX_PINNED_VERSIONS)) {
    let parks = parkingStations.get(key);
    if (!parks) {
      const id = ctx.db.normalizeId?.("workflow_versions", key) ?? key;
      const version = await ctx.db.get(id);
      if (!version) continue;
      const graphKey = version.graph_id ? String(version.graph_id) : null;
      parks = graphKey ? parkingByGraph.get(graphKey) : undefined;
      if (!parks) {
        const graph = await graphOfVersion(ctx, version);
        parks = new Set((graph?.nodes ?? []).filter((n: any) => n.parks).map((n: any) => String(n.id)));
        if (graphKey) parkingByGraph.set(graphKey, parks);
      }
      parkingStations.set(key, parks);
    }
    if (parks.has(String(run.current_node_id))) return true;
  }
  return false;
}

/** Rows flowRunsAt reads at most for one station, matching or not: other flows' runs at a station of the same name are
 *  read and skipped, and a station crowded with them must not read the whole set. */
export const ROOM_SCAN_MAX = 500;

/**
 * How many of a flow's working runs stand at `station`, counting no further than `stopAt`: one index range per
 * status (workflow_runs by_workspace_status_node), left as soon as the count reaches `stopAt` or ROOM_SCAN_MAX rows
 * were read. A run is the flow's when it runs the flow's workflow or a variant pinned to it (flow_versions).
 */
export async function flowRunsAt(ctx: Ctx, workspace: string, workflowId: string, station: string, stopAt: number): Promise<number> {
  let n = 0;
  let read = 0;
  if (stopAt <= 0) return 0;
  for (const status of WORKING_RUN_STATUSES) {
    const range = ctx.db.query("workflow_runs").withIndex("by_workspace_status_node", (q: any) => q.eq("workspace", workspace).eq("status", status).eq("current_node_id", station));
    for await (const r of range as AsyncIterable<any>) {
      if (String(r.workflow_id) === workflowId || (r.flow_versions ?? []).some((fv: any) => String(fv.workflow_id) === workflowId)) n++;
      if (n >= stopAt || ++read >= ROOM_SCAN_MAX) return n;
    }
  }
  return n;
}

/**
 * The agents a flow's stations start: each agent or prompt station's own, and the runner's default (Claude) for one
 * that names none, spelled as the runner spells them (cli runner.ts waitOnStation).
 */
export function flowAgents(nodes: readonly { type?: string; agent?: string }[] | null | undefined): string[] {
  const agents = (nodes ?? []).filter((n) => n.type === "agent" || n.type === "prompt").map((n) => fromConvexAgentType(String(n.agent || "claude").toLowerCase()));
  return [...new Set(agents)].sort();
}

/** The machine slot a change run's check round takes (cli machineCaps.ts ROUND_SLOT), which a machine can offer none of. */
export const ROUND_SLOT = "change_checks";
/** In a flow's needs: a machine that takes check rounds. */
export const ROUND_NEED = `slot:${ROUND_SLOT}`;

/** What a flow needs of the machine its run goes to: a sign-in for each of its agents (flowAgents), and a place for a check round when one of its stations takes one. */
export function flowNeeds(nodes: readonly { type?: string; agent?: string; machine_slot?: string }[] | null | undefined): string[] {
  return [...flowAgents(nodes), ...((nodes ?? []).some((n) => n.machine_slot === ROUND_SLOT) ? [ROUND_NEED] : [])];
}

/** Whether a run with these needs would wait on `device` for a check round it never gets: its owner set it to none. */
export const takesNoRounds = (device: any, needs: readonly string[] | undefined): boolean =>
  !!needs?.includes(ROUND_NEED) && device?.settings?.change_checks_per_machine === 0;

/** Of what a role's own line flow needs, the place for a check round: asked of every machine its runs may go to, by whichever start (orgLine.lineLoadFor). */
export async function lineRoundNeeds(ctx: Ctx, runner: string, slug: string): Promise<string[]> {
  return readOnce(ctx, `line:${runner}|${slug}`, async () => {
    const flow = await ctx.db.query("workflows").withIndex("by_user_slug", (q: any) => q.eq("user_id", runner).eq("slug", slug)).first();
    const nodes = flow ? ((await graphOfVersion(ctx, await versionToPin(ctx, flow._id)))?.nodes ?? flow.nodes) : null;
    return flowNeeds(nodes).filter((n) => n === ROUND_NEED);
  });
}

/** takesNoRounds of the machine a seat's runs go to when no pool takes them: the one its runner's folder is on (workflow_runs.queueRunOnDaemon). */
export async function seatTakesNoRounds(ctx: Ctx, seat: { runner: string; project_path: string | undefined; standing: any }, needs: readonly string[], now: number): Promise<boolean> {
  if (!needs.includes(ROUND_NEED) || !seat.project_path) return false;
  const devices: any[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", seat.runner)).collect();
  const gitRoot = seat.standing?.project_path === seat.project_path ? seat.standing.git_root : undefined;
  const target = pickOwnerDevice(devices, { projectPath: seat.project_path, gitRoot, ownerDeviceId: seat.standing?.owner_device_id ?? null }, now);
  return takesNoRounds(devices.find((d) => d.device_id === target), needs);
}

/**
 * The first of `needs` a machine reports it cannot start, and what it needs to: a run placed there would fail at that
 * agent's station. Claude counts as signed out when the machine's accounts hold none its sessions can launch on
 * (claudeSignedOut); another agent when its CLI has no sign-in there (devices.cloud_agent_blocks). Both come from the
 * heartbeat, so the machine takes runs again once it reports a sign-in.
 */
export function missingAgentOn(device: { cloud_agent_blocks?: any[] | null; cc_accounts?: any }, needs: readonly string[] | undefined, now = Date.now()): { agent: string; login: string } | null {
  if (!needs?.length) return null;
  if (needs.includes("claude") && claudeSignedOut(device.cc_accounts, now)) return { agent: "claude", login: "claude auth login" };
  return signedOutAgents(device.cloud_agent_blocks).find((b) => needs.includes(b.agent)) ?? null;
}

/** The runs a device's line slot takes at once: none while an operator holds the device (linePool.holdLine). */
export const slotRuns = (device: { line_hold?: unknown; reserved_for?: string | null }, slot: { runs: number }): number => (lineHeld(device) ? 0 : slot.runs);
/** Held from line runs: by an operator (devices.line_hold), or as a machine reserved for its records, which takes no new run. */
export const lineHeld = (device: { line_hold?: unknown; reserved_for?: string | null }): boolean => !!device.line_hold || isRecordsReservation(device);

/** The runner's devices that offer any line checkout: their runs are counted by the pool, not the runner's own cap. */
export async function poolDeviceIds(ctx: Ctx, runner: string): Promise<Set<string>> {
  const devices: any[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", runner)).collect();
  return new Set(devices.filter((d) => d.line_slots?.length).map((d) => String(d.device_id)));
}

/** The slots the runs on a machine use now: a run waiting on a person, parked, or with no role or task uses none. */
export function deviceWorking(ctx: Ctx, device: string, waiting: Set<string>): Promise<number> {
  return readOnce(ctx, `device:${device}`, () => countDeviceWorking(ctx, device, waiting));
}

async function countDeviceWorking(ctx: Ctx, device: string, waiting: Set<string>): Promise<number> {
  let working = 0;
  for (const status of WORKING_RUN_STATUSES) {
    const runs: any[] = await ctx.db
      .query("workflow_runs")
      .withIndex("by_runner_device_status", (q: any) => q.eq("runner_device", device).eq("status", status))
      .collect();
    for (const r of runs) if (await holdsSlot(ctx, r, waiting)) working++;
  }
  return working;
}

/** The members of a team, the people whose machines make up its line pool. */
async function teamMemberIds(ctx: Ctx, teamId: string): Promise<string[]> {
  const rows: any[] = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect();
  return [...new Set(rows.map((m) => String(m.user_id)))];
}

/** The repository a machine reports for a folder: its deepest checkout that holds it. */
export function checkoutOriginOf(device: { git_plane?: Array<{ root: string; origin?: string }> | null } | null, folder: string | undefined): string | null {
  const held = (device?.git_plane ?? []).filter((g) => g.origin && folder && pathUnderRoot(folder, g.root)).sort((a, b) => b.root.length - a.root.length)[0];
  return held ? normalizeGitOrigin(held.origin!) : null;
}

/** A checkout as a session recorded it: its root and its remote. */
export type RecordedRepo = { git_root?: string | null; git_remote_url: string };

/** Why a role has no pool: nothing says which repository its folder holds, no machine offers that repository for line
 *  runs, or every machine that does is `out` (offline, or without the sign-in of an agent the flow needs). */
export type PoolGap =
  | { gap: "no_repository"; folder?: string }
  | { gap: "no_machines"; origin: string; /** The role's own folder is in that repository, so its runner's machine can take the run. */ seated?: true }
  | { gap: "all_out"; origin: string; out: MachineOut[] };

type PoolAsk = {
  runner: string;
  project_path: string | undefined;
  now: number;
  team_id?: string | null;
  needs?: readonly string[];
  known?: Map<string, LineSlot>;
  /** The repository the run's flow belongs to (flowRoute.flowRepository): it names the pool, and the folder only a
   *  subpath when it is in that same repository. */
  repository?: string;
  /** What the role's sessions recorded of the folder, read only when no machine of the runner reports it. */
  recorded?: () => Promise<RecordedRepo | null>;
};

/**
 * The pool for a role whose folder is `project_path`: the runner's online machines that offer its repository, else,
 * when the runner has none and the role belongs to a team, the team's (every member's). A machine that cannot start one
 * of the agents the run's flow needs (`needs`: flowAgents) is no slot of it, so a runner whose own machines all lack one
 * takes the team's pool. With neither, the gap says why.
 *
 * The repository is the one the runner's machines report for the folder, else the one the role's sessions recorded: a
 * machine reports its checkouts with live sessions and the main checkouts among its project folders, and a lead's
 * folder can be in neither, or on a machine that is gone (Union's
 * @agent-quality, Dec 20: 14 runs started nowhere and a fix refused while the line's machines offered its repository).
 */
export async function findLinePool(ctx: Ctx, o: PoolAsk): Promise<LinePool | PoolGap> {
  const { project_path: folder = "", now, needs } = o;
  if (!folder && !o.repository) return { gap: "no_repository" };
  const devices: any[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", o.runner)).collect();
  let checkout: { root: string; origin: string } | null = null;
  for (const d of devices) {
    for (const g of d.git_plane ?? []) {
      if (!folder || !g.origin || !pathUnderRoot(folder, g.root) || (checkout && checkout.root.length >= g.root.length)) continue;
      checkout = { root: g.root, origin: g.origin };
    }
  }
  if (!checkout && folder) {
    const seen = await o.recorded?.();
    // A session moved between machines can keep its old root: its folder is then the checkout itself.
    if (seen) checkout = { root: seen.git_root && pathUnderRoot(folder, seen.git_root) ? seen.git_root : folder, origin: seen.git_remote_url };
  }
  const seated = checkout && normalizeGitOrigin(checkout.origin);
  const origin = o.repository ?? seated;
  if (!origin) return { gap: "no_repository", folder };
  // A worktree no row names is found through its main checkout: the folder is then the one inside the worktree.
  const worktree = worktreeOfPath(folder)?.path;
  const top = checkout && worktree && pathUnderRoot(worktree, checkout.root) ? worktree : checkout?.root;
  const subpath = top && seated === origin ? folder.slice(top.length).replace(/^\/+/, "") : "";
  const offers = (d: any) => (d.line_slots ?? []).some((s: any) => s.origin === origin);
  const outOf = (ds: any[]) => ds.filter(offers).map((device) => ({ device, missing: isDeviceOnline(device, now) ? missingAgentOn(device, needs, now) : null })).filter((d) => d.missing || !isDeviceOnline(d.device, now));
  const own = await slotsFor(ctx, devices, origin, now, needs, o.known);
  if (own.length) return { origin, subpath, slots: own, out: outOf(devices) };
  const team: any[] = [];
  for (const member of o.team_id ? await teamMemberIds(ctx, o.team_id) : []) {
    if (member === o.runner) continue;
    team.push(...await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", member)).collect());
  }
  const shared = await slotsFor(ctx, team, origin, now, needs, o.known);
  const out = [...outOf(devices), ...outOf(team)];
  if (shared.length) return { origin, subpath, slots: shared, out };
  return out.length ? { gap: "all_out", origin, out } : { gap: "no_machines", origin, ...(seated === origin ? { seated: true as const } : {}) };
}

/** `known`: the machines a pass already read (orgLine passSlots), by device and origin; a slot taken through one pool is taken in all. */
async function slotsFor(ctx: Ctx, devices: any[], origin: string, now: number, needs?: readonly string[], known?: Map<string, LineSlot>): Promise<LineSlot[]> {
  const waiting = new Map<string, Set<string>>();
  const slots: LineSlot[] = [];
  for (const row of devices) {
    // Kept for its records under any of its device ids (machineHoldRow), as the run's start asks (runMachine.queueRunOnDaemon).
    const d = { ...row, reserved_for: machineHoldRow(row, devices).reserved_for };
    if (!isDeviceOnline(d, now) || missingAgentOn(d, needs, now)) continue;
    // As a held machine is: in the pool with no room, for this flow alone, so what the pass knows of it stays as it is.
    const add = (s: LineSlot) => slots.push(takesNoRounds(d, needs) ? { ...s, runs: 0, no_rounds: true } : s);
    const seen = known?.get(`${d.device_id}|${origin}`);
    if (seen) { add(seen); continue; }
    // A slot with no runs (a spent account, a full disk, an operator's hold) keeps its machine in the pool with no room,
    // so the run waits for a slot instead of falling back to the runner's own machine (Oct 24: 7 of 10 runs landed on
    // the laptop).
    const slot = (d.line_slots ?? []).find((s: any) => s.origin === origin);
    if (!slot) continue;
    const user = String(d.user_id);
    // A run's decisions are asked by its sessions, which run as the machine's account.
    if (!waiting.has(user)) waiting.set(user, await runsWaitingOnAPerson(ctx, user));
    const read: LineSlot = { device: String(d.device_id), user, root: slot.root, runs: slotRuns(d, slot), working: await deviceWorking(ctx, String(d.device_id), waiting.get(user)!), ...(lineHeld(d) ? { held: true as const } : {}) };
    known?.set(`${d.device_id}|${origin}`, read);
    add(read);
  }
  return slots;
}

export const poolFree = (pool: LinePool): number => pool.slots.reduce((n, s) => n + Math.max(0, s.runs - s.working), 0);
export const poolCap = (pool: LinePool): number => pool.slots.reduce((n, s) => n + s.runs, 0);
export const poolWorking = (pool: LinePool): number => pool.slots.reduce((n, s) => n + s.working, 0);

/** The slot with the most free runs, and the run's folder there; null when every slot is full. Counts the run on it. */
export function takeSlot(pool: LinePool): { device: string; user: string; project_path: string } | null {
  const slot = [...pool.slots].sort((a, b) => (b.runs - b.working) - (a.runs - a.working))[0];
  if (!slot || slot.runs - slot.working <= 0) return null;
  slot.working++;
  return { device: slot.device, user: slot.user, project_path: pool.subpath ? `${slot.root.replace(/\/+$/, "")}/${pool.subpath}` : slot.root };
}
