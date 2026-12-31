// Why a run failed, in the words the run row, the task and its stop card carry.
import { failReasonWords, handedBackWords, roundsOutWords } from "@codecast/shared/contracts/lineWords";
import * as fs from "fs";
import { defaultExec, type Exec } from "../lineMerge.js";
import { extractJsonOutput } from "./condition";
import type { WorkflowGraph, WorkflowRunState } from "./types";

/**
 * A dead end names the task fields its node's edges route on, as they read:
 * an implement that ended without a handoff says so, not a review_verdict no
 * edge of its own asks about.
 */
export function deadEndReason(graph: WorkflowGraph, nodeId: string, outcome: string, context: Record<string, string>): string {
  const routedOn = ["handoff", "review_verdict"].filter((k) =>
    k in context && graph.edges.some((e) => e.from === nodeId && new RegExp(`\\b${k}\\b`).test(e.condition ?? "")));
  return `no outgoing edge from ${nodeId} (outcome ${outcome}${routedOn.map((k) => `, ${k} ${context[k]}`).join("")})`;
}

/**
 * A run the daemon handed a runner that cannot read the line profile fails
 * with the profile's words. Left unreported it stayed taken until the server's
 * sweep called it unclaimed (a profile key newer than the machine's cast,
 * Union 2026-10-15).
 */
export function profileFailure(startNodeId: string, message: string) {
  return startFailure(startNodeId, `the line profile could not be read on this machine: ${message}`);
}

/**
 * A run whose graph does not validate fails at its start with the errors, before any station runs. Left unreported, the
 * runner exited and the run stayed taken (a station brief still written as `@file`, ct-110385).
 */
export function invalidGraphFailure(startNodeId: string, errors: string[]) {
  return startFailure(startNodeId, `the flow is not valid: ${errors.join("; ")}`);
}

function startFailure(startNodeId: string, fail_reason: string) {
  return {
    current_node_id: startNodeId,
    node_id: startNodeId,
    node_status: "failed" as const,
    run_status: "failed" as const,
    fail_reason,
  };
}

/**
 * A run this machine cannot resume at all (its checkout is gone, its graph no
 * longer has the node it stood at) fails with why. Left live, the daemon's
 * sweep launched a runner for it every few minutes that refused and exited,
 * for weeks: two runs on 2026-12-05, one 36 days old. A failed run can still
 * be resumed from a station of its graph once the cause is fixed.
 *
 * Only the run's own machine (its runner_device) records the refusal: what
 * this one lacks (a checkout, a checkpoint) another may hold, so a resume
 * tried elsewhere refuses without failing the run. Null means report nothing.
 */
export function resumeRefused(run: { current_node_id?: string | null; runner_device?: string | null }, device: string, why: string) {
  if (!run.runner_device || run.runner_device !== device) return null;
  return {
    current_node_id: run.current_node_id || "start",
    run_status: "failed" as const,
    fail_reason: `cannot resume on this machine: ${why}`,
  };
}

/**
 * Why this machine cannot take a mid-run row up again, or null: its checkout is gone, or its pull request, which the
 * server has no row of (`pr_unseen`), was closed. Asked before the run's graph is read, since a graph kept in
 * the checkout goes with it. One GitHub does not answer for stops nothing (the run's own stations ask again), nor does a
 * merged one: Merge reads that and finishes, which is how a runner that died before recording its merge goes on.
 * `note` is what the run's task is told; a checkout gone has none, since the server says that itself (machineDeaths.ts).
 */
export function resumeBlocked(run: { pr_unseen?: boolean; pr?: { repository: string; number: number } | null }, projectPath: string, exec: Exec = defaultExec): { why: string; note?: string } | null {
  if (!fs.existsSync(projectPath)) return { why: `its checkout ${projectPath} is gone` };
  if (!run.pr_unseen || !run.pr) return null;
  const { repository, number } = run.pr;
  const read = exec("gh", ["pr", "view", String(number), "--repo", repository, "--json", "state", "--jq", ".state"], projectPath);
  const state = read.status === 0 ? read.stdout.trim().toLowerCase() : "";
  if (state !== "closed") return null;
  const why = `its pull request ${repository}#${number} is closed`;
  return { why, note: `Not resumed: ${why}. The run stays failed. If the change is still wanted, start a new run.` };
}

