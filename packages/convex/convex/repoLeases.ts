// One holder at a time for a repository's before-merge deploys through the
// push that lands them (docs/architecture/flows.md, the Merge station). A
// whole-tree deploy (convex) from one machine between another's deploy and
// its merge takes the other's backend back out of production; a local lock
// orders one checkout only. The Merge station holds this lease from before its
// rebase to the landed sha, so merges land one at a time in the order they
// asked, each rebased on the one before; `cast ship checkout` holds it from its
// first before-push deploy to its push, and `cast repo lease` around a command.
//
// DP13's "one deploy of a target going out at a time" is a deploys row with
// commits, queued on the machine that publishes the target, so it cannot
// stand for a merge in progress; this table is the lease.

import { v } from "convex/values";
import { internalMutation, internalQuery, mutation, query } from "./functions";
import type { Id } from "./_generated/dataModel";
import { requireUserOrToken } from "./lib/auth";
import { parseWorkspaceKey, workspaceGrantsAccess } from "./lib/accessKeys";
// lib/repoTeam, never the modules it was lifted from: they load the whole import cycle (~4 MB) on every call, inside
// the transaction of an ask every waiter repeats every 5s.
import { findDeployTeam, repositoryArg, resolveTeamForRepository, teamFor, teamKey } from "./lib/repoTeam";
import { RED_MAIN_LABEL } from "@codecast/shared/contracts/mainRed";
import { sameLeasePlace } from "@codecast/shared/contracts/leasePlace";
import { LIVE_RUN_STATUSES } from "@codecast/shared/contracts/shipRun";

/** How long a lease holds without a renewal: a holder renews every minute, so a dead one frees it within this. */
export const LEASE_MS = 10 * 60_000;
/** How long a waiter keeps its place without asking again, counted from its last ask. A waiter asks every 5s, so one
 *  that stopped (killed, asleep) drops out within this (plus at most WAITER_REFRESH_MS, by which its stored place can
 *  trail that ask) and never holds up the line behind it, as a dead holder would for a whole lease. */
export const WAITER_STALE_MS = 60_000;
/** How often a waiter's ask refreshes its place on the row. Every waiter polls the one row, so a write per poll had two
 *  dozen waiters colliding on it (22k refused asks in 6h on 2026-12-15); between refreshes an ask only reads. It must
 *  stay well above the slowest poll (20s, the CLI's ASK_AGAIN_MAX_MS): at 20s every ask from the back of the line was
 *  due a write, and two runs in three were retries of a collision (44k an hour on 2026-12-31). */
export const WAITER_REFRESH_MS = 45_000;
/** The age of a stored place past which its waiter is absent: a refresh can trail the waiter's last ask by
 *  WAITER_REFRESH_MS, so every waiter counts as present for at least WAITER_STALE_MS from that ask. An absent waiter
 *  holds up nobody: the grant, positions and the front of the line count present waiters only. */
const WAITER_DROP_MS = WAITER_STALE_MS + WAITER_REFRESH_MS;
/** How long a holder may go without proving progress before it must give the lease up. A holder that renews says how
 *  long its work has shown none (no output and no CPU from the step it runs, cast's land/repoLease.ts): a step stuck
 *  with no process doing anything kept the lease renewed for 48 and 70 minutes on 2026-12-14, and the fixes for red
 *  main behind it waited. A slow deploy under load still burns CPU, so it keeps the lease. A stalled holder's renewals
 *  stop extending it, so it lapses within LEASE_MS even if the holder never stops its step and releases. */
export const STALL_MS = 10 * 60_000;

/** How long any absent waiter keeps its place, from its last stored refresh; one whose flow run is still live keeps it
 *  for up to PARK_MS (keptLine). A Merge that runs out its wait and runs again with its kept token, or one whose asks
 *  are refused by write conflicts for a few minutes, comes back to the place it had (2026-12-15: 67 waiters on Union's
 *  line, and every re-ask rejoined at the back after 80 s). */
export const WAITER_KEEP_MS = 15 * 60_000;

/** How long a parked place keeps, from the park. A holder whose turn found something to fix before it can land (a
 *  conflict with main, a red check) parks (op "park"): the lease goes to the line, and the holder keeps the place it
 *  held while it fixes it, holding up nobody, until it asks again with its token. So does a waiter the batch ahead
 *  found red. Otherwise a large change rejoined at
 *  the back after every fix while main landed about five changes an hour (ct-112284, three times on 2026-12-16). */
