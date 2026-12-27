// A card hidden while its run still waits on it (line-versions.md LV3). Lists
// hide a superseded card (lib/superseded.ts currentDecisions), but hiding it
// does not close it: the run stays paused at the gate, and nobody sees the
// card that would move it. This sweep tells the run's session once per card
// and reason, so the session re-asks the card or takes it back. The same sweep
// tells the asking session about a card still waiting on a task that closed
// (done or dropped), so it withdraws the card or moves it onto live work: a
// run's card, a card from before a task's close took back its cards
// (sessionDecisions.withdrawClosedTaskAsks), or one whose close skipped that.
// A killed or ended session is not told; the sweep counts its cards instead.
// A card whose own time to answer has passed is told about here too (tellPassed.ts).
import { v } from "convex/values";
import { internalMutation } from "./functions";
import type { Doc } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { runSenderName } from "@codecast/shared/contracts/runSender";
import { SUPERSEDED_WORDS, type Superseded } from "@codecast/shared/contracts/superseded";
import { decisionSuperseded, newLineMemo } from "./lib/superseded";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { enqueuePendingMessage } from "./pendingMessages";
import { tellPassed } from "./tellPassed";

const PAGE = 100;

/** The session a run answers to: the one that started it, else the one its card was asked in. */
async function runSessionOf(ctx: any, run: Doc<"workflow_runs">, d: Doc<"session_decisions">): Promise<Doc<"conversations"> | null> {
  const id = run.spawner_conversation_id && !run.spawner_stand_in ? run.spawner_conversation_id : d.conversation_id;
  return await ctx.db.get(id);
}

/** A session that can still read a message: neither killed nor ended. */
const reachable = (s: Doc<"conversations"> | null): s is Doc<"conversations"> => !!s && !s.inbox_killed_at && !s.ended_at;

/** A card still waiting after its task closed: withdraw it, or move it onto live work. */
function closedTaskLine(d: Doc<"session_decisions">, task: Doc<"tasks">, run: Doc<"workflow_runs"> | null): string {
  const handle = d.short_id ?? String(d._id);
  // Withdrawing ends a run only while it is paused on this very card (sessionDecisions.withdrawCore).
  const endsRun = !!run && run.status === "paused" && String(run.gate_decision_id ?? "") === String(d._id);
  return `Decision ${handle} ("${d.question}") still waits in the person's queue, but its task ${task.short_id} is ${task.status}. Take it back (\`cast decide cancel ${handle}\`)${endsRun ? ", which ends the run" : ""}, or, if it still needs an answer, move it onto the live task it belongs to (\`cast decide edit ${handle} --task <ct-N>\`).`;
}

/** What the session should do about it: a step the flow renamed or dropped is asked again; anything else moved on. */
function hiddenCardLine(d: Doc<"session_decisions">, run: Doc<"workflow_runs">, task: Doc<"tasks"> | null, s: NonNullable<Superseded>): string {
  const handle = d.short_id ?? String(d._id);
  const why = `${SUPERSEDED_WORDS[s.why]}${s.by ? ` (${s.by})` : ""}`;
  const next =
    (s.why === "station_gone" || s.why === "line_changed") && task?.short_id
      ? `Re-ask it at the step as the flow has it now (\`cast workflow reask ${task.short_id}\`), or take it back (\`cast decide cancel ${handle}\`), which ends the run.`
      : `If the work moved on, take it back (\`cast decide cancel ${handle}\`), which ends the run; if it still needs an answer, say so to the person.`;
  return `Decision ${handle} ("${d.question}") is hidden from every queue: ${why}. The run still waits at ${run.gate_node_id} for its answer, so nothing moves until this session acts. ${next}`;
}

/**
 * One page of pending decisions, oldest first. A card bound to a run that still
 * waits at its gate and judged superseded tells the run's session, once per
 * card and reason; any other card whose task is done or dropped tells the
 * session that asked it (a run's card: the run's session), once per card
 * (the pending message's client id). A codecast approval card has no asker
 * and is left alone. A killed or ended session is not told: its card is
 * counted in `unreached` (and stays in `cast decide stale`). Schedules the
 * next page until the queue is read.
 */
export const tellHiddenCards = internalMutation({
  args: { after: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const rows: Doc<"session_decisions">[] = await ctx.db
      .query("session_decisions")
      .withIndex("by_status_created", (q) => q.eq("status", "pending").gt("created_at", args.after ?? 0))
      .take(PAGE);
    const memo = newLineMemo();
    const told: string[] = [];
    const unreached: string[] = [];
    const passed: string[] = [];
    const now = Date.now();
    const tell = async (d: Doc<"session_decisions">, session: Doc<"conversations"> | null, from: Doc<"users">["_id"], client_id: string, body: string, name: string) => {
      const handle = d.short_id ?? String(d._id);
      if (!reachable(session)) return void unreached.push(handle);
      const already = await ctx.db.query("pending_messages").withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", session._id).eq("client_id", client_id)).first();
      if (already) return;
      // A send refused (a hosted session the sender does not own) leaves the rest of the page to be told.
      await enqueuePendingMessage(ctx, session, from, { content: formatSessionMessage("unknown", body, { name }), client_id }).then(
        () => told.push(handle),
        () => {},
      );
    };
    for (const d of rows) {
      if (await tellPassed(ctx, d, now)) passed.push(d.short_id ?? String(d._id));
      const run: Doc<"workflow_runs"> | null = d.workflow_run_id ? await ctx.db.get(d.workflow_run_id) : null;
      const task: Doc<"tasks"> | null = d.task_id ? await ctx.db.get(d.task_id) : run?.task_id ? await ctx.db.get(run.task_id) : null;
      const sender = run ? runSenderName(run.workflow_name ?? "flow", task?.short_id) : "codecast";
      if (run && run.status === "paused" && (!d.gate_node_id || run.gate_node_id === d.gate_node_id)) {
        const s = await decisionSuperseded(ctx, d, memo);
        if (s) {
          await tell(d, await runSessionOf(ctx, run, d), run.user_id, `card-hidden:${d._id}:${s.why}`, hiddenCardLine(d, run, task, s), sender);
          continue;
        }
      }
      if (d.approval_card || !task || !isTerminalTaskStatus(task.status)) continue;
      const session: Doc<"conversations"> | null = run ? await runSessionOf(ctx, run, d) : await ctx.db.get(d.conversation_id);
      await tell(d, session, run?.user_id ?? session?.user_id ?? d.user_id, `card-task-closed:${d._id}`, closedTaskLine(d, task, run), sender);
    }
    if (rows.length === PAGE) await ctx.scheduler.runAfter(0, (internal as any).hiddenCards.tellHiddenCards, { after: rows[rows.length - 1].created_at });
    return { read: rows.length, told, unreached, passed };
  },
});
