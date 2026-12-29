// A run that died on its machine rather than on its work resumes itself at the station it died at, twice at most
// (ct-106765). On Union's line such deaths (a signed-out account, a hung session, a session or runner that never
// started, a checkout gone) sat until a person restarted them: 196 of the 2,930 hours Cam's 17 requests took from Dec 2
// to Dec 14. The runner still reports the failure and leaves its blocker on the problem; this module reads its words
// (lineWords.machineDeathOf) and acts in transactions of its own:
//   - a death at the station the run last resumed at, on its first visit there since (a resume is a new attempt, whose
//     visits count from 1), is one more try there: the first resumes after RESUME_AFTER_MS[0], the second after
//     RESUME_AFTER_MS[1], each with a note on the problem, and the next stays stopped with a blocker that says what
//     restarting needs. A run that got past the station and died there on a later visit starts the count again;
//   - a death inside a fan-out's branch, or at its fan-in, resumes the fan-out: its branches run only inside it;
//   - a run whose checkout is gone cannot go on where it was: the line's own run puts its problem back in the line's
//     queue for a fresh run (orgLine.requeueCore), and any other run stays stopped with a blocker;
//   - a run whose machine is gone (goneMachines.ts, which ends it) is the same only when it never got past its start: a
//     fresh run starts its branch over from main, so started work stays stopped, with a blocker saying where it is;
//   - the resume is flowStops' incident resume: queued for a role's run, which the line's sweep carries out on its own
//     machine, else at once (resumeFailedRunCore).
// A person who acts first wins. Each step reads the run again, and a run resumed, replaced, or whose problem closed
// since is left as it is.
import { ConvexError, v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { machineDeathOf, machineDeathWords, type MachineDeath, type MachineDeathKind } from "@codecast/shared/contracts/lineWords";
import { matchGateChoice, ownWordsOf, standingGateAnswer } from "@codecast/shared/contracts/gateReply";
import { optionIsShip } from "@codecast/shared/contracts/shipAnswer";
import { lineSlugOf } from "@codecast/shared/contracts/lineSlug";
import { tookPastStart } from "@codecast/shared/contracts/runStart";
import { resumeFailedRunCore } from "./failedRunResume";
import { lineResumes, standsForTask } from "./flowStops";
import { requeueCore } from "./orgLine";
import { scheduleFailedTell } from "./runStopTell";
import { insertTaskComment } from "./tasks";
import { projectLeadRole } from "./lib/orgAccess";
import { runWorkflowOf } from "./lib/runGraph";
import { withRunnerNames } from "./lib/runnerNames";

/** Resumes at one station in a row before the run stays stopped for a person. */
export const MACHINE_TRIES = 2;
const MINUTE = 60_000;
/** When each try resumes: the first once the dead runner has finished reporting, the second after the machine has had
 *  time to come back (an account signed in again, a hung process gone). */
export const RESUME_AFTER_MS = [2 * MINUTE, 30 * MINUTE] as const;
const AUTHOR = "line";

/** How far past its time a resume may start before it counts as not coming. */
const RESUME_SLACK_MS = 10 * MINUTE;

/**
 * Whether a run its machine killed is still going to resume itself: its last death was read and that try's time has not
 * passed, or the death is too fresh to have been read (`stopped_at`). False once it gave up, and also when no try will
 * come: the death was never taken up (another run of the task is newer) or its resume was refused.
 */
export function resumesItself(run: Pick<Doc<"workflow_runs">, "fail_reason" | "machine_tries" | "updated_at">, stoppedAt: number, now: number): boolean {
  if (!machineDeathOf(run.fail_reason)) return false;
  const tried = run.machine_tries?.failed_at === run.updated_at ? run.machine_tries : undefined;
  if (tried?.gave_up) return false;
  return now < (tried ? tried.at + (RESUME_AFTER_MS[tried.tries - 1] ?? 0) : stoppedAt) + RESUME_SLACK_MS;
}

type Graph = { nodes?: Array<{ id: string; type?: string; label?: string }>; edges?: Array<{ from: string; to: string }> } | null;

/** Where a run its machine killed resumes: the station its words name, else where it stood; the fan-out when that is a
 *  branch of one or its fan-in. Null when it stood nowhere yet. */
export function resumeStationOf(death: MachineDeath, run: { current_node_id?: string | null }, graph: Graph): string | null {
  const nodes = graph?.nodes ?? [];
  const edges = graph?.edges ?? [];
  const typeOf = (id: string) => nodes.find((n) => n.id === id)?.type;
  const fanoutInto = (id: string) => edges.find((e) => e.to === id && typeOf(e.from) === "parallel_fanout")?.from;
  const at = death.station ?? run.current_node_id ?? null;
  if (!at) return null;
  const viaBranch = fanoutInto(at);
  if (viaBranch) return viaBranch;
  if (typeOf(at) === "parallel_fanin") {
    for (const e of edges) if (e.to === at && fanoutInto(e.from)) return fanoutInto(e.from)!;
  }
  return at;
}

/** Whether the run died at `station` on its first visit since it last resumed there, so the death is the same failure
 *  again. A station's row keeps only its latest visit, and a resume counts visits from 1; a runner that reports no
 *  visits counts as the same failure, which keeps its tries capped. */
const diedOnArrival = (run: Doc<"workflow_runs">, station: string) => {
  const visits = (run.node_statuses ?? []).find((n) => n.node_id === station)?.visits;
  return visits === undefined || visits <= 1;
};

/** What restarting needs once the tries are spent, by how the machine failed. */
const RESTART_NEEDS: Record<Exclude<MachineDeathKind, "checkout_gone" | "machine_gone">, string> = {
  signed_out: "the machine's account signed in again",
  no_work: "the reason its sessions hang found",
  no_start: "sessions starting on it again",
  no_runner: "its daemon starting runs again",
};

/** Why a run whose machine is gone is not started again, or "": an answer that was no yes, or work already begun, which a
 *  fresh run would leave behind (its branch starts from main: cli freshRunBranch). */
function heldBack(run: Doc<"workflow_runs">): string {
  const answer = standingGateAnswer(run);
  if (answer) {
    const words = (matchGateChoice(answer, (run.gate_choices ?? []).filter((c) => c.key))?.label ?? ownWordsOf(answer)).replace(/^\[.\]\s*/, "");
    if (!optionIsShip(words)) return ` Its card was answered "${words}", so no fresh run starts by itself.`;
  }
  return tookPastStart(run) ? " A fresh run would start over without that work, so none starts by itself." : "";
}

/**
 * A failed run's death read once, scheduled by the runner's failed report (workflow_runs.updateProgress) and by the
 * stranded-run sweep (failStrandedPendingRuns): what it schedules or says, or null when the death is not the machine's
 * or the run no longer stands for an open problem.
 */
export const noteMachineDeath = internalMutation({
  args: { run_id: v.id("workflow_runs") },
  handler: async (ctx, args): Promise<"resumes" | "requeued" | "stopped" | null> => {
    const run: Doc<"workflow_runs"> | null = await ctx.db.get(args.run_id);
    if (!run || run.status !== "failed" || run.resume_queued || run.machine_tries?.failed_at === run.updated_at) return null;
    const death = machineDeathOf(run.fail_reason);
    if (!death || !(await standsForTask(ctx, run))) return null;
    const task: Doc<"tasks"> = (await ctx.db.get(run.task_id!))!;
    const wf = await runWorkflowOf(ctx, run);
    const graph = wf as Graph;
    const station = resumeStationOf(death, run, graph) ?? "start";
    const label = graph?.nodes?.find((n) => n.id === station)?.label || station;
    const machine = (await withRunnerNames(ctx, [run]))[0].runner_device_name || "its machine";
    const now = Date.now();
    const say = (comment_type: "note" | "blocker", text: string) =>
      insertTaskComment(ctx, task._id, { author: AUTHOR, comment_type, text, ...(run.primary_conversation_id ? { conversation_id: run.primary_conversation_id } : {}) });
    const record = (tries: number, gave_up?: boolean) =>
      ctx.db.patch(run._id, { machine_tries: { station, tries, at: now, failed_at: run.updated_at, ...(gave_up ? { gave_up } : {}) } });

    if (death.kind === "checkout_gone" || death.kind === "machine_gone") {
      await record(0, true);
      const gone = death.kind === "machine_gone"
        ? `${label} could not go on: ${run.fail_reason}.`
        : `${label} could not go on on ${machine}: the checkout the run ran from is gone.`;
      const role = await projectLeadRole(ctx, task);
      let refused = death.kind === "machine_gone" ? heldBack(run) : "";
      // The line's own run: the role's flow, or, for one with nothing made yet, whatever flow its live flow's rules picked.
      const linesOwn = role && (wf?.slug === lineSlugOf(role) || (death.kind === "machine_gone" && run.org_role_id === role._id));
      if (!refused && linesOwn) {
        try {
          const { queued } = await requeueCore(ctx, run.user_id, task.short_id!, now);
          await say("note", `${gone} ${queued}`);
          return "requeued";
        } catch (e) {
          if (!(e instanceof ConvexError)) throw e;
          refused = ` Putting it back in the line's queue was refused: ${String(e.data)}.`;
        }
      }
      await say("blocker", `${gone}${refused || " The line does not start this run's flow, so it stays stopped."} Restarting needs a new run from a checkout that holds its branch.`);
      return "stopped";
    }

    const prev = run.machine_tries;
    const tries = prev && prev.station === station && !prev.gave_up && diedOnArrival(run, station) ? prev.tries : 0;
    const what = `${label} stopped on ${machine}: ${machineDeathWords[death.kind]}.`;
    if (tries >= MACHINE_TRIES) {
      await record(tries, true);
      await say("blocker", `${what} The run already resumed itself there ${MACHINE_TRIES} times in a row, so it stays stopped. Restarting needs ${RESTART_NEEDS[death.kind]}, then \`cast workflow resume ${task.short_id} --at ${station}\`.`);
      return "stopped";
    }
    await record(tries + 1);
    const after = RESUME_AFTER_MS[tries];
    await ctx.scheduler.runAfter(after, internal.machineDeaths.resumeMachineDeath, { run_id: run._id, station, noted_at: now });
    const again = tookPastStart(run) && station !== "start" ? `resumes itself at ${label}` : "starts again from the top";
    await say("note", `${what} The run ${again} in ${Math.round(after / MINUTE)} minutes, try ${tries + 1} of ${MACHINE_TRIES}.`);
    return "resumes";
  },
});

/** One try, carried out when its time comes, unless the run moved since its death was read: a person resumed it (and
 *  any later death was read again, with its own try), a newer run replaced it, or its problem closed. True when it
 *  resumed or was queued to. */
export const resumeMachineDeath = internalMutation({
  args: { run_id: v.id("workflow_runs"), station: v.string(), noted_at: v.number() },
  handler: async (ctx, args): Promise<boolean> => {
    const run: Doc<"workflow_runs"> | null = await ctx.db.get(args.run_id);
    if (!run || run.status !== "failed" || run.machine_tries?.at !== args.noted_at || run.machine_tries.gave_up || run.resume_queued) return false;
    if (!(await standsForTask(ctx, run))) return false;
    try {
      await resumeFailedRunCore(ctx, run.user_id, run._id, args.station, { queue: await lineResumes(ctx, run) });
      return true;
    } catch (e) {
      // Its refusals (a trial's run, a station the run lacks) come before any write; the runner's blocker stands, and
      // the run's session hears that it stays stopped.
      if (!(e instanceof ConvexError)) throw e;
      await ctx.db.patch(run._id, { machine_tries: { ...run.machine_tries, gave_up: true } });
      await scheduleFailedTell(ctx, run._id, Date.now());
      return false;
    }
  },
});