export const PARK_MS = 4 * 60 * 60_000;

/**
 * The waiters a row still keeps (present, absent or parked), in the order they asked. One away past WAITER_KEEP_MS stays
 * for up to PARK_MS while its run is live and still stands in that place: a landing whose driver was killed and
 * restarted asks again where it was (ct-116047 fell from 25th to 48th on 2026-12-21). Only such a waiter's run is
 * read, so a line whose waiters all asked lately reads nothing but its row.
 */
async function keptLine(ctx: any, row: any, now: number): Promise<Waiter[]> {
  const waiters: Waiter[] = row?.waiters ?? [];
  const kept = await Promise.all(waiters.map(async (w) =>
    now - w.seen_at <= WAITER_KEEP_MS || (w.parked_until ?? 0) > now || (now - w.seen_at < PARK_MS && (await runStandsAt(ctx, w)))));
  return waiters.filter((_, i) => kept[i]);
}
/** Whether a waiter's run is live and its own word on its place (setRunPlace) is this one. A run that joined again with
 *  another token, or got its turn, has left this place, and one that ended has left them all. */
async function runStandsAt(ctx: any, w: Waiter): Promise<boolean> {
  const id = w.run_id ? ctx.db.normalizeId("workflow_runs", w.run_id) : null;
  const run = id ? await ctx.db.get(id) : null;
  return !!run && LIVE_RUN_STATUSES.has(run.status) && run.lease_place?.since === w.since;
}
/** A parked waiter is away until it asks again, however recent its park. */
const isPresent = (w: Waiter, now: number) => w.parked_until === undefined && now - w.seen_at <= WAITER_DROP_MS;
/** How many present waiters stand before index `at`. */
const presentAhead = (line: Waiter[], at: number, now: number) => line.slice(0, at).filter((w) => isPresent(w, now)).length;

/** `run_id`: the flow run that asked, when a station took (absent on a waiter from before runs were kept).
 *  `parked_until`: a holder that parked its place keeps it until then (PARK_MS). */
type Waiter = { token: string; holder: string; since: number; seen_at: number; urgent?: boolean; run_id?: string; note?: string; parked_until?: number };
/** A parked waiter asking again: back in line, present from this ask. */
const unparked = (w: Waiter): Waiter => {
  const back = { ...w };
  delete back.parked_until;
  return back;
};

/** The longest note a taker may leave on its place: what a holder reading the line (leaseHistoryCore) learns of it,
 *  a landing's branch and commit, so the landing holding the turn can stack the ones behind it (Union's line.ts). */
export const NOTE_MAX = 1000;

export type LeaseAnswer =
  | { held: true; expires_at: number }
  // `position`: the taker's place in line, the holder being 1st; `holder` is whoever is in front. `joined`: this ask
  // put the taker in line, so one that asked with a kept token knows its earlier place had been dropped.
  | { held: false; holder: string; since: number; expires_at: number; position?: number; joined?: true; stalled?: string }
  | { released: boolean }
  // `until`: when a parked place stops being kept, if its holder has not asked again by then.
  | { parked: true; until: number }
  | { parked: false };

/** Whether the holder's last word on its progress is older than STALL_MS (a holder that never said holds by expiry alone). */
const stalledAt = (row: { progress_at?: number } | null | undefined, now: number) => !!row && typeof row.progress_at === "number" && now - row.progress_at >= STALL_MS;

/** The line in its order: fixes for red main first, then everyone in the order they first asked. */
const order = (line: Waiter[]) => [...line].sort((a, b) => (a.urgent ? 0 : 1) - (b.urgent ? 0 : 1) || a.since - b.since);
const stored = (waiters: Waiter[]) => (waiters.length ? order(waiters) : undefined);

/**
 * The lease is granted in the order takers asked: a take while it is held (or while others wait) joins the line on
 * the row, and is granted only once it is first in line and the lease is free. A released lease with a line keeps
 * its row, free (no token), until the first in line asks again. A parked lease is released the same way, its holder
 * kept in the line at the place it held (PARK_MS).
 */
