// What a role's next run meets: the pool or the machine it would work on, how
// full that is, and the slot a start takes there (LE6). The line's sweep and
// queue (orgLine.ts), the live flow (liveFlows.ts) and every start outside
// them admit through these.
import type { Id } from "../_generated/dataModel";
import { recordedRepoForFolder } from "./checkoutRepository";
import { flowRepository } from "./flowRoute";
import { graphOfVersion, versionToPin } from "./runGraph";
import { findLinePool, flowNeeds as needsOfNodes, ROUND_NEED, seatRefuses, holdsSlot, poolCap, poolDeviceIds, poolFree, poolWorking, runsWaitingOnAPerson, takeSlot, WORKING_RUN_STATUSES, type LinePool, type LineSlot, type PoolGap } from "./linePlacement";
import { readOnce } from "./ownDevice";
import { outWords, poolGapWords } from "./poolGap";
import { PUSH_NEED } from "./pushAccess";
import { recordsHoldOn } from "./recordsMachine";
import { checkoutDevice } from "./runMachine";
import { SEAT_RUNNER_LEFT, seatPlace, seatRunnerStands } from "./seatPlace";

type Ctx = { db: any };

/** A pool machine for a run (lib/linePlacement.takeSlot): its device, the account it runs as, and the role's folder in its checkout. */
export type RunPlace = { device: string; user?: string; project_path: string };

// LE6: how many line runs may work at once on one runner's own machine when
// no machine of theirs offers the role's checkout (lib/linePlacement). It is
// usually a laptop its person works on, and twelve line runs put one at load
// 192 (2026-10-23), so it takes a small share and the pool takes the volume.
// Decisions waiting for an answer hold nothing back, so this or the pool's
// slots are all that stands between a sweep and thousands of sessions.
export const LINE_RUNS_PER_RUNNER = 4;

export type RunnerLoad = { runner: string; working: number; cap: number };

// Where a role's runs work: its runner and its folder (seatPlace).
export async function seatOf(ctx: Ctx, role: any): Promise<{ runner: string; project_path: string | undefined; standing: any }> {
  const anchor = role.anchor_id ? await ctx.db.get(role.anchor_id) : null;
  const standing = anchor?.conversation_id ? await ctx.db.get(anchor.conversation_id) : null;
  const place = seatPlace(role, standing);
  return { runner: String(place.runner_user_id), project_path: place.project_path, standing };
}

/** What a run asks of the machines it may start on: the agents its flow starts (flowAgents), and the repository its flow
 *  belongs to (flowRoute.flowRepository), when it names one. `clash`: why its flow cannot be told from another of the
 *  same name (orgLine.flowOfStart), so it starts nowhere. */
export type RunAsk = { needs?: readonly string[]; repository?: string; clash?: string };

/** The agents, check-round place and push a run of `flow` needs: from the version it pins (runGraph.ts), never the row
 *  as another checkout last pushed it. Read once a read-only pass. */
export const flowNeeds = (ctx: Ctx, flow: any): Promise<string[]> =>
  readOnce(ctx, `flow_needs:${flow._id}`, async () => needsOfNodes((await graphOfVersion(ctx, await versionToPin(ctx, flow._id)))?.nodes ?? flow.nodes));

/** What a run of `flow` asks of its machines. With no repository it keeps the old agent admission, but a check round
 *  still asks for a machine that takes rounds, and a landing for one that can push, including when it stays where its role sits. */
export async function askOfFlow(ctx: Ctx, flow: any): Promise<RunAsk> {
  const repository = flowRepository(flow);
  const needs = flow ? await flowNeeds(ctx, flow) : [];
  return repository ? { repository, needs } : { needs: needs.filter((n) => n === ROUND_NEED || n === PUSH_NEED) };
}

/** The pool a role's runs take, or why it has none (linePlacement.findLinePool). */
export async function rolePool(ctx: Ctx, role: any, now: number, { needs, repository }: RunAsk = {}, known?: Map<string, LineSlot>, at?: Awaited<ReturnType<typeof seatOf>>): Promise<LinePool | PoolGap> {
  const { runner, project_path, standing } = at ?? await seatOf(ctx, role);
  const recorded = async () => (standing?.git_remote_url ? standing : recordedRepoForFolder(ctx, runner as Id<"users">, project_path ?? null));
  return findLinePool(ctx, { runner, project_path, now, team_id: role.team_id ? String(role.team_id) : null, needs, repository, known, recorded });
}

// LE6: the line runs working now on `runner`'s own machine: every run a role
// run by `runner` started (a cause's, or one with no task, like a judge
// diagnosis), plus runs with a task its standing session spawned (from before
// org_role_id), minus those waiting on a blocking decision and
// those on a pool machine, which its slots count, and those that run on
// another account's machine (the team's pool). Every role counts, paused and
// retired ones too: their runs still use the machine.
export function runnerLoad(ctx: Ctx, runner: string, roles?: any[]): Promise<RunnerLoad> {
  return readOnce(ctx, `runner:${runner}`, () => countRunnerLoad(ctx, runner, roles));
}

