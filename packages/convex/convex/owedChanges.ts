// A change somebody sent to ship stays owed until it is live, its task closes, or a person stops it (ct-120767; Ashot,
// 2026-12-28: what a person said to deploy may not be left undeployed). Between Dec 26 and 28, 132 change runs of
// Codecast and Union failed, 66 of them cancelled by another session, and 42 changes were left off main with no run and
// nobody told: a stop marked the task blocked and nothing more.
//
// When a change run fails, `note` puts `owed` on it, and `sweep` looks at each owed run until it is settled. What
// happens at each look is lib/owedRules nextOwedMove's: restart where it stood, leave it to the session that was told of
// the stop (runStopTell tellStop: one message per stop), start a new session, or wait and say for what. The change is settled when it reached main, a newer run of it went through, a person dropped it, or
// the run goes on. "The change" is the run's own (chg-N) where it has one, whether or not a task holds it, so two changes of
// one task each have their record; a run with none stands for its task, as before changes (lib/owedWork). A task can then
// have two change runs at once (`cast workflow run --force`): while one is live it carries the change, and the one that
// stops last holds the record. From main it goes out by itself, and a target that stays behind is deployBehind's to report.
//
// Left to their own machinery: a role's line run (orgLine), a run a shared incident holds (flowStops) and one its machine
// killed while it still resumes itself (machineDeaths). Those are looked at again, and taken up once that has given up.
import { ConvexError, v } from "convex/values";
import { ACTIVE_AGENT_STATUSES, DORMANT_CLAIM_TTL_MS, HEARTBEAT_ALIVE_MS, MID_TURN_AGENT_STATUSES, openTasksVouchForWaiting, trustedAgentStatus } from "@codecast/shared/contracts";
import type { Blocker } from "@codecast/shared/tasks";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { resumeFailedRunCore } from "./failedRunResume";
import { heldByIncident } from "./flowStops";
import { resumesItself, resumeStationOf } from "./machineDeaths";
import { openBlockersOf } from "./lib/taskGraph";
import { changeSessionOf, RECENT_ACTIVITY_MS } from "./lib/taskOwner";
import { runMachine } from "./lib/runMachine";
import { runWorkflowOf } from "./lib/runGraph";
import { noteOnRun } from "./lib/runNotes";
import { canReadWork, changeRunsIn, owedWords, owedWorkOf, recordsBefore, runsOfWork, shipFlag, takeoverTask, workEntity, workOver, workRef, workWords, type OwedWork } from "./lib/owedWork";
import { changeSessionToTell } from "./lib/runSpawnerTell";
import { listResourceSnapshots } from "./lib/startQueue";
import { changeStands, ownLandedAt } from "./lib/unlandedChange";
import { givenUp, LOOK_AGAIN_MS, nextOwedMove, noRestartOn, outOfUsage, personIsDue, restartsItself, waitedOut, type CancelThen, type OwedStep } from "./lib/owedRules";
import { parkResets } from "./lib/spendCaps";
import { fencedReport, liveBeside, sessionsBehind, tellStop } from "./runStopTell";
import { canLaunchTaskSession, spawnSessionForTask } from "./tasks";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";

/** Owed runs one sweep looks at; the rest wait for the next. */
const SWEEP_READ = 25;
const AUTHOR = "codecast";
type Run = Doc<"workflow_runs">;
type Task = Doc<"tasks">;

const blockerWords = (b: Blocker): string =>
  b.kind === "task" ? b.ref : b.kind === "decision" ? b.decision : b.kind === "time" ? `${new Date(b.at).toISOString().slice(0, 16).replace("T", " ")} UTC` : `${b.repository}#${b.pr_number}`;

/** Status edits of a task read, newest first, to find whether it closed since a record was made. */
const STATUS_EDITS_READ = 30;

/** The runs that ship what this run ships, newest first. */
const changeRunsOf = async (ctx: any, run: Run): Promise<Run[]> => changeRunsIn(ctx, await runsOfWork(ctx, run));

/** Whether what a task's record is about was settled since: on main, or its task closed (reopened later or not). What is
 *  sent on the task after that is another change. */