export async function leaseCore(
  ctx: any,
  userId: Id<"users">,
  args: { repository: string; op: "take" | "renew" | "release" | "park"; token: string; holder?: string; note?: string; team_id?: Id<"teams">; run_id?: string; idle_ms?: number; doing?: string },
  now = Date.now(),
): Promise<LeaseAnswer> {
  const repository = repositoryArg(args.repository);
  const { workspace, teamId, urgent } = await leaseWorkspace(ctx, userId, repository, args);
  // One lease per repository, whoever takes it: every workspace connected to it deploys the same production.
  const row = await ctx.db.query("repo_leases").withIndex("by_repository", (q: any) => q.eq("repository", repository)).first();
  const mine = !!row && !!row.token && row.token === args.token;
  const line = await keptLine(ctx, row, now);
  const note = args.note ? args.note.slice(0, NOTE_MAX) : undefined;
  // Waiters that left the kept line (keptLine) are dropped whenever a write stores it, and their runs
  // stop saying they wait: all but a run still in the line or asking again now, whose own place this call writes.
  const dropStale = async () => {
    for (const w of (row?.waiters ?? []) as Waiter[]) {
      if (w.run_id !== args.run_id && !line.some((l) => l.run_id === w.run_id)) await setRunPlace(ctx, w.run_id, undefined, false);
    }
  };
  // A holder giving back a lease that already ran out (its machine slept past it) held it until it lapsed, as the
  // history read says (leaseHistoryCore), not until it woke. Answers when the turn it ends was asked for.
  const endTurn = () => (row.expires_at <= now ? endGrant(ctx, repository, args.token, row.expires_at, "lapsed") : endGrant(ctx, repository, args.token, now, "released"));
  // A holder whose turn found something to fix before it can land gives the lease to the line, as a release does, and
  // stays in the line at the place it held: the since its turn was asked with, away until it asks again or PARK_MS
  // passes. A waiter a batch ahead found red parks the place it stands in the same way. A park asked again (its answer
  // lost on the way) says the same; one from a token that is neither has nothing to park.
  if (args.op === "park") {
    if (!mine) {
      const waiting = line.find((w) => w.token === args.token);
      if (!waiting) return { parked: false };
      if (waiting.parked_until !== undefined) return { parked: true, until: waiting.parked_until };
      const until = now + PARK_MS;
      const away = line.map((w) => (w === waiting ? { ...w, seen_at: now, parked_until: until } : w));
      await ctx.db.patch(row!._id, { waiters: away });
      await dropStale();
      return { parked: true, until };
    }
    const asked = await endTurn();
    const runId = row.holder_run_id ?? args.run_id;
    const until = now + PARK_MS;
    const parked: Waiter = {
      token: args.token, holder: row.holder, since: asked ?? row.acquired_at, seen_at: now, parked_until: until,
      ...(runId ? { run_id: runId } : {}), ...(row.note ? { note: row.note } : {}), ...(urgent ? { urgent: true } : {}),
    };
    const queued = order([...line.filter((w) => w.token !== args.token), parked]);
    await ctx.db.patch(row._id, { token: "", expires_at: now, waiters: queued });
    await setRunPlace(ctx, runId, { holds: false, since: parked.since, position: presentAhead(queued, queued.indexOf(parked), now) + 1 });
    await dropStale();
    return { parked: true, until };
  }
  if (args.op === "release") {
    if (mine) {
      await endTurn();
      await (line.length ? ctx.db.patch(row._id, { token: "", expires_at: now, waiters: line }) : ctx.db.delete(row._id));
      await setRunPlace(ctx, row.holder_run_id ?? args.run_id, undefined, true);
      await dropStale();
    }
    // A waiter that gives up leaves the line.
    else if (line.some((w) => w.token === args.token)) {
      const left = line.filter((w) => w.token !== args.token);
      await ctx.db.patch(row._id, { waiters: left.length ? left : undefined });
      await setRunPlace(ctx, line.find((w) => w.token === args.token)?.run_id ?? args.run_id, undefined, false);
      await dropStale();
    }
    return { released: mine };
  }
  // The holder's word on its progress: measured on its machine as a span, so the two clocks never have to agree.
  const said = typeof args.idle_ms === "number" && Number.isFinite(args.idle_ms) ? { progress_at: now - Math.max(0, args.idle_ms), doing: (args.doing ?? "").slice(0, 200) } : null;
  const progressed = mine && said ? { ...row, ...said } : row;
  // A holder stalled past STALL_MS is told so on its own renewal, and that renewal does not extend the lease. The lease
  // stays with it until it has stopped its step and released (or until the last healthy renewal lapses): handing it to
  // the next in line while the stalled step may still be alive could run two deploys to prod at once. Only a renewal is
  // judged so: a holder that stopped its step and lost its release takes its own token again as a fresh lease.
  if (mine && args.op === "renew" && stalledAt(progressed, now)) {
    const why = `${progressed.doing || "the holder"} showed no progress for ${Math.round((now - progressed.progress_at) / 60_000)}m`;
    return { held: false, holder: row.holder, since: row.acquired_at, expires_at: row.expires_at, stalled: why };
  }
  const live = !!row && row.expires_at > now;
  // A renewal extends only this holder's own row, lapsed or not. With no row (another holder took it, merged and
  // released it while this one slept) or another's token, the lease is gone: renewing must never take it back.
  if (args.op === "renew" && !mine) return { held: false, holder: row?.holder ?? "nobody", since: row?.acquired_at ?? now, expires_at: row?.expires_at ?? now };
  const expires_at = now + LEASE_MS;
  if (mine) {
    // A take starts the holder's progress afresh (a patch's undefined clears the stale word); a renewal updates it.
    await ctx.db.patch(row._id, { expires_at, ...(args.op === "take" ? { progress_at: said?.progress_at, doing: said?.doing } : said ?? {}) });
    // A holder from before runs kept their place gets it on its next renewal; one that has it writes nothing.
    await setRunPlace(ctx, args.run_id, { holds: true, since: row.acquired_at });
    return { held: true, expires_at };
  }
  const placed = line.find((w) => w.token === args.token);
  // A waiter asking again without its name keeps the one it joined the line with.
  const holder = (args.holder ?? placed?.holder ?? "someone").slice(0, 200);
  // A kept token's retake keeps its first `since` (a parked one comes back from its park); one asked from a run names
  // the run, so its page can show its place.
  const run = args.run_id ? { run_id: args.run_id } : {};
  // A note asked with a kept place replaces the one stored (a landing carried onto a newer main names its new commit).
  const withNote = (w: Waiter): Waiter => (note === undefined ? w : { ...w, note });
  // A fix for red main goes ahead of the rest (order), from the first ask after its task was labelled: a waiter already
  // in line moves up when the label arrives, and back to its first-asked place when the label is taken off.
  const urgency = (w: Waiter): Waiter => {
    const next = { ...w };
    if (urgent) next.urgent = true;
    else delete next.urgent;
    return next;
  };
  const queued = order(placed
    ? line.map((w) => (w.token === args.token ? withNote(urgency({ ...unparked(w), ...run, seen_at: now })) : w))
    : [...line, withNote(urgency({ token: args.token, holder, since: now, seen_at: now, ...run }))]);
  const at = queued.findIndex((w) => w.token === args.token);
  // Only present waiters stand in front: an absent one keeps its place, and is next once it asks again.
  const ahead = presentAhead(queued, at, now);
  if (live || ahead > 0) {
    const position = ahead + (live ? 2 : 1);
    // The waiter's own refresh carries its place to its run, written only when it moved (sameLeasePlace in setRunPlace).
    // A parked place asked for again is written at once: until then it holds up nobody. So is a change of urgency, so
    // the waiters it passes see their new places on their next ask.
    if (!placed || placed.parked_until !== undefined || now - placed.seen_at >= WAITER_REFRESH_MS || (note !== undefined && note !== placed.note) || !!placed.urgent !== !!urgent) {
      await ctx.db.patch(row._id, { waiters: queued });
      await setRunPlace(ctx, queued[at].run_id, { holds: false, since: queued[at].since, position });
      await dropStale();
    }
    const first = queued.find((w) => isPresent(w, now))!;
    const front = live ? { holder: row.holder, since: row.acquired_at } : { holder: `${first.holder} (next in line)`, since: first.since };
    return { held: false, ...front, expires_at: row.expires_at, position, ...(placed ? {} : { joined: true as const }) };
  }
  // Absent waiters ahead of the taker keep their places.
  const rest = queued.filter((_, i) => i !== at);
  // A holder that went unrenewed past its expiry left its grant open: it ended when the lease lapsed.
  if (row?.token) await endGrant(ctx, repository, row.token, row.expires_at, "lapsed");
  await ctx.db.insert("repo_lease_grants", {
    workspace, ...(teamId ? { team_id: teamId } : {}), repository, token: args.token, holder, holder_user_id: userId,
    ...(args.run_id ? { run_id: args.run_id } : {}), asked_at: placed?.since ?? now, granted_at: now,
  });
  const granted = note ?? placed?.note;
  const lease = { workspace, repository, token: args.token, holder, holder_user_id: userId, acquired_at: now, expires_at, ...(granted ? { note: granted } : {}) };
  // A patch's undefined clears the field: the last holder's team, run, progress and note, and a line that is now empty.
  if (row) await ctx.db.patch(row._id, { note: undefined, ...lease, team_id: teamId, holder_run_id: args.run_id, waiters: stored(rest), progress_at: undefined, doing: undefined });
  else await ctx.db.insert("repo_leases", { ...lease, ...(teamId ? { team_id: teamId } : {}), ...(args.run_id ? { holder_run_id: args.run_id } : {}) });
  // The taker's run holds it from now. A lapsed holder's run that never released stops saying it holds the lease.
  const lapsed = row?.holder_run_id && row.holder_run_id !== args.run_id ? row.holder_run_id : undefined;
  await setRunPlace(ctx, args.run_id, { holds: true, since: now });
  await setRunPlace(ctx, lapsed, undefined, true);
  await dropStale();
  return { held: true, expires_at };
}