async function countRunnerLoad(ctx: Ctx, runner: string, roles?: any[]): Promise<RunnerLoad> {
  const all: any[] = roles ?? await ctx.db.query("org_roles").collect();
  const waiting = await runsWaitingOnAPerson(ctx, runner);
  const pooled = await poolDeviceIds(ctx, runner);
  const working = new Set<string>();
  for (const role of all) {
    const anchor = role.anchor_id ? await ctx.db.get(role.anchor_id) : null;
    const standing = anchor?.conversation_id ?? null;
    if (String(seatPlace(role, standing ? await ctx.db.get(standing) : null).runner_user_id) !== runner) continue;
    for (const status of WORKING_RUN_STATUSES) {
      const runs: any[] = await ctx.db
        .query("workflow_runs")
        .withIndex("by_org_role_status", (q: any) => q.eq("org_role_id", role._id).eq("status", status))
        .collect();
      if (standing) {
        runs.push(...await ctx.db
          .query("workflow_runs")
          .withIndex("by_spawner_status", (q: any) => q.eq("spawner_conversation_id", standing).eq("status", status))
          .collect());
      }
      for (const run of runs) {
        if (String(run.user_id) !== runner || pooled.has(String(run.runner_device ?? ""))) continue;
        if (await holdsSlot(ctx, run, waiting)) working.add(String(run._id));
      }
    }
  }
  return { runner, working: working.size, cap: LINE_RUNS_PER_RUNNER };
}

/**
 * A pool's working runs live only on its slots, which a pass shares among every pool on the same machines, so a pool
 * load keeps no count of its own (loadWorking reads it); the runner's own machine keeps its count on the load.
 */
export type LineLoad = { runner: string; cap: number; pool: LinePool } | (RunnerLoad & { pool: null; /** Why nothing takes a run, the runner's own machine included: its flow's machines are out (heldGap), its flow's name is taken twice, the repository refuses that machine's pushes, or the seat's person left the team. It waits. */ gap?: string; /** Why this role's runs may not start on the runner's own machine (ownMachineHold): they wait. */ closed?: string });
export const loadWorking = (load: LineLoad): number => (load.pool ? poolWorking(load.pool) : load.working);
/** Loads read once per pass and shared by every start in it, keyed by runner, folder and what the run asks. */
export type LineLoads = Map<string, LineLoad>;

/**
 * A gap that holds a run whose flow names its repository. Line machines are opt in, so with none declared for the
 * repository a role that works in it keeps its runner's own machine. Machines that are declared and out (offline, or
 * signed out) hold it: they are where its runs go, and they come back.
 */
const heldGap = (found: LinePool | PoolGap, repository: string | undefined): found is Exclude<PoolGap, { gap: "no_repository" }> =>
  !!repository && "gap" in found && found.gap !== "no_repository" && !(found.gap === "no_machines" && found.seated);

/** Whether a run whose flow names `repository` may start with no pool machine picked for it, on its runner's own. */
export async function ownMachineTakes(ctx: Ctx, role: any, now: number, repository: string | undefined): Promise<boolean> {
  if (!repository) return true;
  const found = await rolePool(ctx, role, now, { repository });
  return "gap" in found && !heldGap(found, repository);
}

/**
 * Why a run of the role with no pool machine picked for it waits, or null: the machine it would go to (checkoutDevice,
 * as runMachine.queueRunOnDaemon picks it) is kept for its records. Told by role, since two roles of one runner can sit
 * on different machines.
 */
export async function ownMachineHold(ctx: Ctx, role: any, at?: Awaited<ReturnType<typeof seatOf>>): Promise<string | null> {
  const { runner, project_path, standing } = at ?? await seatOf(ctx, role);
  const user = runner as Id<"users">;
  return project_path ? recordsHoldOn(ctx, user, await checkoutDevice(ctx, user, { project_path, spawner_conversation_id: standing?._id })) : null;
}

/**
 * The load a role's next run meets: its pool's slots when a machine of its runner, else of its team, offers its
 * checkout; else its runner's own machine. Every pool machine must be able to start the agents the run needs. A run
 * whose flow names its repository takes that repository's machines, or the runner's own when none is declared for it
 * and the role works in it; else it has no room anywhere (`gap`). Nor has a role whose runs would go to a machine of
 * the runner's that is kept for its records (`closed`).
 */
export async function lineLoadFor(ctx: Ctx, role: any, now: number, loads: LineLoads = new Map(), roles?: any[], ask: RunAsk = {}): Promise<LineLoad> {
  const seat = await seatOf(ctx, role);
  const load = await sharedLoad(ctx, role, seat, now, loads, roles, ask);
  if (load.pool || load.gap) return load;
  const closed = await readOnce(ctx, `own_hold:${role._id}`, () => ownMachineHold(ctx, role, seat));
  return closed ? { runner: seat.runner, working: 0, cap: 0, pool: null, closed } : load;
}

