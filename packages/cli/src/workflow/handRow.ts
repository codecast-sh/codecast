// What a run reads and asks of its stations' sessions through the server: their rows, the answers they left, the stops
// it makes, and a presenter's return.
import { c } from "../colors.js";
import { newestSendSince, REVIVE_GRACE_MS } from "./asleepHand.js";
import { cliCall } from "./cliCall.js";
import { isStopped } from "./handStop.js";
import type { RunOptions } from "./runner.js";
import type { Subject } from "./subjectStation.js";
import type { WorkflowGraph, WorkflowNode } from "./types.js";
import { leftVerdict } from "./verdictAsk.js";

export const CLOCK_SKEW_MS = 2_000; // how far the server's clock may lag this machine's when a pin's time is read against one taken here

/**
 * When a writer's brief reached its session (flows.md FL4): the newest send from the run's session to it since the
 * brief went out, once delivered. "pending" while it waits in the queue (typed in counts as waiting too: a busy
 * agent holds it until its turn ends); null when nothing can say (no run session, a backend without the route, no
 * such send listed, a send that failed or whose landing is unconfirmed).
 */
export async function briefDeliveredAt(options: RunOptions, subject: Subject & { sentAt: number }): Promise<number | "pending" | null> {
  if (!options.runSession) return null;
  const read = await cliCall(options, "/cli/messages/status", { to: subject.conversationId, from: options.runSession });
  if (!Array.isArray(read?.sends)) return null;
  const send = newestSendSince(read.sends, subject.sentAt); // the newest send is the brief
  if (!send) return null;
  if (send.status === "delivered" && typeof send.delivered_at === "number") return send.delivered_at;
  return send.status === "pending" || send.status === "injected" ? "pending" : null;
}

/** Whether a station's every edge routes on the handoff, so that the task answers for it. */
export function routesOnHandoff(node: WorkflowNode, graph: WorkflowGraph, options: RunOptions): boolean {
  const outgoing = graph.edges.filter((e) => e.from === node.id);
  return !!options.taskId && outgoing.length > 0 && outgoing.every((e) => /\bhandoff\b/.test(e.condition ?? ""));
}

/** Whether the run's task stands handed off: in review, with how the hand ended. */
export async function handedOff(options: RunOptions): Promise<boolean> {
  const task = await cliCall(options, "/cli/work/get", { short_id: options.taskId });
  return String(task?.status || "") === "in_review" && !!task?.execution_status;
}

/** Stop a session of the run's own, on the record as the run's doing where the server keeps one (handStop.ts). */
export const killHand = (session: string, options: RunOptions, kept: boolean): Promise<any> => cliCall(options, "/cli/sessions/kill", { session, ...(kept ? { run_id: options.runId ?? "unregistered" } : {}) });

/** The inbox row of one of the run's sessions, named by its id or short id: undefined when the read does not list it,
 *  null when the read failed, which says nothing about the session. */
export async function readHandRow(ref: string, options: RunOptions): Promise<any> {
  const read = await cliCall(options, "/cli/inbox", { session_ids: [ref], show_all: true, include_killed: true, limit: 5 });
  if (!Array.isArray(read?.sessions)) return null;
  if (!read.sessions.length) return undefined;
  return read.sessions.find((r: any) => r.id === ref) ?? read.sessions.find((r: any) => ref.length === 7 && String(r.id).startsWith(ref)) ?? null;
}

/** The same, read again while the server does not answer: null only when it did not for the whole grace. */
export async function knownHandRow(ref: string, options: RunOptions): Promise<any> {
  const until = Date.now() + (options.reviveGraceMs ?? REVIVE_GRACE_MS);
  for (;;) {
    const row = await readHandRow(ref, options);
    if (row !== null || Date.now() >= until) return row;
    await new Promise((r) => setTimeout(r, options.pollIntervalMs ?? 10_000));
  }
}

/** How long a presenter sent back its brief has to come back for it before a fresh hand presents instead. */
export const PRESENTER_GRACE_MS = 10 * 60_000;

/** Whether a presenter sent back its brief comes back for it within the grace: it reads live, or it has pinned since
 *  `since`. A killed one never does. */
export async function presenterBack(conversationId: string, since: number | null, options: RunOptions): Promise<boolean> {
  const until = Date.now() + (options.presenterGraceMs ?? PRESENTER_GRACE_MS);
  const pollInterval = options.pollIntervalMs ?? 10_000;
  for (;;) {
    const row = await readHandRow(conversationId, options);
    if (isStopped(row)) return false;
    if (row?.is_live) return true;
    const pinned = await cliCall(options, "/cli/sessions/state/get", { session: conversationId });
    if (typeof pinned?.at === "number" && (since === null || pinned.at > since)) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, pollInterval));
  }
}

/** A presenter that cannot come back has been stopped (notGone), and the cards it left waiting are taken back, so
 *  the fresh hand's card is the only one its gate can adopt. */
export async function retirePresenter(conversationId: string, shortId: string, options: RunOptions): Promise<void> {
  console.log(`${c.yellow}  ${shortId} did not come back for its brief; a fresh hand presents${c.reset}`);
  const row = await readHandRow(conversationId, options);
  const listed = row?.session_id ? await cliCall(options, "/cli/decide", { action: "ls", session_id: row.session_id }) : null;
  for (const d of listed?.decisions ?? []) {
    if (d.status === "pending") await cliCall(options, "/cli/decide", { action: "cancel", decision_id: d.short_id ?? d.id });
  }
}

/** How a station's hand answers, and whether one that is down or stopped had. */
export function handAnswers(node: WorkflowNode, graph: WorkflowGraph, context: Record<string, string>, options: RunOptions) {
  const answersByHandoff = routesOnHandoff(node, graph, options);
  const enteredAt = Date.now();
  const verdictSince = () => (Number(context[`${node.id}.hand_at`]) || enteredAt) - CLOCK_SKEW_MS;
  // A hand's answer that stands on the run's task, where its own row cannot show it: its handoff, or its verdict. One
  // that then died or was stopped has answered all the same. Null when it could not be read.
  const answeredOnTask = async (id: string): Promise<boolean | null> => {
    if (answersByHandoff && await handedOff(options)) return true;
    return !!node.reviewer && await leftVerdict((route, body) => cliCall(options, route, body), options.taskId, verdictSince(), id);
  };
  // The same, or the outcome it pinned. `after` is the pin a presenter left last visit, which is no answer to this one.
  const leftOutcome = async (id: string, after?: number | null): Promise<boolean | null> => {
    const pin = await cliCall(options, "/cli/sessions/state/get", { session: id });
    if (!pin) return null;
    const fresh = after === undefined || (typeof pin.at === "number" && (after === null || pin.at > after));
    if (fresh && (pin.status === "blocked" || (pin.status === "done" && !answersByHandoff))) return true;
    return answeredOnTask(id);
  };
  return { answersByHandoff, verdictSince, answeredOnTask, leftOutcome };
}

// How long a hand asked for its missing handoff has to start answering before
// a finished reading counts again: the message lands at its next turn.
export const HANDOFF_ASK_GRACE_MS = 3 * 60_000;

/** What a run keeps of a station's hand, so that one resumed waits on it again and reads its work since it started. */
export const handKeys = (id: string): string[] => [`${id}.session_id`, `${id}.conversation_id`, `${id}.hand_at`];