/** A write reached while only reading: the ask is the mutation's to answer. */
class AskWrites extends Error {}

/**
 * The answer to an ask that changes nothing (a waiter between refreshes), or null when leaseCore would write. The same
 * code decides both, stopped at its first write. A query's read of the row never collides with another waiter's
 * refresh, where the mutation's own read of it made every such ask retry.
 */
export async function quietLeaseCore(ctx: any, userId: Id<"users">, args: Parameters<typeof leaseCore>[2], now = Date.now()): Promise<LeaseAnswer | null> {
  const writes = async () => { throw new AskWrites(); };
  const db = {
    get: (id: any) => ctx.db.get(id), query: (table: any) => ctx.db.query(table), normalizeId: (table: any, id: string) => ctx.db.normalizeId(table, id),
    patch: writes, insert: writes, replace: writes, delete: writes,
  };
  try { return await leaseCore({ ...ctx, db }, userId, args, now); }
  catch (err) { if (err instanceof AskWrites) return null; throw err; }
}

/** What a run row keeps of its place (workflow_runs.lease_place): the line's length is left out, since it changes for
 *  every waiter whenever anyone joins and would multiply the writes; position and since change only when the run moves. */
type RowPlace = { holds: boolean; since: number; position?: number };

/**
 * Writes a run's place onto its row, only when it differs from what the row holds: every waiter refreshes every
 * WAITER_REFRESH_MS, and a run that did not move writes nothing. `place` undefined clears it; `holding` then clears
 * only a place of that kind, so a run that left as a holder never loses the waiter's place it took since, nor the reverse.
 */