/** The load every role of this seat's runner, folder and ask shares in a pass. */
async function sharedLoad(ctx: Ctx, role: any, seat: Awaited<ReturnType<typeof seatOf>>, now: number, loads: LineLoads, roles: any[] | undefined, ask: RunAsk): Promise<LineLoad> {
  const key = `${seat.runner}|${seat.project_path ?? ""}|${role.team_id ?? ""}|${ask.needs?.join(",") ?? ""}|${ask.repository ?? ""}|${ask.clash ?? ""}`;
  const known = loads.get(key);
  if (known) return known;
  // The seat's person left the team: its runs have no machine until the role is moved to a member's.
  const gap = (await seatRunnerStands(ctx, role, seat.runner)) ? ask.clash : `@${role.handle}'s seat has no machine. ${SEAT_RUNNER_LEFT}`;
  if (gap) {
    const none: LineLoad = { runner: seat.runner, working: 0, cap: 0, pool: null, gap };
    loads.set(key, none);
    return none;
  }
  const found = await rolePool(ctx, role, now, ask, passSlots(loads), seat);
  const pool = "gap" in found ? null : found;
  let load: LineLoad;
  if (pool) load = { runner: seat.runner, cap: poolCap(pool), pool };
  else if (heldGap(found, ask.repository)) load = { runner: seat.runner, working: 0, cap: 0, pool: null, gap: poolGapWords(found, "its flow") };
  else {
    // Every role seated on this runner with no pool shares the one machine: one load, read once, claimed through any of them.
    const own = `runner:${seat.runner}`;
    load = loads.get(own) ?? { ...await runnerLoad(ctx, seat.runner, roles), pool: null };
    loads.set(own, load);
    const refused = await seatRefuses(ctx, seat, ask.needs ?? [], now, ask.repository);
    if (refused) load = { ...load, cap: 0, ...("no_push" in refused ? { working: 0, gap: outWords({ device: refused.no_push, missing: null, no_push: true }) } : {}) };
  }
  loads.set(key, load);
  return load;
}

/**
 * A pass's pool machines, each read once and shared by every pool it is in. Roles seated in different folders of one
 * repository each have a pool of their own, and each once read every run on every machine again: Union's ~2,500 runs
 * parked at its merge queue, read for each of its 62 roles, went past the 100 MB a query may read (Nov 22).
 */
const slotsByPass = new WeakMap<LineLoads, Map<string, LineSlot>>();
function passSlots(loads: LineLoads): Map<string, LineSlot> {
  let slots = slotsByPass.get(loads);
  if (!slots) slotsByPass.set(loads, (slots = new Map()));
  return slots;
}

export const freeSlots = (load: LineLoad): number => (load.pool ? poolFree(load.pool) : load.cap - load.working);

/** Why nothing takes a run at this load however many others end, or undefined when it only waits for room. */
export const shutWords = (load: LineLoad): string | undefined => (load.pool ? undefined : load.gap ?? load.closed);

/** Why a run waits at a load with no room. */
export const fullWords = (load: LineLoad, role: any): string =>
  shutWords(load) || `${loadWorking(load)} run${loadWorking(load) === 1 ? " is" : "s are"} working on @${role.handle}'s machine${load.pool ? "s" : ""}`;

/** Takes a slot for one run: the pool machine it goes to, or none (the runner's own machine). Counts the run on the load. */
export function claimSlot(load: LineLoad): RunPlace | undefined {
  if (load.pool) return takeSlot(load.pool) ?? undefined;
  load.working++;
  return undefined;
}

/**
 * A run the role starts outside the sweep (a judge diagnosis, learning-loop.md
 * LL11) goes through the same admission: a slot where its runs work, or the
 * reason it waits, for its own sweep to start it later.
 */
export type Admission = { runner: string; pooled: boolean } & ({ place?: RunPlace } | { waiting: string; /** What the wait ends on. */ until: string });

export async function admitRoleRun(ctx: Ctx, role: any, now: number, loads: LineLoads = new Map(), ask: RunAsk = {}): Promise<Admission> {
  const load = await lineLoadFor(ctx, role, now, loads, undefined, ask);
  const gap = !load.pool && !!load.gap;
  // A run no machine can take still belongs to the pool: it waits for one, never on the machine that asked.
  const at = { runner: load.runner, pooled: !!load.pool || gap };
  if (freeSlots(load) <= 0) return { ...at, waiting: fullWords(load, role), until: ask.clash && !load.pool && load.gap === ask.clash ? "once one is renamed" : shutWords(load) ? "once a machine can take it" : "when a run finishes" };
  return { ...at, place: claimSlot(load) };
}