async function settledSince(ctx: any, task: Task, runs: Run[], since: number): Promise<boolean> {
  if (isTerminalTaskStatus(task.status) || Math.max(ownLandedAt(task), ...runs.map((r) => r.merge?.at ?? 0)) > since) return true;
  const edits: Doc<"task_history">[] = await ctx.db.query("task_history").withIndex("by_task_field", (q: any) => q.eq("task_id", task._id).eq("field", "status")).order("desc").take(STATUS_EDITS_READ);
  return edits.some((e) => e.created_at > since && isTerminalTaskStatus(e.new_value ?? ""));
}

/** A failed run of a flow that ships a change, which is still wanted and which no other run carries: none is live, and none sent after it went through or is a role's own. */
async function isOwed(ctx: any, run: Run, runs: Run[]): Promise<boolean> {
  if (run.status !== "failed" || run.run_kind === "workflow" || run.org_role_id || givenUp(run)) return false;
  const work = await owedWorkOf(ctx, run);
  if (!work || workOver(work)) return false;
  const at = runs.findIndex((r) => r._id === run._id);
  if (at < 0 || liveBeside(runs, run) || runs.slice(0, at).some((r) => r.status === "completed" || r.org_role_id)) return false;
  // A change says itself that it landed (workOver), from the moment its run merged it.
  if (work.change) return !run.merge;
  // On main since this run began, by the run itself or by hand, with nothing of the change pushed after.
  return !(Math.max(ownLandedAt(work.task), run.merge?.at ?? 0) > run.created_at && (await changeStands(ctx, work.task)) === "landed");
}

/** What else has the run in hand, in words, or null: these start it again themselves, so nothing here does. */
async function inHand(ctx: any, run: Run, now: number): Promise<string | null> {
  if (run.resume_queued) return "Queued to go on once its machine has a free place";
  if (await heldByIncident(ctx, run)) return "Goes on once the shared incident that stopped it is closed";
  return resumesItself(run, run.owed!.stopped_at, now) ? "Its machine failed, and it starts again by itself" : null;
}

/** Put a run that just failed on the owed list, or end the change's record when someone gave it up. Scheduled by every path that fails a run, in its own transaction, with when it failed. */
export const note = internalMutation({
  args: { run_id: v.id("workflow_runs"), at: v.optional(v.number()) },
  handler: async (ctx, args): Promise<boolean> => {
    let run: Run | null = await ctx.db.get(args.run_id);
    if (!run) return false;
    const runs = await changeRunsOf(ctx, run);
    const at = runs.findIndex((r) => r._id === run!._id);
    if (at < 0) return false;
    const records = [...runs, ...(await recordsBefore(ctx, run))].filter((r) => r.owed);
    if (givenUp(run)) {
      // Another run still carries the change, so giving this one up ends nothing.
      if (liveBeside(runs, run)) return false;
      const newer = runs.slice(0, at).find((r) => r.status === "failed" && !givenUp(r));
      if (!newer) {
        // A record ends with the change it is about: neither a resume of this run nor the next one takes it up.
        for (const r of records) await ctx.db.patch(r._id, { owed: undefined, owed_look_at: undefined });
        return false;
      }
      // The newer one stopped while this one was live, which kept it off the list until now.
      run = newer;
    }
    if (!(await isOwed(ctx, run, runs))) return false;
    const now = args.at ?? Date.now();
    // The change's record goes on from its run's last stop, else from the run that held it: since when it is owed, whether the
    // person knows, and whether a new session already took it over. Once that change was settled, this is another one,
    // whose record starts now.
    const others = records.filter((r) => r._id !== run!._id);
    const from = run.owed ? run : others.find((r) => r.status === "failed" && !givenUp(r));
    // A change's record is of that one change, which is still open.
    const over = from && !from.change_id && (await settledSince(ctx, (await ctx.db.get(from.task_id!))!, runs, from.owed!.since));
    const had = over ? undefined : from?.owed;
    await ctx.db.patch(run._id, { owed: { since: had?.since ?? now, stopped_at: now, step: "session" as OwedStep, why: "Its run stopped", restarts: (run.owed && had?.restarts) ?? 0, ...(had?.took_over ? { took_over: true } : {}), ...(had?.told_at ? { told_at: had.told_at } : {}) }, owed_look_at: now });
    // One record per change: this run holds it now.
    for (const r of others) await ctx.db.patch(r._id, { owed: undefined, owed_look_at: undefined });
    await ctx.scheduler.runAfter(0, internal.owedChanges.look, { run_id: run._id });
    return true;
  },
});