async function setRunPlace(ctx: any, runId: string | undefined, place: RowPlace | undefined, holding?: boolean): Promise<void> {
  if (!runId) return;
  const id = ctx.db.normalizeId("workflow_runs", runId);
  const run = id ? await ctx.db.get(id) : null;
  if (!run || sameLeasePlace(run.lease_place, place)) return;
  if (!place && holding !== undefined && run.lease_place?.holds !== holding) return;
  await ctx.db.patch(id, { lease_place: place });
}

/** Where a run stands in a repository's lease line: holding it since `since`, or `position` of `of` (the holder 1st)
 *  since it first joined. Nothing about whoever else holds or waits, since a line spans workspaces. */
export type RunLeasePlace =
  | { repository: string; holds: true; since: number }
  | { repository: string; holds: false; position: number; of: number; since: number };

/** How many lease rows a run's place reads: one per repository with a holder or a line, so a handful in practice. */
const PLACE_ROWS_READ = 200;

/**
 * A run's place in the lease line it holds or waits in, for its own reader (`cast workflow show`). Every waiter
 * refreshes its row every WAITER_REFRESH_MS, so a subscription to this would re-run that often: it belongs on one run's
 * page while its station waits, never in a list. A waiter written before runs were kept on the line has no run, and
 * its run has no place until its next take writes one.
 */
