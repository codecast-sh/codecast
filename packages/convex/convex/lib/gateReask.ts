// A gate that asks again what a person already answered (ct-109650). A flow re-asks its card when the change moved
// after the answer (a conflict with main resolved, a review round's fix, a Revise carried out) or when the flow would
// not take the answer (an approval that has to be an engineer's). The new card used to repeat the old question word
// for word, so the person read it as the line forgetting their answer ("yes, I already approved it").
// Direct gates explain the stops. Presenter cards already explain the change and link back to the answer.
import type { Doc, Id } from "../_generated/dataModel";
import { rowsOfWork } from "./changeKey";

type Ctx = { db: any };
type AskingRun = Pick<Doc<"workflow_runs">, "_id" | "created_at" | "change_id" | "task_id" | "branch" | "repository" | "workflow_id" | "workspace" | "user_id">;

/** How many of the run's stops since the answer the card names, and how long each may be. */
export const REASK_SINCE_MAX = 3;
const SINCE_CHARS = 240;

/**
 * The latest answered card of this gate: on the run's change across its runs (a stopped run run again asks the same
 * gate; runs with no change share their task's), else on the asking session for this run alone.
 */
export async function previousGateAnswer(
  ctx: Ctx,
  run: AskingRun,
  nodeId: string,
  askerConversationId: Id<"conversations"> | null | undefined,
): Promise<Doc<"session_decisions"> | null> {
  const answeredBy = (index: "by_change" | "by_task", id: string): Promise<Doc<"session_decisions">[]> =>
    ctx.db.query("session_decisions").withIndex(index, (q: any) => q.eq(index === "by_task" ? "task_id" : "change_id", id).eq("status", "answered")).collect();
  const acrossRuns = !!run.change_id || !!run.task_id;
  const rows: Doc<"session_decisions">[] = acrossRuns
    ? await rowsOfWork(run, { change: (id) => answeredBy("by_change", id), task: (id) => answeredBy("by_task", id) })
    : askerConversationId
      ? await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", askerConversationId).eq("status", "answered")).collect()
      : [];
  const ofGate = rows.filter((d) => d.gate_node_id === nodeId && !!d.workflow_run_id && (acrossRuns || String(d.workflow_run_id) === String(run._id)));
  const at = (d: Doc<"session_decisions">) => d.resolved_at ?? d.created_at;
  // Another run's card counts only when that run ran the same flow: a gate id such as "review" recurs across flows.
  for (const d of ofGate.sort((a, b) => at(b) - at(a))) {
    if (String(d.workflow_run_id) === String(run._id)) return d;
    const earlier = await ctx.db.get(d.workflow_run_id);
    if (earlier && String(earlier.workflow_id) === String(run.workflow_id)) return d;
  }
  return null;
}

/** What the earlier card was answered with: the chosen option's words, else the typed answer. */
function answerWords(d: Doc<"session_decisions">): string {
  const label = d.answer_index !== undefined ? d.options[d.answer_index]?.label : undefined;
  const text = (label ?? d.answer_text ?? "").replace(/\s+/g, " ").trim();
  return text.length > 80 ? `${text.slice(0, 79).trimEnd()}…` : text;
}

/** One stop the runner reported, on one line and cut to fit the card. */
function sinceLine(text: string): string {
  const line = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > SINCE_CHARS ? `${line.slice(0, SINCE_CHARS - 1).trimEnd()}…` : line;
}

function recentStops(lines: readonly string[] = []) {
  return [...new Set(lines.map(sinceLine).filter(Boolean))].slice(-REASK_SINCE_MAX);
}

/**
 * The line a re-asked card opens with: who answered what on which card, whether that was an earlier run, and the stops
 * the run reported since. Null when the gate was never answered before.
 */
export function reaskNote(
  previous: Pick<Doc<"session_decisions">, "short_id" | "options" | "answer_index" | "answer_text" | "workflow_run_id"> | null,
  args: { format?: "full" | "reference"; runId: Id<"workflow_runs">; who: string | null; since?: ReadonlyArray<string> },
): string | null {
  if (!previous) return null;
  const answer = answerWords(previous as Doc<"session_decisions">);
  const card = previous.short_id ?? "an earlier card";
  const earlierRun = previous.workflow_run_id && String(previous.workflow_run_id) !== String(args.runId) ? " in an earlier run" : "";
  const said = answer ? `answered "${answer}"` : "answered";
  const reference = `${args.who ?? "A person"} ${said} on ${card}`;
  if (args.format === "reference") return `Previous decision · ${reference}.`;
  const head = `**Asked again.** ${reference}${earlierRun}, and the run came back to this question.`;
  const since = recentStops(args.since);
  if (!since.length) return head;
  return `${head} Since then:\n${since.map((s) => `- ${s}`).join("\n")}`;
}

/** The note for a card a gate is about to post, with the answerer's name read from their user row. */
export async function gateReaskNote(
  ctx: Ctx,
  run: AskingRun,
  nodeId: string,
  askerConversationId: Id<"conversations"> | null | undefined,
  since: ReadonlyArray<string> | undefined,
): Promise<string | null> {
  const previous = await previousGateAnswer(ctx, run, nodeId, askerConversationId);
  return previous && formatReask(ctx, run._id, previous, "full", since);
}

async function formatReask(
  ctx: Ctx,
  runId: Id<"workflow_runs">,
  previous: Doc<"session_decisions">,
  format: "reference" | "full",
  since?: readonly string[],
) {
  const whoId = (previous as any).answered_by?.id ?? previous.resolved_by;
  const user = whoId ? await ctx.db.get(whoId).catch(() => null) : null;
  const who = (user?.name as string | undefined)?.trim() || null;
  return reaskNote(previous, { runId, who, since, format });
}

// Preserve the presenter's opening and keep the earlier answer reachable without copying runner logs.
export async function adoptedReask(
  ctx: Ctx,
  run: AskingRun,
  nodeId: string,
  card: Pick<Doc<"session_decisions">, "_id" | "status" | "context_md" | "conversation_id">,
  since: ReadonlyArray<string> | undefined,
): Promise<Pick<Doc<"session_decisions">, "context_md" | "reask">> {
  if (card.status !== "pending" || card.context_md?.startsWith("**Asked again.**")) return {};
  const previous = await previousGateAnswer(ctx, run, nodeId, card.conversation_id);
  if (!previous) return {};
  const note = await formatReask(ctx, run._id, previous, "reference");
  const body = card.context_md?.trim();
  if (!note) return {};
  const reask = { previous: previous.short_id, since: recentStops(since) };
  if (body?.endsWith(note)) return { reask };
  return { reask, context_md: [body, note].filter(Boolean).join("\n\n") };
}