/** Every owed run whose next look is due, each in its own transaction. */
export const sweep = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const due: Run[] = await ctx.db.query("workflow_runs").withIndex("by_owed_look", (q: any) => q.gt("owed_look_at", 0).lte("owed_look_at", Date.now())).take(SWEEP_READ);
    for (const run of due) await ctx.scheduler.runAfter(0, internal.owedChanges.look, { run_id: run._id });
    return due.length;
  },
});

/** The person who asked for a change: its run's account, or the change's (its task's) when that is a bot or may no longer read it. */
async function askerOf(ctx: any, run: Run, work: OwedWork): Promise<Doc<"users"> | null> {
  for (const id of [run.user_id, (work.change ?? work.task).user_id]) {
    const user: Doc<"users"> | null = await ctx.db.get(id);
    if (user && !user.is_bot && (await canReadWork(ctx, user._id, work))) return user;
  }
  return null;
}

/**
 * Is the session at work, so that its stopped change is neither taken over nor given up on: in a turn or parked on checked
 * background work, by the status the daemon reports while that is to be trusted (read as lib/conversationVerdict reads
 * it), or active in the last minutes. An open session that sits idle or finished is not, though its process beats on. A declared "dormant" counts for as long as
 * a bare claim does anywhere: a change that has to wait longer names what for on its task (cast task dep).
 */
async function sessionAtWork(ctx: any, session: Doc<"conversations">, now: number): Promise<boolean> {
  if (session.status === "completed" || session.inbox_killed_at) return false;
  const quiet = now - (session.updated_at ?? 0);
  if (quiet < RECENT_ACTIVITY_MS) return true;
  const managed: Doc<"managed_sessions"> | null = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", session._id)).first();
  if (!managed || now - (managed.last_heartbeat ?? 0) >= HEARTBEAT_ALIVE_MS) return false;
  const status = trustedAgentStatus(managed.agent_status, session.updated_at, now, true, openTasksVouchForWaiting(managed.open_tasks_at, managed.open_tasks?.length ?? 0, true)) ?? "";
  return ACTIVE_AGENT_STATUSES.has(status) || MID_TURN_AGENT_STATUSES.has(status) || status === "waiting" || (status === "dormant" && quiet < DORMANT_CLAIM_TTL_MS);
}

/** lib/owedRules outOfUsage of a session as stored, each session read once for one look. */
const usageReader = (ctx: any, now: number) => {
  const read = new Map<Id<"conversations">, boolean>();
  return async (s: Doc<"conversations">): Promise<boolean> => {
    if (s.pending_api_error_kind !== "limit") return false;
    if (!read.has(s._id)) read.set(s._id, outOfUsage({ ...s, limit_resets: await parkResets(ctx, s, now) }, now));
    return read.get(s._id)!;
  };
};

const FAILED_LOOK = "Codecast could not look at it";

/** One look at an owed run. One that throws undoes all it wrote, so its reason is recorded here and it is tried again; at
 *  the second in a row the person who asked is told. Left as a throw, it was tried again every 2 minutes with nothing said. */
export const look = internalMutation({
  args: { run_id: v.id("workflow_runs") },
  handler: async (ctx, args): Promise<string> => {
    try {
      return await ctx.runMutation(internal.owedChanges.lookOnce, args);
    } catch (e) {
      const run: Run | null = await ctx.db.get(args.run_id);
      if (!run?.owed) return "gone";
      const now = Date.now();
      const words = e instanceof ConvexError ? String(e.data) : e instanceof Error ? e.message : String(e);
      const why = `${FAILED_LOOK}: ${words.split("\n")[0].slice(0, 200)}`;
      console.error(`owedChanges.look ${args.run_id}: ${words}`);
      const work = await owedWorkOf(ctx, run);
      const tell = work && run.owed.why.startsWith(FAILED_LOOK) && !run.owed.handed_at;
      if (tell) await notifyAsker(ctx, run, work, `Not live, and yours to decide: ${workWords(work)}. ${why}.`);
      await ctx.db.patch(run._id, { owed: { ...run.owed, why, ...(tell ? { handed_at: now, told_at: now } : {}) }, owed_look_at: now + LOOK_AGAIN_MS });
      return "look_failed";
    }
  },
});