export async function runPlaceCore(ctx: any, userId: Id<"users">, runId: string, now = Date.now()): Promise<RunLeasePlace | null> {
  const id = ctx.db.normalizeId("workflow_runs", runId);
  const run = id ? await ctx.db.get(id) : null;
  if (!run || !(await workspaceGrantsAccess(ctx, userId, run.workspace))) return null;
  const rows = await ctx.db.query("repo_leases").take(PLACE_ROWS_READ);
  for (const row of rows) {
    const live = !!row.token && row.expires_at > now;
    if (live && row.holder_run_id === runId) return { repository: row.repository, holds: true, since: row.acquired_at };
    // A run between visits (its Merge ran out its wait and runs again) still has its kept place.
    const line = await keptLine(ctx, row, now);
    const at = line.findIndex((w) => w.run_id === runId);
    if (at < 0) continue;
    const counted = line.filter((w, i) => i === at || isPresent(w, now)).length;
    return { repository: row.repository, holds: false, position: presentAhead(line, at, now) + (live ? 2 : 1), of: counted + (live ? 1 : 0), since: line[at].since };
  }
  return null;
}

/**
 * Who may take the repository's lease, recorded on the row (and deleted with that workspace). A station names its run
 * and needs access to the run's workspace, so the answer never depends on how many teams connected the repository;
 * `cast ship checkout` has no run and needs the repository's team. Either way the caller must work on the repository:
 * a run of one's own names no repository it can lease for, and a refusal (which names the holder) goes only to those
 * who may wait for it. The lease itself is keyed on the repository alone.
 */
async function leaseWorkspace(ctx: any, userId: Id<"users">, repository: string, args: { team_id?: Id<"teams">; run_id?: string }): Promise<{ workspace: string; teamId?: Id<"teams">; urgent?: boolean }> {
  // The CLI's leaseAccessRefused reads the "<who> cannot lease <repository>: " of both refusals below: a Merge station
  // with no before-merge step merges without the lease on it.
  if (args.run_id) {
    const id = ctx.db.normalizeId("workflow_runs", args.run_id);
    const run = id ? await ctx.db.get(id) : null;
    if (!run || !(await workspaceGrantsAccess(ctx, userId, run.workspace))) throw new Error(`No run ${args.run_id} you can lease a repository for.`);
    if (!(await worksOn(ctx, userId, repository, run))) throw new Error(`Run ${args.run_id} cannot lease ${repository}: neither its workspace nor any of your teams works on it.`);
    // A run whose task, or whose change's task, is labelled as the fix for red main goes ahead of the line: every deploy waits on main's green.
    const fixes = run.task_id ?? (run.change_id && (await ctx.db.get(run.change_id))?.task_id);
    const task = fixes ? await ctx.db.get(fixes) : null;
    const urgent = !!task?.labels?.includes(RED_MAIN_LABEL);
    return { workspace: run.workspace, ...(run.team_id ? { teamId: run.team_id } : {}), ...(urgent ? { urgent } : {}) };
  }
  const teamId = await teamFor(ctx, userId, repository, args.team_id);
  // A named team is checked as a run's workspace is: membership alone would let anyone hold any repository's lease
  // (stalling every merge in it) and read its holders. A resolved team already works on it.
  if (args.team_id && !(await workspaceWorksOn(ctx, repository, teamKey(teamId)))) throw new Error(`Team ${args.team_id} cannot lease ${repository}: it does not work on it.`);
  return { workspace: teamKey(teamId), teamId };
}

/**
 * Whether a run's lease on the repository is the caller's to take: one of the caller's teams works on it (the GitHub
 * App or a published checkout, as `cast ship checkout` asks), the team of the run's workspace connected it, or the
 * run's workspace published deploy targets for it.
 */