export const quotedTitle =(context: Record<string, string>, fallback: string) => {
  const title = context["task_title"] || fallback;
  return `“${title.length > 80 ? `${title.slice(0, 79)}…` : title}”`;
};

// A fence that cannot be closed by the text inside it.
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`{3,}/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

/**
 * What a station said when it failed, for a person reading cold. A check
 * that prints `{ steps: [{ name, ok, detail }], logs }` on stdout (line-
 * profile.md LP4) reads as a checklist; the rest of its output, the human
 * log, follows as a code block rather than prose a markdown renderer would
 * fold into one paragraph.
 */
type CheckStep = { name: string; ok?: boolean; detail?: unknown };
const checkSteps = (json: any): CheckStep[] => Array.isArray(json?.steps) ? json.steps.filter((s: any) => typeof s?.name === "string") : [];

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
const SAYS_WHY = /\b(error|errors|fail|failed|failing|failure|cannot|could not|not found|does not exist|denied|refused|TS\d{4})\b/i;
// A count of nothing wrong ("✓ cli: 0 errors", "0 failed", "no errors"), as a passing step prints it: no reason.
const NOTHING_WRONG = /\b(?:0|no)\s+(?:errors?|failures?|failed|failing)\b/gi;
const saysWhy = (line: string) => SAYS_WHY.test(line.replace(NOTHING_WRONG, ""));

/**
 * What a station's output comes to, in one line a person reads at a glance: the
 * steps a check (LP4 `{ steps: [{ name, ok, detail }] }`) marks failed, each
 * with the start of its detail, else the last line that says what went wrong (a count of nothing wrong never does).
 * The whole output stays on the run; this is what a stop's words carry.
 */
export function outputSummary(text: string, json?: unknown, max = 400): string {
  const steps = checkSteps(json);
  if (steps.length) {
    const failed = steps.filter((s) => s.ok === false);
    if (!failed.length) return "every step passed";
    const each = Math.max(60, Math.floor(max / failed.length) - 4);
    return clip(failed.map((s) => clip(s.detail ? `${s.name} (${String(s.detail)})` : s.name, each)).join("; "), max);
  }
  const lines = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n").map((l) => l.trim()).filter((l) => l && !/^[{[]/.test(l));
  return clip([...lines].reverse().find(saysWhy) ?? lines[lines.length - 1] ?? "", max);
}

export function stationFailureMarkdown(context: Record<string, string>, nodeId: string): string {
  let json: any;
  try { json = JSON.parse(context[`${nodeId}.json`] ?? ""); } catch {}
  const steps = checkSteps(json);
  const list = steps.map((s: any) => `- ${s.ok === false ? "✗" : "✓"} ${s.name}${s.ok === false && s.detail ? `: ${String(s.detail)}` : ""}`).join("\n");
  const raw = context[`${nodeId}.output`] || context["last_error"] || "";
  const log = raw.split("\n").filter((line) => !(json && /^\s*\{/.test(line) && extractJsonOutput(line) !== undefined)).join("\n").trim();
  const tail = log.length > 1500 ? `…${log.slice(-1500)}` : log;
  return [list, tail ? fenced(tail) : "", typeof json?.logs === "string" ? `Logs: ${json.logs}` : ""].filter(Boolean).join("\n\n");
}

/**
 * The hand's handoff that stopped the run (blocked, needs_context), or null. The run reads `handoff` off the task, whose
 * execution status an earlier run's failure also sets, so a run whose own step failed (`stopped_on_error`) stopped on
 * that error whatever the task says: the session handed nothing back.
 */
export function handedBack(state: Pick<WorkflowRunState, "context" | "currentNodeId">): "blocked" | "needs_context" | null {
  const handoff = state.context["handoff"];
  if (handoff !== "blocked" && handoff !== "needs_context") return null;
  return state.context["stopped_on_error"] === state.currentNodeId ? null : handoff;
}

/**
 * A station that ran out of rounds (runner.ts Stage 1, `max_visits`), in the words the card and the session the run
 * came from both carry: how many rounds it ran, the station that sent the last one back (the station that routed into
 * the visit over the limit), and what that one said. A segment's stop exit says it in its own words ($stop_reason):
 * its output is only the name of the exit it took, so a card that read the output put that station's name over
 * nothing (Union ct-97798, 2026-11-29: Land's Changes asked, four rounds of prompt-guard and review findings).
 */
export function roundsOut(graph: WorkflowGraph, state: WorkflowRunState): { visits: number; sentBack?: string; ran: string; detail: string } {
  const label = (id: string) => graph.nodes.get(id)?.label || id;
  const at = state.currentNodeId;
  const visits = graph.nodes.get(at)?.max_visits ?? state.visitCounts[at] - 1;
  const from = state.completed[state.completed.length - 1];
  const sentBack = from && from !== at ? from : undefined;
  const said = !sentBack ? ""
    : graph.nodes.get(sentBack)?.segment_exit === "stop" ? (state.context["stop_reason"] ?? "").trim()
    : state.context[`${sentBack}.outcome`] === "failure" ? stationFailureMarkdown(state.context, sentBack)
    : (state.context["review_note"] ?? "").trim();
  return {
    visits,
    sentBack,
    ran: `ran ${visits} times, the most this flow allows${sentBack ? `, and ${label(sentBack)} sent the last round back` : ""}`,
    detail: sentBack && said ? `**${label(sentBack)}**\n\n${said}` : "",
  };
}

/**
 * The failure path's card (the-line.md L4): a question that says what
 * stopped the run and a body that shows why, from the station that sent the
 * last round back. The blocker comment is `summary` over the same body.
 */
export function taskStopCard(graph: WorkflowGraph, state: WorkflowRunState, taskId: string): { question: string; summary: string; body: string } {
  const reason = state.failReason || "workflow failed";
  const label = (id: string) => graph.nodes.get(id)?.label || id;
  const title = quotedTitle(state.context, taskId);
  const handoff = handedBack(state);
  const at = state.currentNodeId;
  const hand = at ? state.context[`${at}.session_id`] : undefined;
  const footer = hand ? `\n\n${label(at)} session: ${hand}` : "";
  if (handoff) {
    const said = state.context["last_error"] ? fenced(state.context["last_error"].slice(0, 1500)) : "";
    return {
      question: `${label(at)} handed off ${handoff} on ${title}. What next?`,
      summary: handedBackWords(label(at), handoff),
      body: `${said}${footer}`.trim(),
    };
  }
  if (/max_visits/.test(reason)) {
    const { visits, sentBack, ran, detail } = roundsOut(graph, state);
    // Its edge label ("checks failed", "changes") is the reason the round was sent back.
    const edgeLabel = sentBack ? graph.edges.find((e) => e.from === sentBack && e.to === at)?.label : undefined;
    const says = sentBack ? `${label(sentBack)} still says “${edgeLabel || state.context[`${sentBack}.outcome`] || "failed"}”` : "";
    return {
      question: `${sentBack ? `${says} after` : "Stopped after"} ${visits} ${label(at)} rounds on ${title}. What next?`,
      summary: roundsOutWords(label(at)),
      body: `**${label(at)} ${ran}.** The task is parked in review as blocked.${detail ? `\n\n${detail}` : ""}${footer}`,
    };
  }
  // The reason already says it when it is the station's own error: shown once.
  const error = state.context["last_error"]?.trim();
  const detail = error && !reason.includes(error) ? fenced(error.slice(0, 1500)) : "";
  return { question: `${title} failed. What next?`, summary: failReasonWords(reason, label), body: `${detail}${footer}`.trim() };
}