export const lookOnce = internalMutation({
  args: { run_id: v.id("workflow_runs") },
  handler: async (ctx, args): Promise<string> => {
    const run: Run | null = await ctx.db.get(args.run_id);
    if (!run?.owed) return "gone";
    const now = Date.now();
    const work = await owedWorkOf(ctx, run);
    if (!work || !(await isOwed(ctx, run, await changeRunsOf(ctx, run)))) {
      // The record stays for the change's next stop, which goes on from it unless the change was settled (note).
      await ctx.db.patch(run._id, { owed_look_at: undefined });
      return "settled";
    }
    const later = (owed: Partial<NonNullable<Run["owed"]>>) => ctx.db.patch(run._id, { owed: { ...run.owed!, ...owed }, owed_look_at: now + LOOK_AGAIN_MS });
    const { task } = work;
    const say = (text: string, from?: Id<"conversations">) => noteOnRun(ctx, run, { kind: "note", author: AUTHOR, text, copy: true, from });
    // A closed task waits for nothing.
    const blockers = task && !isTerminalTaskStatus(task.status) ? (await openBlockersOf(ctx, task)).map(blockerWords) : [];
    const said: Partial<NonNullable<Run["owed"]>> = {};
    const tellIfDue = async (why: string) => {
      if (!personIsDue({ now, since: run.owed!.since, told_at: run.owed!.told_at, blockers })) return;
      await tellPerson(ctx, run, work, why, now);
      said.told_at = now;
    };

    const elsewhere = await inHand(ctx, run, now);
    if (elsewhere) {
      await tellIfDue(elsewhere);
      await later({ ...said, step: "restart", why: elsewhere });
      return "elsewhere";
    }

    const [session] = await sessionsBehind(ctx, run, task);
    const holder: Doc<"conversations"> | null | undefined = run.owed.asked ? await ctx.db.get(run.owed.asked) : session;
    const machineId = await runMachine(ctx, run);
    const device: Doc<"devices"> | null = machineId ? await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", run.user_id).eq("device_id", machineId)).first() : null;
    const sample = machineId ? (await listResourceSnapshots(ctx, run.user_id)).find((r: any) => r.device_id === machineId)?.snapshot?.sample : null;
    const isOutOfUsage = usageReader(ctx, now);
    const lineStation = waitedOut(run, (await runWorkflowOf(ctx, run)) as any);
    let move = nextOwedMove({
      waited_out: !!lineStation,
      now, since: run.owed.stopped_at, then: (run.cancel_then as CancelThen | undefined) ?? null, restarts: run.owed.restarts, blockers,
      machine: noRestartOn(device as any, sample as any, now), machine_gone: !device, session: !!session, asked_at: run.owed.asked_at, took_over: run.owed.took_over,
      out_of_usage: !!holder && (await isOutOfUsage(holder)),
    });

    if (move.do === "take_over" || (move.do === "restart" && lineStation) || (move.do === "wait" && move.decides)) {
      // Whoever may hold the change now, not only the session that was told of the stop: the one bound to the task can be
      // another, or one that may not hear of the run. At work on it, or parked at a limit that ends soon, it keeps it.
      const holders = [holder, await changeSessionToTell(ctx, run), task && (await changeSessionOf(ctx, task, []))];
      for (const h of holders as Array<Doc<"conversations"> | null | undefined>) {
        if (h && !(await isOutOfUsage(h)) && ((await sessionAtWork(ctx, h, now)) || h.pending_api_error_kind === "limit")) move = { do: "wait", step: "session", why: "A session is still on it" };
      }
    }
    // A new session reads the change or the task as the run's account, so that account must be able to read it (its team
    // routes it and grants nothing) and to start work on it: a member who left, or a task made private since, starts none.
    const takesOn = move.do === "take_over" ? await takeoverTask(ctx, run.user_id, work, (t) => canLaunchTaskSession(ctx, run.user_id, t), now) : null;
    if (move.do === "take_over" && !takesOn) {
      move = { do: "wait", step: "session", why: `${move.why}, and the account that ran it may no longer work on ${work.change ? "it" : "the task"}: a person decides`, decides: true };
    }
    if (move.do === "wait" && move.decides) {
      if (!run.owed.handed_at) {
        await notifyAsker(ctx, run, work, `Not live, and yours to decide: ${workWords(work)}. ${move.why.replace(/: a person decides$/, "")}, so nothing starts it again by itself.`);
        said.handed_at = said.told_at = now;
      }
    } else await tellIfDue("why" in move ? move.why : "It restarts now");

    if (move.do === "wait") {
      await later({ ...said, step: move.step, why: move.why });
      return move.step;
    }
    if (move.do === "restart") {
      const station = lineStation ?? resumeStationOf({ kind: "no_start", station: null }, run, (await runWorkflowOf(ctx, run)) as any) ?? "start";
      try {
        await resumeFailedRunCore(ctx, run.user_id, run._id, station);
      } catch (e) {
        // Its refusals come before any write: the change goes to its session at the next look.
        if (!(e instanceof ConvexError)) throw e;
        // What was said at the stop promised a restart, so the stop is told anew from here.
        await later({ ...said, stopped_at: now, restarts: run.owed.restarts + 1, why: `It could not restart: ${String(e.data)}` });
        return "refused";
      }
      await ctx.db.patch(run._id, { owed: { ...run.owed, ...said, restarts: run.owed.restarts + 1, step: "restart", why: "Restarted by itself" }, owed_look_at: undefined });
      await say(lineStation ? "The run stopped only because the landing line was long, and nobody took it up. It asks for its turn again by itself." : "The run was stopped to make room and has started again by itself, on the same machine and commit.");
      return "restarted";
    }
    if (move.do === "ask") {
      // Told already when the run stopped, as a rule: then this only starts the session's time, from now, since a blocker
      // may have held the change until today. A stop that promised a restart no machine can give is told anew.
      const heard = await tellStop(ctx, run, task, restartsItself({ then: run.cancel_then, restarts: run.owed.restarts }) ? now : run.owed.stopped_at);
      // Not reached: the next look finds no answer in time and starts a new session.
      await later({ ...said, asked_at: now, asked: heard?.session, step: "session", why: heard ? "Its session was told to ship it again" : "Its session could not be reached" });
      return "asked";
    }
    const { conversationId } = await spawnSessionForTask(ctx, run.user_id, await takesOn!(), {
      initial_message: [
        `Take over shipping ${workRef(work)}. A person sent this change to ship, its run stopped, and ${session ? "its session did not take it up again" : "its session is gone"}.`,
        fencedReport(run),
        `Read ${work.change ? `the change (\`cast change show ${workRef(work)}\`)` : "the task's comments"} and the run's findings first. Work on the branch the change already has, settle what is still open, and run \`cast flow run${shipFlag(work)}\` until it is live. ${owedWords(work)}`,
      ].join("\n\n"),
    });
    await later({ ...said, asked_at: now, asked: conversationId as Id<"conversations">, took_over: true, step: "takeover", why: "A new session has it" });
    await say(`${move.why}, so a new session takes the change over.`, conversationId as Id<"conversations">);
    return "taken_over";
  },
});

/** Tell the person who asked, once, that their change is still not live. */
async function tellPerson(ctx: any, run: Run, work: OwedWork, why: string, now: number): Promise<void> {
  const hours = Math.round((now - run.owed!.since) / 3_600_000);
  await notifyAsker(ctx, run, work, `Not live after ${hours} hours: ${workWords(work)}. ${why}.`);
}

async function notifyAsker(ctx: any, run: Run, work: OwedWork, message: string): Promise<void> {
  const user = await askerOf(ctx, run, work);
  if (!user) return;
  await ctx.runMutation(internal.notificationRouter.emit, {
    event_type: "task_failed", direct_recipient_id: user._id, ...workEntity(work), actor_name: "Codecast",
    message,
  });
}