async function worksOn(ctx: any, userId: Id<"users">, repository: string, run: { workspace: string }): Promise<boolean> {
  // findDeployTeam throws only when more than one of the caller's teams works on it: that is access too.
  if (await findDeployTeam(ctx, userId, repository).then(Boolean, () => true)) return true;
  // The run's team is its workspace (access), never its team_id (routing).
  return await workspaceWorksOn(ctx, repository, run.workspace);
}

/** Whether a workspace works on the repository: its team connected it (the GitHub App or a published checkout), or it published deploy targets for it. */
async function workspaceWorksOn(ctx: any, repository: string, workspace: string): Promise<boolean> {
  const ws = parseWorkspaceKey(workspace);
  if (ws?.type === "team") {
    if ((await resolveTeamForRepository(ctx, repository)) === ws.teamId) return true;
    const sources = await ctx.db.query("repo_sources").withIndex("by_repository", (q: any) => q.eq("repository", repository)).take(100);
    if (sources.some((r: any) => r.team_id === ws.teamId)) return true;
  }
  const declared = await ctx.db.query("deploy_targets").withIndex("by_workspace_repository", (q: any) => q.eq("workspace", workspace).eq("repository", repository)).first();
  return !!declared;
}

/** Close the open grant `token` holds on the repository, if any: it ended at `at`, given back or lapsed. A token can
 *  hold several grants, since a Merge station that lost the lease takes it back with the same one (repoLease.ts
 *  retake), so the open grant is found among them, never the first. Answers when that grant was asked for: the since
 *  of the place it was granted from, which a holder that parks keeps. */
async function endGrant(ctx: any, repository: string, token: string, at: number, end: "released" | "lapsed"): Promise<number | undefined> {
  const grants = await ctx.db.query("repo_lease_grants").withIndex("by_repository_token", (q: any) => q.eq("repository", repository).eq("token", token)).take(50);
  let asked: number | undefined;
  for (const grant of grants) {
    if (grant.ended_at !== undefined) continue;
    await ctx.db.patch(grant._id, { ended_at: at, end });
    asked ??= grant.asked_at;
  }
  return asked;
}

/** The most grants one history read returns, newest first. */
export const GRANT_HISTORY_MAX = 200;

/**
 * A repository's recent lease grants, newest first, for whoever may take its lease (`cast repo leases`): each one's
 * holder, run, wait in line and hold, the line as it stands now, and the places parked in it. Tokens stay on the server.
 */
export async function leaseHistoryCore(ctx: any, userId: Id<"users">, args: { repository: string; team_id?: Id<"teams">; limit?: number }, now = Date.now()) {
  const repository = repositoryArg(args.repository);
  await leaseWorkspace(ctx, userId, repository, args);
  const limit = Math.max(1, Math.min(GRANT_HISTORY_MAX, Math.floor(args.limit ?? 30)));
  const rows = await ctx.db.query("repo_lease_grants").withIndex("by_repository_granted", (q: any) => q.eq("repository", repository)).order("desc").take(limit);
  const lease = await ctx.db.query("repo_leases").withIndex("by_repository", (q: any) => q.eq("repository", repository)).first();
  const kept = await keptLine(ctx, lease, now);
  const said = (w: Waiter) => ({ holder: w.holder, since: w.since, ...(w.note ? { note: w.note } : {}) });
  return {
    repository,
    holder: lease?.token && lease.expires_at > now ? { holder: lease.holder, since: lease.acquired_at, ...(lease.note ? { note: lease.note } : {}) } : null,
    // In the order they will get it, each with the note it left (`cast repo lease --note`).
    waiting: kept.filter((w) => isPresent(w, now)).map(said),
    // Holders away fixing what their turn found, in line order: each stands at its place again once it asks, until `until`.
    parked: kept.filter((w) => w.parked_until !== undefined).map((w) => ({ ...said(w), until: w.parked_until! })),
    grants: rows.map((g: any) => {
      // An open grant whose lease ran out with nobody taking it after: it lapsed when the lease did, as the header says.
      const lapsed = g.ended_at === undefined && lease?.token === g.token && lease.expires_at <= now;
      const ended = g.ended_at ?? (lapsed ? lease.expires_at : undefined);
      return {
        holder: g.holder, run_id: g.run_id ?? null, asked_at: g.asked_at, granted_at: g.granted_at,
        waited_ms: g.granted_at - g.asked_at, held_ms: (ended ?? now) - g.granted_at, end: g.end ?? (lapsed ? "lapsed" : null),
      };
    }),
  };
}

export const history = query({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")), repository: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, { api_token, ...args }) => leaseHistoryCore(ctx, await requireUserOrToken(ctx, api_token), args),
});

const leaseArgs = {
  api_token: v.optional(v.string()),
  team_id: v.optional(v.id("teams")),
  repository: v.string(),
  op: v.union(v.literal("take"), v.literal("renew"), v.literal("release"), v.literal("park")),
  token: v.string(),
  holder: v.optional(v.string()),
  note: v.optional(v.string()),
  run_id: v.optional(v.string()),
  // On a renewal: how long the holder's work has shown no progress, and what that work is (STALL_MS).
  idle_ms: v.optional(v.number()),
  doing: v.optional(v.string()),
};

/** `now` is the caller's clock, an argument so that no ask is answered from another's cached reply. */
export const quietLease = internalQuery({
  args: { ...leaseArgs, now: v.number() },
  handler: async (ctx, { api_token, now, ...args }) => quietLeaseCore(ctx, await requireUserOrToken(ctx, api_token), args, now),
});

export const lease = mutation({
  args: leaseArgs,
  handler: async (ctx, { api_token, ...args }) => leaseCore(ctx, await requireUserOrToken(ctx, api_token), args),
});

export const runPlace = query({
  args: { api_token: v.optional(v.string()), run_id: v.string() },
  handler: async (ctx, { api_token, run_id }) => runPlaceCore(ctx, await requireUserOrToken(ctx, api_token), run_id),
});

/**
 * Puts back a place the lease lost: moves `run_id`'s entry to where its first join time `since` puts it, before the
 * first entry whose since is later, and sets its since to that time, keeping its token and seen_at. A restore only
 * moves a run forward: a since later than the entry's own is refused. A dry run (the default) changes nothing.
 * `reason` does nothing here; run.sh's access log records it with the move. Positions are 1-based places in the stored
 * line, the holder not counted. For a person, through packages/convex/run.sh (admin key, logged), earliest join first:
 *   packages/convex/run.sh repoLeases:placeRun '{"repository":"owner/repo","run_id":"...","since":1797360000000,"reason":"...","dry":false}'
 */
export const placeRun = internalMutation({
  args: { repository: v.string(), run_id: v.string(), since: v.number(), reason: v.optional(v.string()), dry: v.optional(v.boolean()) },
  handler: async (ctx, args) => placeRunCore(ctx, args),
});

export async function placeRunCore(ctx: any, args: { repository: string; run_id: string; since: number; reason?: string; dry?: boolean }, now = Date.now()) {
  const repository = repositoryArg(args.repository);
  const row = await ctx.db.query("repo_leases").withIndex("by_repository", (q: any) => q.eq("repository", repository)).first();
  const line = await keptLine(ctx, row, now);
  const from = line.findIndex((w) => w.run_id === args.run_id);
  if (from < 0) throw new Error(`Run ${args.run_id} has no place in ${repository}'s lease line.`);
  const entry = line[from];
  if (args.since > entry.since) throw new Error(`A restore only moves a run forward: ${args.since} is later than run ${args.run_id}'s since ${entry.since}.`);
  const without = line.filter((_, i) => i !== from);
  const later = without.findIndex((w) => w.since > args.since);
  const to = later < 0 ? without.length : later;
  const moved = [...without.slice(0, to), { ...entry, since: args.since }, ...without.slice(to)];
  const dry = args.dry !== false;
  if (!dry) {
    await ctx.db.patch(row._id, { waiters: moved });
    // The restored run's page shows its new place now, not at its next refresh (which an absent run may not make for
    // minutes). Runs it moved ahead of are one place further back until their own next refresh, within WAITER_REFRESH_MS.
    const live = !!row.token && row.expires_at > now;
    await setRunPlace(ctx, args.run_id, { holds: false, since: args.since, position: presentAhead(moved, to, now) + (live ? 2 : 1) });
  }
  return { dry, repository, run_id: args.run_id, from: from + 1, to: to + 1, of: moved.length, since: args.since };
}
