import { foreignTaskSource } from "@codecast/shared/tasks";
import { nodeIcon, presenterReturnBody } from "./runnerText";
import { CONTINUE_BANNER_KINDS, isHibernated, FOREIGN_TEXT_CAPS, capForeignText, escapeForeignControlChars, inlineForeignText, fromConvexAgentType, toConvexAgentType, resolveAgentLaunch, type AgentDefinitionSpec } from "@codecast/shared/contracts";
import { splitReviewNote } from "./reviewNote";
import { definitionLaunchFlags } from "../agentLaunch.js";
import { CHEAP_MODEL } from "@codecast/shared/contracts/modelOptions";
import { NO_CAUSE_HISTORY } from "@codecast/shared/contracts/causeHistory";
import { gateEdgeChoices, gateEdgeKey, matchGateChoice, ownWordsOf, parseGateEdgeLabel } from "@codecast/shared/contracts/gateReply";
import { gateDoc } from "@codecast/shared/contracts/changeCard";
import { PERSONAL_FLOW_SLUG } from "@codecast/shared/contracts/flowPool";
import { worktreeMovedRestart, worktreeMovedRestartWords } from "@codecast/shared/contracts/runRestart";
import { runSenderName } from "@codecast/shared/contracts/runSender";
import { ParkedClock, taskWaiting } from "./parkedClock.js";
import { asleepOnItsWait, DEAD_HAND_WAKE, DEAD_WAIT_WAKE, DeadWait, handFinished, handIsDown, newestSendSince, readsFinished, REVIVE_GRACE_MS, revivedInTime } from "./asleepHand.js";
import { isStopped, keepsStops, notShownGone, stopAndProve, stoppedBySomebody } from "./handStop.js";
import { fileMachineStop } from "./machineOwner.js";
import { HandWatch, UnjudgedHand, handTimeouts, steadyTail } from "./handWatch.js";
import { diskFullFailReason, requeueAfterDiskFull } from "../diskFull.js";
import { countingSemaphore } from "../semaphore.js";
import { resolveNextNode } from "./resolveNextNode";
import { WorkflowGraph, WorkflowNode, WorkflowRunState, NodeOutcome } from "./types";
import { evalCondition } from "./condition";
import { holdForVerdict, leftVerdict, type VerdictAsk } from "./verdictAsk";
import { sessionEndWords } from "@codecast/shared/contracts/sessionEnd";
import { factsFor, holdsItsFacts, pinDirectCommands, runGraph, StartFactsError } from "./startFacts";
import { keepEnds } from "./keepEnds";
import { checkoutGone, executeCommand, expandScriptVars, recordNodeOutput, reportedOutcome, type StationWatch } from "./commandStation";
import { NO_SLOT, withStationSlot } from "./stationSlot";
import { branchWords, changesAsked, freshVerdict } from "./queuedStop";
import { planReadiness } from "../planReadiness.js";
import { readGateCard } from "../cardFile.js";
import { agentResultPreview, resultPreview } from "./chainWorkflow.js";
import { graphEdgesPayload, graphNodesPayload } from "./graphPayload.js";
import { spawnSync } from "../proc.js";
import { argvOnLaunchAccount } from "../ccAccounts.js";
import { deviceId } from "../remote/device.js";
import { LineProfileError, lineProfileVars, loadLineProfile } from "../lineProfile.js";
import { deadEndReason, handedBack, invalidGraphFailure, profileFailure, resumeRefused, roundsOut, taskStopCard } from "./runFailure.js";
import { automaticResumeRefusal, claimRun, clearVisits, fanoutOf, readCheckpoint, refuseResumedStation, resumePoint, runnerStamp, withOptionWords, writeCheckpoint, type ResumePoint, type ResumeRow } from "./runResume.js";
import { buildNodePrompt, expandAgentPrompt, expandPromptVars, presentsDecision, resolveModel, stationBrief, stationSubagents } from "./nodePrompt";
import { writeSubagentFiles } from "./subagents";
import * as fs from "fs";
import * as path from "path";
import { promptUser, waitForEnter } from "./localGate";
import { noteSinceAnswer, reaskSince, withoutReask } from "./reaskSince";
import { c } from "../colors.js";
import { cliFetch } from "../cliHttp.js";
import { couldNotStart, spawnPastShed, takeUnstarted, unstartedGraph, unstartedReason } from "./stationStart.js";
import { serverErrorLine } from "../serverError.js";
import { claudeProjectDirName } from "../projectPathResolver.js";
import { RUN_CONVERSATION_ENV } from "../sessionIdentity.js";
import { behindWords, frozenChangeContext, heldWords, readFrozenChange } from "./flowChangeFile.js";
import { carriedFailureNote } from "./unpushedCommits.js";
import { webBaseUrl } from "../config/readLocalConfig.js";
import { checkoutChangeOf, completeBanner, failureExcerpt, findingRoots, gateAnswerMessage, lastSaid, runEndMessage, runWorktreePath, sentBackWords, subjectOf, writerBrief, writersNamed, type Subject, type Writer } from "./subjectStation.js";
import { briefLeft, keepBrief, recordBriefTree } from "./subjectBrief.js";
import { notLiveYet, startSubjectParker, subjectOtherWork, subjectRow, subjectSettled, subjectTakenOver, SubjectTurn, type SubjectParker } from "./subjectPark.js";
import { lineRunsRoot } from "./runDirs.js";
import { freeRunPreview, releaseEndedRunTree, restoreRunTree, stopRunBrowser, usesRunTree } from "./runWorktree.js";

// ─── Node handlers ────────────────────────────────────────

export { expandScriptVars, recordNodeOutput } from "./commandStation";

// A call node (learning-loop.md LL1): one prompt, one answer, no tools and no
// session. The prompt is the node's own words with $vars expanded and nothing
// appended, so what the graph says is exactly what the model reads. It runs
// through the server's one call path (/cli/model/call), on the team's model
// budget, which answers with the text, the parsed JSON when the node asks
// for json, and what the call cost. The answer lands under `<id>.output` and
// `<id>.json`, the cost under `<id>.cost_usd`.
export const CALL_NODE_DEFAULTS = { max_tokens: 1_000, output: "json" as const };

export function callNodeBody(node: WorkflowNode, graph: WorkflowGraph, context: Record<string, string>, cwd: string) {
  return {
    model: resolveModel(node, graph) || CHEAP_MODEL,
    max_tokens: node.max_tokens ?? CALL_NODE_DEFAULTS.max_tokens,
    ...(node.system ? { system: expandAgentPrompt(node.system, graph, context) } : {}),
    prompt: expandAgentPrompt(node.prompt ?? "", graph, context),
    output: node.output ?? CALL_NODE_DEFAULTS.output,
    label: node.label,
    project_path: cwd,
  };
}

/** The command stations a resumed run makes again before it goes on: those marked `refresh` that it already made, in the order it made them. */
export function refreshedOnResume(graph: WorkflowGraph, completed: string[]): WorkflowNode[] {
  return [...new Set(completed)].map((id) => graph.nodes.get(id)).filter((n): n is WorkflowNode => !!n?.refresh && n.type === "command" && !!n.script);
}

async function executeCallNode(node: WorkflowNode, graph: WorkflowGraph, context: Record<string, string>, cwd: string, options: RunOptions): Promise<NodeOutcome> {
  const body = callNodeBody(node, graph, context, cwd);
  console.log(`${c.dim}  call: ${body.model}, up to ${body.max_tokens} tokens, ${body.output}${c.reset}`);
  if (!options.convexSiteUrl || !options.apiToken) {
    context["last_error"] = "A call node runs on codecast's model budget: sign in (cast auth) to run it.";
    console.log(`  ${c.red}✗ ${context["last_error"]}${c.reset}`);
    return "failure";
  }
  let result: any;
  try {
    const resp = await fetch(`${options.convexSiteUrl}/cli/model/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: options.apiToken, ...body, ...(options.runId ? { run_id: options.runId } : {}) }),
    });
    result = await resp.json();
    if (!resp.ok && !result?.reason) result = { ok: false, error: result?.error ?? `the server answered ${resp.status}`, cost_usd: 0 };
  } catch (err: any) {
    result = { ok: false, error: err?.message ?? String(err), cost_usd: 0 };
  }
  context[`${node.id}.cost_usd`] = String(result?.cost_usd ?? 0);
  if (!result?.ok) {
    context["last_error"] = String(result?.error ?? "the call failed");
    recordNodeOutput(context, node.id, context["last_error"]);
    console.log(`  ${c.red}✗ ${context["last_error"]}${c.reset}`);
    return "failure";
  }
  const text = String(result.text ?? "");
  recordNodeOutput(context, node.id, text, result.json !== undefined ? JSON.stringify(result.json) : text);
  console.log(c.dim + (text.length > 500 ? text.slice(0, 500) + "..." : text) + c.reset);
  console.log(`  ${c.green}✓ answered${c.reset}${c.dim} ($${Number(result.cost_usd ?? 0).toFixed(4)})${c.reset}`);
  return "success";
}

function findNewestSessionId(cwd: string, afterMs: number): string | null {
  const claudeProjectsDir = path.join(process.env.HOME || "", ".claude", "projects");
  const projectDirName = claudeProjectDirName(cwd);
  const projectDir = path.join(claudeProjectsDir, projectDirName);
  if (!fs.existsSync(projectDir)) return null;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;
  let newest: { id: string; mtime: number } | null = null;
  for (const f of fs.readdirSync(projectDir)) {
    if (!UUID_RE.test(f)) continue;
    const stat = fs.statSync(path.join(projectDir, f));
    if (stat.mtimeMs >= afterMs && (!newest || stat.mtimeMs > newest.mtime)) {
      newest = { id: f.replace(".jsonl", ""), mtime: stat.mtimeMs };
    }
  }
  return newest?.id ?? null;
}

async function executeAgent(
  node: WorkflowNode,
  graph: WorkflowGraph,
  context: Record<string, string>,
  cwd: string,
  options: RunOptions
): Promise<NodeOutcome> {
  const prompt = buildNodePrompt(node, graph, context);
  const definition = await loadNodeDefinition(node, options);
  const launch = resolveAgentLaunch(definition, { agent: "claude", model: resolveModel(node, graph), effort: node.reasoning_effort }, "claude");
  const model = launch.model;

  console.log(`${c.dim}  model: ${model || "default"}${definition ? `, definition: ${definition.name}` : ""}${c.reset}`);
  if (launch.effort) {
    console.log(`${c.dim}  reasoning: ${launch.effort}${c.reset}`);
  }

  // Write prompt to a temp file so we can pass it cleanly
  const promptFile = path.join(cwd, `.cast-workflow-prompt-${node.id}.md`);
  fs.writeFileSync(promptFile, prompt);

  try {
    // Build claude command
    const args = ["claude", "--print", `@${promptFile}`, "--output-format", "text"];

    if (model) {
      args.push("--model", model);
    }
    if (launch.effort) args.push("--effort", launch.effort);
    if (definition) {
      const flags = definitionLaunchFlags(launch, "claude");
      args.push(...flags.args);
      if (flags.systemPrompt) args.push("--system-prompt", flags.systemPrompt);
      else if (flags.appendSystemPrompt) args.push("--append-system-prompt", flags.appendSystemPrompt);
    }

    if (options.autoApprove) {
      args.push("--dangerously-skip-permissions");
    }

    const beforeMs = Date.now();
    // On the fleet store like every codecast launch, never the bare keychain
    // login (ct-56748).
    const argv = argvOnLaunchAccount(args, (msg) => console.log(`${c.dim}${msg}${c.reset}`));
    const result = spawnSync(argv[0], argv.slice(1), {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      encoding: "utf-8",
      timeout: options.agentTimeout || 600_000,
    });

    const sessionId = findNewestSessionId(cwd, beforeMs);

    const output = (result.stdout || "").trim();
    const stderr = (result.stderr || "").trim();

    if (output) {
      // Show last ~500 chars of output
      const preview = output.length > 500 ? "..." + output.slice(-500) : output;
      console.log(c.dim + preview + c.reset);
    }
    if (stderr && !stderr.includes("API")) {
      console.log(`${c.dim}${stderr.slice(0, 200)}${c.reset}`);
    }

    recordNodeOutput(context, node.id, output);
    if (sessionId) context[`${node.id}.session_id`] = sessionId;

    if (result.status === 0) {
      console.log(`  ${c.green}✓ done${c.reset}${sessionId ? c.dim + " [" + sessionId.slice(0, 8) + "]" + c.reset : ""}`);
      return "success";
    } else {
      console.log(`  ${c.red}✗ agent failed (exit ${result.status})${c.reset}`);
      context["last_error"] = keepEnds(stderr || output, 2000);
      return "failure";
    }
  } finally {
    try { fs.unlinkSync(promptFile); } catch {}
  }
}

async function executeCliAgent(
  node: WorkflowNode,
  graph: WorkflowGraph,
  context: Record<string, string>,
  cwd: string,
  options: RunOptions
): Promise<NodeOutcome> {
  const { detectRuntime } = await import("../agents/runtime.js");
  const prompt = buildNodePrompt(node, graph, context);
  const model = resolveModel(node, graph) || "opus";
  const backend = node.backend || "claude";

  console.log(`${c.dim}  backend: ${backend}, model: ${model}${c.reset}`);

  const runtime = detectRuntime();
  const sessionName = `wf-${node.id}-${Date.now().toString(36).slice(-4)}`;

  const handle = runtime.spawn({
    sessionName,
    prompt,
    model,
    workingDir: cwd,
    taskShortId: context["task_id"] || undefined,
  });

  console.log(`  ${c.green}spawned${c.reset} ${c.dim}${sessionName}${c.reset}`);

  if (options.runId) {
    await reportProgress(options, {
      current_node_id: fanoutOf(graph, node.id) ?? node.id,
      node_id: node.id,
      node_status: "running",
      session_id: sessionName,
    });
  }

  const startMs = Date.now();
  const pollInterval = 10_000;
  // Its wait leaves out sleep and ends on quiet, as a session hand's does (handWatch.ts); its output is its work.
  const watch = new HandWatch(new ParkedClock(startMs), handTimeouts(node, options));
  let lastTail = "";
  let over: string | null = null;

  while (!(over = watch.over())) {
    await new Promise(r => setTimeout(r, pollInterval));

    if (!runtime.isAlive(handle)) {
      const output = runtime.getOutput(handle, 500);
      recordNodeOutput(context, node.id, output.text);
      context[`${node.id}.session_id`] = sessionName;

      if (output.markers.status === "blocked") {
        console.log(`  ${c.red}blocked${c.reset}: ${output.markers.detail}`);
        return "failure";
      }
      if (output.markers.status === "needs_context") {
        console.log(`  ${c.yellow}needs_context${c.reset}: ${output.markers.detail}`);
        return "failure";
      }
      if (output.markers.status === "done_with_concerns") {
        console.log(`  ${c.yellow}done*${c.reset}: ${output.markers.detail}`);
        context[`${node.id}.concerns`] = output.markers.detail;
        return "success";
      }

      const text = output.text.toLowerCase();
      if (text.includes("cast task done") || text.includes("task done") || text.includes("status: done")) {
        console.log(`  ${c.green}done${c.reset}`);
        return "success";
      }

      // No explicit completion markers — check for error signals
      if (text.includes("error") || text.includes("failed") || text.includes("exit code 1")) {
        console.log(`  ${c.yellow}agent exited (possible failure)${c.reset}`);
        context["last_error"] = output.text.slice(-2000);
        return "failure";
      }
      console.log(`  ${c.dim}agent exited${c.reset}`);
      return "success";
    }

    const tail = steadyTail(runtime.getOutput(handle, 20).text);
    if (tail !== lastTail) watch.active();
    lastTail = tail;
    const elapsed = Math.round((Date.now() - startMs) / 60_000);
    if (elapsed > 0 && elapsed % 5 === 0) {
      console.log(`${c.dim}  ... ${elapsed}m elapsed${c.reset}`);
    }
  }

  console.log(`  ${c.red}timeout${c.reset}: the agent ${over}`);
  runtime.kill(handle);
  return "failure";
}

// A node's `definition=<name>` resolved once per run through the CLI token.
const definitionCache = new Map<string, AgentDefinitionSpec | null>();
async function loadNodeDefinition(node: WorkflowNode, options: RunOptions): Promise<AgentDefinitionSpec | undefined> {
  if (!node.definition) return undefined;
  if (!definitionCache.has(node.definition)) {
    const def = await cliCall(options, "/cli/agents/resolve", { name: node.definition });
    definitionCache.set(node.definition, def ?? null);
    if (!def) console.log(`  ${c.yellow}definition "${node.definition}" not found; running without it${c.reset}`);
  }
  return definitionCache.get(node.definition) ?? undefined;
}

/**
 * Waits for a place at a station that takes only so many of the team's runs at
 * once (workflow_runs.admitToStation). Eval proofs that queued for one of the
 * eval host's slots inside Eval's own clock were killed mid-draw (ct-68695, 91
 * of 95 cases, 2026-10-29); waiting here, before the station starts, spends
 * none of it. A server that cannot answer three asks running (one older than
 * the route) lets the run in: a cap never stops a line it cannot count for.
 */
export async function waitForStationPlace(node: WorkflowNode, cap: number, options: RunOptions): Promise<void> {
  let unanswered = 0;
  let said = false;
  for (;;) {
    const r = await cliCall(options, "/cli/workflow-runs/admit", { run_id: options.runId, node_id: node.id, cap });
    if (r?.admitted !== false) {
      if (r || ++unanswered >= 3) {
        if (said) console.log(`  ${c.green}a place at ${node.label} is free${c.reset}`);
        return;
      }
    } else if (!said) {
      console.log(`  ${c.dim}waiting for a place at ${node.label}: ${r.inside} of ${cap} taken${c.reset}`);
      said = true;
    }
    await new Promise((res) => setTimeout(res, options.stationPollMs ?? 30_000));
  }
}

// One POST to a /cli route with the run's token; null on any failure so the runner degrades instead of throwing
// mid-graph, and `failed` hears why in the server's own sentence. Through cliFetch, so a write that lost a race on every
// server retry (nothing applied) is sent again with backoff, whatever the route: at fifty runs a station's spawn lost
// to other stations' writes and failed its node on the first 500 (2026-10-23).
async function cliCall(options: RunOptions, route: string, body: Record<string, any>, failed?: (why: string) => void): Promise<any | null> {
  if (!options.convexSiteUrl || !options.apiToken) return null;
  try {
    const resp = await cliFetch(`${options.convexSiteUrl}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: options.apiToken, ...body }),
    });
    const data = await resp.json().catch(() => null) as any;
    if (resp.ok && !data?.error) return data;
    failed?.(serverErrorLine(String(data?.error ?? data?.code ?? `HTTP ${resp.status}`)));
  } catch (err) {
    failed?.(err instanceof Error ? err.message : String(err));
  }
  return null;
}

// How long a settled hand with an empty session may still be waiting on its
// first transcript sync before the station reads it as never having run.
const EMPTY_HAND_GRACE_MS = 120_000;

// Answer delivery and the daemon bringing a session back can take 90 seconds. Give that wake the
// same grace as a first sync. A new terminal pin settles immediately, even within the grace.
function waitsForDecision(card: { blocking?: boolean; silent?: boolean; trial?: boolean; status: string; resolved_at?: number }): boolean {
  if (!card.blocking || card.silent || card.trial) return false;
  return card.status === "checking" || card.status === "pending"
    || (card.status === "answered" && Date.now() - (card.resolved_at ?? 0) < EMPTY_HAND_GRACE_MS);
}

// A session node (backend=session) is a hand: a real codecast session started
// through /cli/spawn exactly as `cast spawn --unattended` starts one, so it is
// reachable with cast send/read and opened with the unattended opening
// (the-line.md L11). It nests under the run's own session (L10). The runner then waits for it to settle: done or
// needs_input, killed, or its process gone. A hand that outlives the node
// timeout fails the node; runWorkflow's failure path returns the task to open
// with a comment. However the station ends, the server stops its hand when the
// runner reports the node over (workflow_runs.stopStationHands). A run the
// server never registered has nobody to report to, so its runner stops the
// hand itself.
async function executeSessionNode(
  node: WorkflowNode,
  graph: WorkflowGraph,
  context: Record<string, string>,
  cwd: string,
  options: RunOptions,
  onSpawned?: () => void,
): Promise<NodeOutcome> {
  const outcome = await waitOnStation(node, graph, context, cwd, options, onSpawned);
  const hand = context[`${node.id}.conversation_id`];
  if (!options.runId && hand) await cliCall(options, "/cli/sessions/kill", { session: hand });
  return outcome;
}

// A station the run's subject does (`backend=subject`, flows.md FL4): its brief,
// which names what a stage found, goes to the session the change came from as a
// message in its own thread; the run waits for that session to work on it and
// settle, then freezes its change again, so the stages after read it as it is
// now. A run whose change came from no session gives the brief to a hand of its own in
// the run's worktree, then freezes again the same way; with no worktree it stops here.
async function executeSubjectNode(node: WorkflowNode, graph: WorkflowGraph, context: Record<string, string>, cwd: string, options: RunOptions, checkpoint?: () => void): Promise<NodeOutcome> {
  const subject = subjectOf(context);
  const found = context["stop_reason"] ? ` ${context["stop_stage"] || "The stage"} said: ${context["stop_reason"]}` : "";
  // A checkout's change: the finding goes to the writers of the files it names; one that names none goes on to the subject.
  const checkout = checkoutChangeOf(context["run_dir"]);
  const named = checkout ? writersNamed(checkout, `${context["stop_reason"] ?? ""}\n${expandAgentPrompt(node.prompt ?? "", graph, context)}`, await findingRoots(cwd, context["worktree"])) : null;
  if (named?.writers.length) return briefWriters(node, graph, context, cwd, options, named.writers, named.unclaimed);
  const tree = !subject && !checkout ? await runWorktreePath(cwd, context["worktree"]) : null;
  if (!subject && !tree) {
    context["last_error"] = `This run's change came from no session${checkout ? "" : " and its worktree is gone"}, so nobody can work on what the run found.${found}`;
    context["station_dead"] = node.id;
    return "failure";
  }
  if (!subject) {
    await recordBriefTree(cwd, context);
    const sentAt = Date.now();
    const outcome = await executeSessionNode(node, graph, context, tree!, options);
    return outcome === "success" ? refreezeAfterFix(node, graph, context, cwd, options, sentAt, "the change") : outcome;
  }
  const row = await subjectRow((route, body) => cliCall(options, route, body), subject);
  if (!row) {
    context["last_error"] = `The session the change came from (${subject.shortId}) cannot be read, so nobody can work on what the run found.${found}`;
    context["station_dead"] = node.id;
    return "failure";
  }
  // A subject someone stopped (or the run retired after an earlier land) still holds the change: the brief restarts it.
  if (row.is_killed) console.log(`  ${c.yellow}${subject.shortId} was stopped; the brief restarts it to work on this${c.reset}`);
  // Failures that fall only in the checkout's unpushed commits the change carries are said to be someone else's.
  const expanded = expandAgentPrompt(node.prompt ?? "", graph, context).trim();
  const carried = carriedFailureNote(readFrozenChange(context["run_dir"]) ?? { paths: [] }, `${context["stop_reason"] ?? ""}\n${expanded}`, await findingRoots(cwd, context["worktree"]));
  const brief = withHeld(carried ? `${expanded}\n\n${carried}` : expanded, context);
  // A runner resumed mid-wait waits on the brief its checkpoint kept, never sending it twice (subjectBrief.ts).
  const left = options.resumed?.node_id === node.id ? briefLeft(context, node.id) : null;
  if (left) console.log(`${c.dim}  the brief went to ${subject.shortId} before this runner stopped: waiting on its answer, not sending it again${c.reset}`);
  // Quiet: a subject a person put out of sight stays there; it surfaces itself if it pins blocked.
  else if (!options.runSession) console.log(`${c.dim}  this run has no session of its own, so the brief to ${subject.shortId} cannot go quietly: it brings it back to the inbox${c.reset}`);
  if (!left) await recordBriefTree(cwd, context);
  // Taken before the send: only a pin the session sets after this can be its answer (waitOnStation).
  const sentAt = left?.sentAt ?? Date.now();
  const sent = left ?? await sendToSubject(options, context, subject, brief, subjectSendKey(options, context, node.id), true);
  if (!sent) {
    context["last_error"] = `Could not send ${node.label} to session ${subject.shortId}.${found}`;
    context["station_dead"] = node.id;
    return "failure";
  }
  const kept = keepBrief(context, node.id, left ?? { visit: context[`${node.id}.visits`] ?? "", sentAt, count: row.message_count ?? 0, at: sentAt, delivery: true }, checkpoint);
  const waiting = (on: Record<string, any> | null) => options.runId ? reportProgress(options, { current_node_id: node.id, node_id: node.id, node_status: "running", waiting_on_session: on }) : Promise.resolve();
  const on = { node_id: node.id, conversation_id: subject.conversationId, since: Date.now(), note: (context["stop_reason"] || brief).slice(0, 600) };
  await waiting(on);
  // It answers only with a turn after the brief reached it (a detached run's caller can still be mid-turn when a fast check fails); where the delivery cannot be read, the send is when it arrived.
  const answer = async (count: number, at: number, delivery: boolean) => waitOnStation(node, graph, context, cwd, options, undefined, {
    ...subject, sentAtCount: count, sentAt: at, awaitDelivery: delivery, unreadDeliveryAt: at - CLOCK_SKEW_MS, turn: await new SubjectTurn({ cwd, branch: readFrozenChange(context["run_dir"])?.branch ?? context["branch"] ?? null, shortId: subject.shortId, conversationId: subject.conversationId, call: (route, body) => cliCall(options, route, body), say: (note) => waiting({ ...on, note }), taskWaitReadMs: options.taskWaitReadMs }).begin(),
    onPerson: (pin) => waiting(pin === null ? on : { ...on, since: Date.now(), note: pin.slice(0, 600), blocked: true }),
    onTaskWait: (what) => waiting({ ...on, since: Date.now(), note: `Waiting on ${what}; goes on once that clears or ${subject.shortId} next ends a turn` }),
  }).then((o) => (o === "success" ? refreezeAfterFix(node, graph, context, cwd, options, sentAt, `session ${subject.shortId}'s change`) : o));
  // Each wait is kept as it starts, so a resume waits on the same turn.
  const awaiting = (count: number, at: number, delivery: boolean) => (kept.keep({ count, at, delivery }), answer(count, at, delivery));
  // A turn that changed nothing and disputed nothing is not checked again where the station holds unchanged (subjectHold.ts).
  const outcome = await (await import("./subjectHold.js")).holdUnchanged({ hold: !!node.hold_unchanged, nodeId: node.id, context, subject, sentAt, taskId: options.taskId, call: (route, body) => cliCall(options, route, body), say: (note) => waiting({ ...on, since: Date.now(), note }), told: !!kept.now.told, tell: (body) => cliCall(options, "/cli/messages/send", { to: subject.conversationId, ...(options.runSession ? { from: options.runSession } : {}), body, wake: true }).then((r) => (kept.keep({ told: true }), r)), count: async () => (await subjectRow((route, body) => cliCall(options, route, body), subject))?.message_count ?? 0, first: await awaiting(kept.now.count, kept.now.at, kept.now.delivery), again: (count) => awaiting(count, Date.now(), false) });
  kept.drop();
  return waiting(null).then(() => outcome);
}

async function refreezeAfterFix(node: WorkflowNode, graph: WorkflowGraph, context: Record<string, string>, cwd: string, options: RunOptions, sentAt: number, whose: string): Promise<NodeOutcome> {
  try {
    const { refreezeSessionChange, resumeAfterFix } = await import("./flowChange.js");
    const { change, moved, held } = await refreezeSessionChange(cwd, context["run_dir"], await runWorktreePath(cwd, context["worktree"]), { since: sentAt, resume: resumeAfterFix(graph, node.id, options.taskId) });
    Object.assign(context, frozenChangeContext(context["run_dir"], context["project_path"]));
    const heldNote = noteHeld(context, held);
    // Nothing is left to check or land: the run ends done here (runNodeLoop).
    if (change.landed) context["change_landed"] = change.landed;
    else delete context["change_landed"];
    const said = (change.landed ? `the session's change is already on upstream at ${change.landed.slice(0, 10)}: nothing is left to land`
      : moved ? `froze the session's change again at ${change.tip.slice(0, 10)} (${change.paths.length} file${change.paths.length === 1 ? "" : "s"})`
      : "the session's change is as it was") + (behindWords(change) ? `; ${behindWords(change)}` : "") + (heldNote ? `; ${heldNote}` : "");
    console.log(`  ${c.green}✓${c.reset} ${said}`);
    recordNodeOutput(context, node.id, said);
    // Whether the turn changed the change, for a route that skips a stage the same change would only fail again.
    context[`${node.id}.moved`] = String(moved);
  } catch (err) {
    context["last_error"] = `Could not freeze ${whose} again: ${refreezeWords(err, graph, options)}`;
    context["station_dead"] = node.id;
    return "failure";
  }
  return "success";
}

/** Why a refreeze failed; a worktree something moved names the one restart that fits (shared/contracts/runRestart.ts). */
function refreezeWords(err: unknown, graph: WorkflowGraph, options: RunOptions): string {
  const said = err instanceof Error ? err.message : String(err);
  if (!(err instanceof Error && "frozenTip" in err && "branch" in err) || !options.taskId) return said;
  // The flow by the slug the run was started with (its row's), else as a push names it (filePush.ts). The personal Ship
  // runs as `change` in the workspace it ships (subjectStation.ts runEndMessage).
  const slug = options.flowSlug || graph.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const flow = slug === PERSONAL_FLOW_SLUG ? "change" : slug;
  return `${said}. ${worktreeMovedRestartWords(worktreeMovedRestart(flow, options.taskId, String(err.branch)))}`;
}

// A checkout's change names who wrote each file (flows.md FL4), so a station the subject would do goes to the writers
// of the files the finding names: each gets the station's brief, quietly, with a line naming its own files among the
// failing ones. Files the finding names that no session wrote go to the run's subject (the session that ran the pass)
// in the same way; with no subject, the station says nobody heard about them. Every writer's row is read before any
// brief goes, and a send that fails partway tells the writers already briefed that the run stopped. The run waits on
// them all at once, each wait on a copy of the run's context: the first to die (or, killed, to leave a blocked pin)
// stops the others, and only its words reach the run, an ask before a death. One live and blocked waits for a person
// and stops nobody (waitOnStation). Once all have answered it freezes the
// checkout's change again. The writers are other people's sessions in a shared checkout: nothing here parks or
// retires them.
async function briefWriters(node: WorkflowNode, graph: WorkflowGraph, context: Record<string, string>, cwd: string, options: RunOptions, named: Writer[], unclaimed: string[]): Promise<NodeOutcome> {
  const call = (route: string, body: Record<string, unknown>) => cliCall(options, route, body);
  const found = context["stop_reason"] ? ` ${context["stop_stage"] || "The stage"} said: ${context["stop_reason"]}` : "";
  // As a session's brief says it (executeSubjectNode): failures that fall only in the checkout's unpushed commits.
  const expanded = expandAgentPrompt(node.prompt ?? "", graph, context).trim();
  const carried = carriedFailureNote(readFrozenChange(context["run_dir"]) ?? { paths: [] }, `${context["stop_reason"] ?? ""}\n${expanded}`, await findingRoots(cwd, context["worktree"]));
  const brief = withHeld(carried ? `${expanded}\n\n${carried}` : expanded, context);
  const subject = subjectOf(context);
  // The files nobody's edit names are the subject's to fix or hand on; it may also be a writer.
  let writers: Writer[] = named;
  let unheard = "";
  if (unclaimed.length && subject) {
    const own = named.find((w) => w.conversationId === subject.conversationId);
    writers = own ? named.map((w) => (w === own ? { ...w, unclaimed } : w)) : [...named, { ...subject, files: [], unclaimed }];
  } else if (unclaimed.length) {
    unheard = `No session's edit names ${unclaimed.join(", ")}, which the finding also names, and this run has no session of its own to tell, so nobody was briefed about ${unclaimed.length === 1 ? "it" : "them"}.`;
  }
  const names = writers.map((w) => `${w.shortId} (${[...w.files, ...(w.unclaimed ?? [])].join(", ")})`).join(", ");
  const dead = (why: string): NodeOutcome => { context["last_error"] = `${why}${found}`; context["station_dead"] = node.id; return "failure"; };
  // A writer briefed for a run that will not wait on it hears so, quietly, keyed so a retry is not a second message.
  const callOff = (ws: Writer[], why: string) => Promise.all(ws.map((w) => sendToSubject(options, context, w,
    `The ${graph.label || graph.name} run${options.taskId ? ` on ${options.taskId}` : ""} stopped at ${node.label} (${why}) and no longer waits on the brief it sent you. Nothing more is waiting on this session for it.`,
    subjectSendKey(options, context, `${node.id}:${w.shortId}:off`), true)));
  const rows = [];
  for (const w of writers) {
    const row = await subjectRow(call, w);
    if (!row) return dead(`${w.shortId}, who wrote ${w.files.join(", ") || "none of the named files"}, cannot be read, so nobody can work on what the run found.`);
    rows.push(row);
  }
  await recordBriefTree(cwd, context);
  const waits: Array<Writer & { sentAtCount: number; sentAt: number; awaitDelivery: true }> = [];
  for (const [i, w] of writers.entries()) {
    const sentAt = Date.now();
    if (!(await sendToSubject(options, context, w, writerBrief(brief, w), subjectSendKey(options, context, `${node.id}:${w.shortId}`), true))) {
      await callOff(waits, `the brief to ${w.shortId} could not be sent`);
      return dead(`Could not send ${node.label} to session ${w.shortId}.`);
    }
    waits.push({ ...w, sentAtCount: rows[i].message_count ?? 0, sentAt, awaitDelivery: true });
  }
  console.log(`  ${c.green}briefed${c.reset} ${names}`);
  if (unheard) {
    console.log(`  ${c.yellow}${unheard}${c.reset}`);
    context["last_error"] = unheard;
  }
  const waiting = (on: Record<string, any> | null) => options.runId ? reportProgress(options, { current_node_id: node.id, node_id: node.id, node_status: "running", waiting_on_session: on }) : Promise.resolve();
  const on = { node_id: node.id, conversation_id: writers[0].conversationId, since: Date.now(), note: `${names}: ${context["stop_reason"] || brief}`.slice(0, 600) };
  await waiting(on);
  const abort = { stopped: false };
  const results = await Promise.all(waits.map(async (w) => {
    const own = { ...context };
    const onPerson = (pin: string | null) => waiting(pin === null ? on : { node_id: node.id, conversation_id: w.conversationId, since: Date.now(), note: `${w.shortId}: ${pin}`.slice(0, 600), blocked: true });
    // A cancel read during one writer's wait ends the others' too.
    const outcome = await waitOnStation(node, graph, own, cwd, options, undefined, { ...w, abort, onPerson, turn: new SubjectTurn({ cwd, branch: null, shortId: w.shortId, say: () => {} }) }).catch((err) => { abort.stopped = true; throw err; });
    const stopped = own["wait_aborted"] === "1";
    if (outcome !== "success" && !stopped) abort.stopped = true;
    return { w, own, outcome, stopped };
  }));
  await waiting(null);
  const answered = results.filter((r) => !r.stopped);
  const winner = answered.find((r) => r.outcome !== "success" && r.own["station_blocked"]) ?? answered.find((r) => r.outcome !== "success");
  if (winner) {
    for (const [k, v] of Object.entries(winner.own)) if (context[k] !== v) context[k] = v;
    // A killed writer's ask reaches a person who must know which session to answer, and about which files.
    if (context["station_blocked"]) {
      const asks = `${winner.w.shortId} (writer of ${[...winner.w.files, ...(winner.w.unclaimed ?? [])].join(", ")}) asks: `;
      context["blocked_note"] = `${asks}${context["blocked_note"] ?? ""}`;
      context["last_error"] = `${asks}${context["last_error"] ?? ""}`.slice(0, 2000);
    }
    await callOff(results.filter((r) => r.stopped).map((r) => r.w), `${winner.w.shortId} ${winner.own["station_blocked"] ? "is waiting on a person" : "could not finish"}`);
    return winner.outcome;
  }
  try {
    const { refreezeSessionChange, inboxRosterVia, resumeAfterFix } = await import("./flowChange.js");
    // Files a writer's shell made after its brief (a lockfile, codegen output) are its fix too.
    const since = Math.min(...waits.map((w) => w.sentAt));
    const { change, moved, held } = await refreezeSessionChange(cwd, context["run_dir"], await runWorktreePath(cwd, context["worktree"]), { roster: inboxRosterVia(call), since, resume: resumeAfterFix(graph, node.id, options.taskId) });
    Object.assign(context, frozenChangeContext(context["run_dir"], context["project_path"]));
    const heldNote = noteHeld(context, held);
    // Nothing is left to check or land: the run ends done here (runNodeLoop).
    if (change.landed) context["change_landed"] = change.landed;
    else delete context["change_landed"];
    const said = `briefed ${names}; ${change.landed ? `the checkout's change is already on upstream at ${change.landed.slice(0, 10)}: nothing is left to land`
      : moved ? `froze the checkout's change again at ${change.tip.slice(0, 10)} (${change.paths.length} file${change.paths.length === 1 ? "" : "s"})`
      : "the checkout's change is as it was"}${heldNote ? `; ${heldNote}` : ""}${unheard ? `. ${unheard}` : ""}`;
    console.log(`  ${c.green}✓${c.reset} ${said}`);
    recordNodeOutput(context, node.id, said);
    context[`${node.id}.moved`] = String(moved);
    context[`${node.id}.briefed`] = writers.map((w) => w.shortId).join(" ");
  } catch (err) {
    // The stage's words stay out of a refreeze's own failure: it is about the worktree, and a restart it names ends it.
    context["last_error"] = `Could not freeze the checkout's change again: ${refreezeWords(err, graph, options)}`;
    context["station_dead"] = node.id;
    return "failure";
  }
  return "success";
}

/** Keep what a refreeze held out of the change in the run's context (`carry_held`), for the next brief; returns its words. */
function noteHeld(context: Record<string, string>, held: Array<{ path: string; why: string }>): string {
  const words = heldWords(context["run_dir"], held);
  if (words) context["carry_held"] = words;
  else delete context["carry_held"];
  return words;
}

/** A brief, with what the last refreeze held out of the change, so the session knows where those files went and why. */
const withHeld = (brief: string, context: Record<string, string>) => (context["carry_held"] ? `${brief}\n\n${context["carry_held"]}` : brief);

/** What a send of the run to its subject is, as the start of its client_id: the run, and what is sent (a station, an answer, the end). */
function subjectSendKey(options: RunOptions, context: Record<string, string>, what: string): string {
  return `run:${options.runId || path.basename(context["run_dir"] || "local")}:${what}`;
}

/**
 * Send to the run's subject. Quiet (sendSessionMessage `quiet`): a subject a person put out of sight stays there. A
 * backend older than this CLI refuses the arg it does not know, so a refused send goes again plain. Each send gets a
 * client_id of its own (the key and a nonce), shared only by that plain retry: if the first did land (the answer was
 * lost, not the send) the server keeps that one. Nothing a run can count names a send once: visits restart after a
 * person's answer and on a new attempt, and a resume repeats the visit it stopped in, so a second Revise brief keyed
 * on them was dropped as a duplicate and its station waited out its timeout.
 */
async function sendToSubject(options: RunOptions, context: Record<string, string>, subject: Subject, body: string, key: string, quiet: boolean): Promise<any> {
  const clientId = `${key}:${crypto.randomUUID().slice(0, 8)}`;
  // From the run's own session; a run with none names itself as the server's word that it went live does (runSender.ts).
  const from = options.runSession ? { from: options.runSession } : context["flow_label"] ? { name: runSenderName(context["flow_label"], options.taskId) } : {};
  const send = (q: boolean) => cliCall(options, "/cli/messages/send", { to: subject.conversationId, ...from, body, wake: true, client_id: clientId, ...(q ? { quiet: true } : {}) });
  return (quiet ? await send(true) : null) ?? await send(false);
}

/**
 * Tell the run's subject something in its own turn; a run with no subject, or a dry run, says nothing. A send resumes
 * a parked session and revives a killed one, so news it need not act on passes `unless`, which names the rows not
 * worth that: a subject that reads so is not told.
 */
async function tellSubject(options: RunOptions, context: Record<string, string>, body: string, opts: { key: string; quiet?: boolean; unless?: (row: any) => boolean }): Promise<void> {
  const subject = subjectOf(context);
  if (!subject || options.dryRun) return;
  if (opts.unless && opts.unless(await subjectRow((route, b) => cliCall(options, route, b), subject))) {
    console.log(`${c.dim}  ${subject.shortId} is parked or stopped: not woken to hear this${c.reset}`);
    return;
  }
  await sendToSubject(options, context, subject, body, subjectSendKey(options, context, opts.key), !!opts.quiet);
}

/**
 * Retire the run's subject once its change is on the default branch (flows.md FL4): the session has settled and
 * nothing it wrote differs from what landed, so nothing is left for it to do. It is killed (its transcript stays, a
 * send revives it) and the run says so; returns those words, or null when the subject stays.
 */
async function retireSubject(options: RunOptions, context: Record<string, string>, cwd: string): Promise<string | null> {
  const subject = subjectOf(context);
  const branch = context["branch"];
  const base = context["default_branch"] || "main";
  if (!subject || options.dryRun || !branch) return null;
  // A checkout's subject is the session that ran it, whose own work is no part of the change: it stays.
  if (checkoutChangeOf(context["run_dir"])) return null;
  const keep = (why: string) => { console.log(`${c.dim}  ${subject.shortId} stays: ${why}${c.reset}`); return null; };
  // A person who wrote to it while the run went on took it over (subjectPark.ts): it is theirs to end.
  if (context["subject_kept"] === "1") return keep("a person wrote to it while the run went on");
  const landed = await (await import("./awaitDeploy.js")).landedChange(cwd, context);
  if (!landed) return keep(`its change is not on ${base}`);
  // Merged is not live: a flow that ends at its merge leaves the deploy to come, and the session's end message is
  // where that reach shows. A flow that ends at Deploy already waited for live.
  const notLive = await notLiveYet(cwd, landed, (route, body) => cliCall(options, route, body));
  if (notLive) return keep(notLive);
  const row = await subjectRow((route, body) => cliCall(options, route, body), subject);
  if (subjectTakenOver(row, context)) return keep("a person wrote to it while the run went on");
  if (!subjectSettled(row)) return keep(row ? "it has not settled" : "it cannot be read");
  const other = await subjectOtherWork(cwd, subject, landed.sha, `origin/${base}`);
  if (other) return keep(other);
  // The server kills it only if nothing moved since this read and nothing would be cut off (cliRetireSession).
  const retired = await cliCall(options, "/cli/sessions/retire", { session: subject.conversationId, expected_message_count: row.message_count ?? 0, ...(options.runId ? { run_id: options.runId } : {}) });
  if (!retired?.retired) return keep(retired?.reason ?? "it could not be retired");
  const said = `Retired ${subject.shortId}: its change is live from ${base} at ${landed.sha.slice(0, 10)} and it has no other work.`;
  console.log(`  ${c.green}✓${c.reset} ${said}`);
  return said;
}

async function waitOnStation(
  node: WorkflowNode,
  graph: WorkflowGraph,
  context: Record<string, string>,
  cwd: string,
  options: RunOptions,
  onSpawned?: () => void,
  // The run's subject (subjectStation.ts): the session the change came from, already sent its brief, which this
  // station waits on instead of a hand of its own. It has answered once a turn of its own has ended since the brief.
  // Its brief can queue behind a turn of its own, so it answers only with a turn after the brief reached it
  // (`awaitDelivery`); where that cannot be read, the subject's brief counts as arriving at `unreadDeliveryAt`, and a
  // checkout's writer's as never read (below). A writer's wait ends early once `abort` says another writer's has
  // stopped the station. `onPerson` reports a blocked pin the station waits under (its text), and null once the
  // session is back at work. `turn` reads the subject's turn from its agent and its pushes (subjectTurn.ts).
  subject?: Subject & { sentAtCount: number; sentAt: number; awaitDelivery?: boolean; unreadDeliveryAt?: number; abort?: { stopped: boolean }; onPerson?: (pin: string | null) => Promise<unknown>; onTaskWait?: (what: string) => Promise<unknown>; turn: SubjectTurn },
): Promise<NodeOutcome> {
  if (!options.convexSiteUrl || !options.apiToken) return couldNotStart(node, context, "session nodes need an authenticated CLI (cast auth)");
  const agent = toConvexAgentType(fromConvexAgentType(String(node.agent || "claude").toLowerCase()));
  const model = resolveModel(node, graph);
  let worktreeName: string | undefined;
  if (node.isolated) {
    // Deterministic: a second visit re-attaches to the same worktree and
    // branch, so the last round's work is what gets fixed, not redone.
    worktreeName = runSlug(graph, context, node.id);
    // A run started on a named branch (`--branch`, a frozen change) made this same tree on that branch: keep it. A
    // branch another tree holds is not this station's, so it gets its own.
    if (context["worktree"] !== worktreeName || !context["branch"]) context["branch"] = `codecast/${worktreeName}`;
    context["worktree"] = worktreeName;
    // A line run starts with its branch alone (lineTrialBranch.ts freshRunBranch), so its tree is made here, on
    // that branch. The daemon's own create would take a warm slot cut from the checkout's HEAD instead.
    if (!options.dryRun) await restoreRunTree(cwd, context);
  }
  // A resumed run waits on the hand its runner left working (runResume.ts)
  // rather than starting the station over; a hand stopped when the run ended
  // does not count, and the station starts anew. A hand that died with the
  // runner (a reboot takes both) is waited for: the watchdog revives it in the
  // same conversation (midWorkRevive.ts), usually after the sweep has already
  // restarted this runner, and a second hand spawned meanwhile would work the
  // same worktree beside it. One not back within the grace is not coming
  // (recovery off, its revive budget spent): it is stopped, so a late revive
  // finds it retired, and the station starts anew.
  // Nothing starts beside one that is not shown to be gone, nor in place of one somebody stopped during this attempt:
  // the wait below reads who, and ends the station with it (handStop.ts).
  let left = !subject ? options.resumed?.hands[node.id] ?? null : null;
  if (options.resumed) delete options.resumed.hands[node.id];
  delete context[`${node.id}.stopped_by`];
  delete context["hand_unproven"];
  const endIfCancelled = async () => {
    if (await stationWatch(options).ended?.()) throw new RunEndedOnServer(options.endedOnServer!);
  };
  const endedBy = (who: string, name: string): NodeOutcome => {
    console.log(`  ${c.red}✗ ${name} was stopped by ${who}${c.reset}`);
    context[`${node.id}.stopped_by`] = who;
    context["station_stopped"] = context["station_dead"] = node.id;
    context["last_error"] = `hand ${name} at ${node.id} was stopped by ${who} before it left an outcome`;
    return "failure";
  };
  // Stops a hand and waits for its machine's word that it is gone (null). Without it the run ends here (`killed_hand`),
  // so that no edge or retry starts another beside it. One somebody stops meanwhile ends as theirs; `known` is who had
  // already stopped it when the run was resumed over that.
  const notGone = async (id: string, name: string, why: string, known: string | null = null): Promise<NodeOutcome | null> => {
    const { proof, by } = await stopAndProve(() => readHandRow(id, options), (kept) => killHand(id, options, kept), { graceMs: options.reviveGraceMs ?? REVIVE_GRACE_MS, pollIntervalMs: options.pollIntervalMs, onWait: endIfCancelled });
    if (by && !known) return endedBy(by, name);
    if (proof === "gone") return null;
    console.log(`  ${c.red}✗ ${name} is not confirmed stopped${c.reset}`);
    context["last_error"] = `${why}: ${notShownGone(name, proof)}`;
    context["killed_hand"] = context["hand_unproven"] = name;
    context["station_dead"] = node.id;
    return "failure";
  };
  const since = options.resumed?.since ?? 0;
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
  const readLeft = () => readHandRow(left!, options);
  let leftRow = left ? await knownHandRow(left, options) : undefined;
  if (leftRow === null) {
    context["last_error"] = `${node.id} was not started again: its last session, ${left!.slice(0, 7)}, could not be read, so it is not confirmed stopped`;
    context["killed_hand"] = context["hand_unproven"] = left!.slice(0, 7);
    context["station_dead"] = node.id;
    return "failure";
  }
  // The run's row names it by its short id.
  if (leftRow) left = leftRow.id as string;
  const stoppedMeanwhile = () => !!leftRow?.stopped && !!stoppedBySomebody(leftRow) && leftRow.stopped.at >= since;
  let reattach = !!leftRow && (!isStopped(leftRow) || stoppedMeanwhile());
  if (reattach && handIsDown(leftRow) && !handFinished(leftRow) && !(await answeredOnTask(left!)) && !(await revivedInTime(readLeft, options))) {
    leftRow = (await knownHandRow(left!, options)) ?? leftRow;
    reattach = stoppedMeanwhile() || (!isStopped(leftRow) && (!handIsDown(leftRow) || !!(await answeredOnTask(left!))));
  }
  if (left && leftRow && !reattach) {
    const name = context[`${node.id}.session_id`] || left.slice(0, 7);
    if (!isStopped(leftRow)) console.log(`${c.yellow}  ${name} died with the last runner and was not revived; starting ${node.id} again${c.reset}`);
    const held = await notGone(left, name, `${node.id} was not started again`, leftRow.stopped ? stoppedBySomebody(leftRow) : null);
    if (held) return held;
  }

  // A station that presents a decision is the one session a person talks it
  // over with (presenter.md), and its gate adopts the decision that session
  // posted. Sent back to it (a card the run refused), a fresh hand would find
  // its predecessor's decision, which it can neither correct nor withdraw and
  // the gate never adopts: Present on ct-61115 re-pinned the same report, the
  // card refused it again, and the run failed on max_visits with sd-1072 in the
  // queue linked to nothing. So the run goes back to the hand that presented,
  // with its brief as it stands now (a send restarts a stopped hand), and that
  // hand has answered once it pins again.
  const presenter = !reattach && presentsDecision(node, graph) ? context[`${node.id}.conversation_id`] : undefined;
  let answeredAfter: number | null | undefined;
  if (presenter) {
    // One somebody stopped is not woken. Stopped during this attempt, it is not replaced either; the run's own stop at
    // the end of its station is no such thing.
    const name = context[`${node.id}.session_id`] || presenter.slice(0, 7);
    const before = await knownHandRow(presenter, options);
    const stopper = before?.stopped ? stoppedBySomebody(before) : null;
    if (stopper && before.stopped.at >= since) return endedBy(stopper, name);
    if (!stopper) {
      const pin = await cliCall(options, "/cli/sessions/state/get", { session: presenter });
      const pinnedAt = typeof pin?.at === "number" ? pin.at : null;
      const sent = await cliCall(options, "/cli/messages/send", {
        to: presenter,
        ...(options.runSession ? { from: options.runSession } : {}),
        body: presenterReturnBody(context, buildNodePrompt(node, graph, context)),
        wake: true,
      });
      if (sent && await presenterBack(presenter, pinnedAt, options)) answeredAfter = pinnedAt;
    }
    // The send restarts a stopped presenter only if it can come back. One that cannot (killed, or an agent that crashes
    // on every resume: ct-65353's presenter did, and its run waited out the 90-minute limit twice) is retired, and a
    // fresh hand presents.
    if (answeredAfter === undefined) {
      const held = await notGone(presenter, name, `${node.id} was not presented again`, stopper);
      if (held) return held;
      await retirePresenter(presenter, name, options);
    }
  }

  let hand: { conversationId: string; shortId: string };
  if (subject) {
    hand = { conversationId: subject.conversationId, shortId: subject.shortId };
    console.log(`  ${c.green}sent to${c.reset} ${c.cyan}${hand.shortId}${c.reset}, the session the change came from`);
  } else if (reattach) {
    hand = { conversationId: left!, shortId: context[`${node.id}.session_id`] || left!.slice(0, 7) };
    context[`${node.id}.session_id`] ||= hand.shortId;
    context[`${node.id}.conversation_id`] ||= hand.conversationId;
    console.log(`  ${c.green}waiting again on${c.reset} ${c.cyan}${hand.shortId}${c.reset}`);
  } else if (answeredAfter !== undefined) {
    hand = { conversationId: presenter!, shortId: context[`${node.id}.session_id`] || presenter!.slice(0, 7) };
    onSpawned?.();
    console.log(`  ${c.green}back to${c.reset} ${c.cyan}${hand.shortId}${c.reset}`);
  } else {
    const spawned = await spawnHand(node, graph, context, cwd, options, agent, model, worktreeName);
    if (!spawned) return "failure";
    hand = spawned;
    context[`${node.id}.session_id`] = hand.shortId;
    context[`${node.id}.conversation_id`] = hand.conversationId;
    // When this hand started, kept with it so a runner that takes over the wait reads its work since then (verdictAsk.ts).
    context[`${node.id}.hand_at`] = String(Date.now());
    onSpawned?.();
    console.log(`  ${c.green}spawned${c.reset} ${c.cyan}${hand.shortId}${c.reset}`);
  }
  const { conversationId, shortId } = hand;

  // The subject is no hand of the run's: it is reported as what the run waits on (executeSubjectNode), never as the station's session.
  // A fanout's branch leaves the run at its fanout: a run resumed at the branch would skip its siblings (runResume.ts).
  if (options.runId && !subject) {
    await reportProgress(options, { current_node_id: fanoutOf(graph, node.id) ?? node.id, node_id: node.id, node_status: "running", session_id: shortId });
  }

  const startMs = Date.now();
  // The runner it took over from was waiting on a live hand, so a reattached
  // hand that reads not live has gone dark (below), not answered.
  let wasLive = reattach;
  let lastState = "";
  let askedOnce = false;
  let heldDormant = false;
  let emptySince = 0;
  // A station whose every edge routes on the handoff is answered by the task, not by
  // how the hand's session reads. A hand that handed off is done even while a
  // dormant pin from an earlier wait or a background check it left running
  // keeps its session parked: three Implement hands handed off and were killed
  // 180 minutes later (ct-58311, ct-61013, ct-58686, 2026-10-22). And a session
  // that reads finished without a handoff has not answered: four Implement
  // hands read idle in the middle of a tool call routed on an empty handoff
  // (ct-60376, ct-57854, ct-61269, ct-58286). Such a hand is asked once to
  // finish with its handoff; one that settles again without it fails the station.
  // The work is open again at this station: a task still in review from the
  // last round's handoff goes back to in progress, so only this hand's
  // handoff can put it in review (a check that sent the round back leaves
  // the old one standing).
  if (answersByHandoff && !reattach && await handedOff(options)) {
    await cliCall(options, "/cli/work/update", { short_id: options.taskId, status: "in_progress" });
  }
  let askedForHandoffAt = 0;
  const verdictAsk: { ask: VerdictAsk } = { ask: null };
  let seenMessages = -1;
  // Reads in a row that found the subject past its brief and not at work (below).
  let subjectQuiet = 0;
  // When the subject's brief reached it: only a turn after that can answer it. Read from the brief's delivery
  // (undefined until it lands; when it cannot be read, `unreadDeliveryAt`, else null).
  let briefAt: number | null | undefined = subject?.awaitDelivery ? undefined : subject?.sentAt;
  // The transcript length at which the hand's park flag was last re-stamped (/cli/accounts/restamp-park).
  let restampedAt = -1;
  // The blocked pin a subject's station waits under for a person (below): when it was pinned, the transcript length
  // it was last read at, and whether the run's row says so now.
  // A dormant pin while its task waits holds the same way, its note what the task waits on (`onTaskWait`).
  let person: { at: unknown; count: number; shown: boolean; task?: boolean } | null = null;
  // The node's clock leaves out time the hand spends parked on its task's wait or a usage limit (parkedClock.ts), and
  // the wait ends when the hand shows no work for a while, not when it has worked long (handWatch.ts).
  const clock = new ParkedClock(startMs);
  const watch = new HandWatch(clock, handTimeouts(node, options));
  const unjudged = new UnjudgedHand(options.unjudgedQuietMs);
  let lastCount = -1;
  let heldAsleep = false;
  const deadWait = new DeadWait({
    wake: (id) => cliCall(options, "/cli/messages/send", { to: conversationId, ...(options.runSession ? { from: options.runSession } : {}), body: heldDormant ? DEAD_WAIT_WAKE : DEAD_HAND_WAKE, wake: true, client_id: `run:${options.runId}:${node.id}:${id}` }),
    sends: async () => options.runSession ? await cliCall(options, "/cli/messages/status", { to: conversationId, from: options.runSession }) : null,
  }, options.reviveGraceMs);
  // A presenter passes its card to the next gate. Waiting here would prevent the gate adopting it.
  const holdForDecision = async () => {
    if (subject || presentsDecision(node, graph)) return false;
    const listed = await cliCall(options, "/cli/decide", { action: "ls", session_id: conversationId });
    if (!listed) return true; // Retry a failed read without stopping the time limit.
    if (!listed.decisions?.some(waitsForDecision)) return false;
    clock.park();
    watch.active();
    askedOnce = false;
    await endIfCancelled();
    return true;
  };
  // The station fails with `why`. Its hand may still be running, so it is shown gone before an edge can start another;
  // a session that is not the run's own is left alone.
  const failWith = async (why: string): Promise<NodeOutcome> => {
    const held = subject ? null : await notGone(conversationId, shortId, why);
    if (held) return held;
    context["last_error"] = why;
    context["station_dead"] = node.id;
    return "failure";
  };
  // One hold for a hand waiting on its own dormant pin: never quiet, and its clock stopped while its task waits.
  const holdDormant = async (row: any) => {
    heldAsleep = asleepOnItsWait(row, "dormant");
    if (!heldDormant) console.log(`${c.dim}  ${shortId}: pinned dormant, waiting for its wake${c.reset}`);
    heldDormant = true;
    if (await holdForDecision()) return;
    watch.active();
    askedOnce = false;
    const waiting = await taskWaiting((route, body) => cliCall(options, route, body), options.taskId);
    if (waiting && clock.park()) console.log(`${c.dim}  ${shortId}: its task waits (${waiting}); the node's clock stops until it clears${c.reset}`);
  };
  let over: string | null = null;
  while (!(over = watch.over())) {
    await new Promise(r => setTimeout(r, handPollIntervalMs(Date.now() - startMs, options.pollIntervalMs)));
    clock.beginPoll();
    if (subject?.abort?.stopped) {
      context["wait_aborted"] = "1";
      return "failure";
    }
    if (answersByHandoff && await handedOff(options)) {
      console.log(`  ${c.green}✓ handed off${c.reset}`);
      recordNodeOutput(context, node.id, "handed off");
      return "success";
    }
    const inbox = await cliCall(options, "/cli/inbox", { session_ids: [conversationId], show_all: true, include_killed: true, limit: 5 });
    let row = (inbox?.sessions || []).find((r: any) => r.id === conversationId);
    if (!row) {
      // A hand the read never returns would otherwise wait in silence until
      // its quiet window ends it: say so once, with the reason at hand.
      if (lastState !== "unseen" && Date.now() - startMs > 60_000) {
        console.log(`${c.yellow}  ${shortId}: the session read ${inbox ? "does not list this hand" : "is failing"}, so the run cannot see it settle${c.reset}`);
        lastState = "unseen";
      }
      continue;
    }
    if (!subject && isStopped(row)) {
      // The run's own end stops its hands: that is no failure of the station's.
      await endIfCancelled();
      const left = await leftOutcome(conversationId, answeredAfter);
      if (left === null) continue;
      const who = stoppedBySomebody(row);
      if (!left) return who ? endedBy(who, shortId) : failWith(`hand ${shortId} at ${node.id} was stopped by the run before it left an outcome`);
      row = { ...row, is_killed: true };
    }
    const state: string = subject ? subject.turn.state(row) : row.work_state || "idle";
    if (subject ? row.is_live || isHibernated(row) : !handIsDown(row)) deadWait.back();
    if (row.is_live) wasLive = true;
    // A transcript that moved or a working status is work, and so is a wait the hand declared: its background work
    // still running (waiting), its own dormant pin (heldDormant, below), or a daemon gone dark under it. Those are held
    // until the hand's cap, as before the quiet window existed: builders' handoffs landed 1 to 60+ minutes after their
    // turn (ct-60145). A row that merely reads dormant is not: a person's snooze or filed rest, a standing trigger, or a
    // subject's dormant claim from before its brief all read so with nothing at work. A dormant pin holds until the
    // transcript moves on; a settle after that reads the pin again.
    const moved = (row.message_count ?? 0) !== lastCount;
    if (moved && lastCount >= 0) heldDormant = false;
    if (moved || heldDormant || state === "working" || HAND_AT_WORK.has(row.agent_status ?? "")) watch.active();
    lastCount = row.message_count ?? 0;
    const noStatusYet = unjudged.holds(row, state, moved);
    // A subject waiting for a person whose transcript has not moved has pinned nothing new: one read of its row and
    // one of the run's status a poll, its clock stopped. Back at work, the run's row says it is fixing again. One killed
    // meanwhile, or held on its task's wait once that clears (subjectTurn.ts taskWaitCleared), is read in full below.
    if (person && !row.is_killed) {
      const atWork = state === "working" || AGENT_AT_WORK.has(row.agent_status ?? "");
      if (atWork && person.shown) {
        person.shown = false;
        await subject?.onPerson?.(null);
      }
      if (!atWork && (row.message_count ?? 0) === person.count && !(person.task && await subject!.turn.taskWaitCleared(options.taskId))) {
        clock.park();
        watch.active();
        await endIfCancelled();
        continue;
      }
    }
    // A hand whose start failed (its machine refused it, or a cloud host's
    // preparation failed) reads idle, never live and never killed: nothing
    // would settle it before its quiet window ends, 30 minutes on. Once
    // the error has stood past the first-sync grace, the station fails with it.
    if (!wasLive && row.message_count === 0 && row.session_error) {
      emptySince ||= Date.now();
      if (Date.now() - emptySince >= EMPTY_HAND_GRACE_MS) {
        console.log(`  ${c.red}✗ ${shortId} could not start${c.reset}: ${String(row.session_error).split("\n")[0]}`);
        context["last_error"] = `hand ${shortId} at ${node.id} could not start: ${String(row.session_error).slice(0, 1500)}`;
        context["station_dead"] = node.id;
        return "failure";
      }
      continue;
    }
    // Still parked, it has not answered, whatever its pin reads now: a person's reply takes that down at once.
    if (heldAsleep && asleepOnItsWait(row, "dormant")) { await holdDormant(row); continue; }
    heldAsleep = false;
    // A hand seen live that now reads not live, neither killed nor
    // hibernated, has a daemon that went quiet: its heartbeat lapsed, and the
    // row reads stopped and needs_input on that alone. That is the daemon's
    // silence, not the hand's answer: a hand that exits is reported by its
    // daemon while the row is still live, and the settle below catches it
    // there. A daemon frozen for 199s under load settled a hand mid tool
    // call and routed the run to failure (agentwatch Build, 2026-10-14).
    // Wait for the daemon to come back, or for the hand's cap (its node's
    // timeout): a dark row is no quiet hand; a hand that declared done before
    // the silence keeps that answer.
    // The same row reads so when the hand's process ended before it pinned an outcome, so it is woken, and given up
    // only once the wake has landed and it still does not come back.
    const dark = subject ? wasLive && !row.is_live && !row.is_killed && row.agent_status !== "hibernated" : (wasLive || row.agent_status === "stopped" || (row.message_count ?? 0) > 0) && handIsDown(row);
    const answered = subject ? readsFinished(row) : (handFinished(row) && (answeredAfter === undefined || await leftOutcome(conversationId, answeredAfter) === true)) || (dark && await answeredOnTask(conversationId) === true);
    // One down on an error nothing brings it back from (a login) fails with that error below, rather than wait for it.
    const beyondWaking = !subject && !!row.blocked_on && !CONTINUE_BANNER_KINDS.includes(row.blocked_on);
    if (dark && !answered && !beyondWaking) {
      if (lastState !== "dark") console.log(`${c.dim}  ${shortId}: its daemon has gone quiet, waiting for it to report again${c.reset}`);
      lastState = "dark";
      // A server that cannot say who stopped a hand reads one a person stopped the same as one that died: there only a
      // hand that was waiting is woken.
      if (!subject && (keepsStops(row) || heldDormant) && await deadWait.gone(row)) return failWith(`hand ${shortId} at ${node.id} died ${heldDormant ? "while it waited on its own dormant pin" : "before it pinned an outcome"} and did not come back when woken`);
      watch.active();
      askedOnce = false;
      continue;
    }
    if (state !== lastState) {
      console.log(`${c.dim}  ${shortId}: ${state}${c.reset}`);
      lastState = state;
    }
    // The row's park flag can be cleared while the hand still sits on its banner (a Dismiss): 56 onefix Build hands
    // whose transcripts ended on a weekly-limit banner then read unparked and were killed at 480m (2026-11-18), and
    // nothing revives a row without the flag. So a quiet hand whose flag is clear has it re-stamped from its
    // transcript, once per transcript length: its run waits on the park, and recovery revives it like any other.
    let parkedOn: string | null = row.is_killed ? null : row.blocked_on;
    if (!parkedOn && !row.is_killed && state !== "working" && (row.message_count ?? 0) > 0 && row.message_count !== restampedAt) {
      restampedAt = row.message_count;
      parkedOn = (await cliCall(options, "/cli/accounts/restamp-park", { conversation_id: conversationId }))?.kind ?? null;
    }
    // A parked hand (limit, throttle, dropped connection) resumes on its own: wait. A limit or throttle also stops
    // the node's clock (18 limit-parked hands hit their timeout, 2026-10-24); other parks keep it, so they still end.
    if (parkedOn && CONTINUE_BANNER_KINDS.includes(parkedOn)) {
      const quota = parkedOn === "limit" || parkedOn === "throttle";
      if (lastState !== `parked:${parkedOn}`) console.log(`${c.dim}  ${shortId}: parked on ${parkedOn}, waiting for it to resume${quota ? "; the node's clock stops until it does" : ""}${c.reset}`);
      lastState = `parked:${parkedOn}`;
      if (quota) clock.park();
      continue;
    }
    // A live hand can read needs_input for a moment between a reply and its
    // next tool call; one such reading ended a prove station three minutes in,
    // with the hand still working. A live hand settles on needs_input only
    // when two reads in a row say so. One that stopped needs no second read.
    // A transcript still growing is a hand at work, whatever its status reads: a process restarted outside the daemon
    // posts statuses the daemon refuses (no launch token), and three Revise builds settled 15 s into their work (Oct 26).
    const grew = seenMessages >= 0 && (row.message_count ?? 0) > seenMessages;
    seenMessages = row.message_count ?? seenMessages;
    const asking = state === "needs_input" && row.is_live && !row.is_killed;
    if (asking && (!askedOnce || grew)) {
      askedOnce = true;
      continue;
    }
    askedOnce = asking;
    // The subject's answer is a turn of its own that ends after the brief. Its row can read settled while it works: a
    // dormant pin from before the brief stands until it pins again, and a snooze reads dormant too. A Union run took
    // such a reading for the answer and froze the change mid-edit (ct-98624). So while it is at work (a working
    // status, or a transcript that grew since the last read) the run waits; past the brief and its reply, the turn
    // has ended once two reads in a row find it quiet, or once it pins after the brief (below).
    if (subject && !row.is_killed) {
      // A session mid-turn when briefed (a writer, or the caller of a detached run whose check failed fast) ends that
      // turn first, pinning after the brief went out: no answer until the brief has reached it. Where a writer's
      // delivery cannot be read, only the transcript growing past the brief and then going quiet answers, never a pin.
      if (briefAt === undefined) {
        const at = await briefDeliveredAt(options, subject);
        if (at === "pending") {
          subjectQuiet = 0;
          continue;
        }
        briefAt = at ?? subject.unreadDeliveryAt ?? null;
      }
      if (await subject.turn.atWork(row, grew, subject.sentAtCount, briefAt)) {
        subjectQuiet = 0;
        continue;
      }
      subjectQuiet++;
    }
    // A hand that pinned done after arming a once trigger into its own session reads dormant: the inbox files that
    // rest as parked until the trigger wakes it (inboxProjection doneRest). Its done pin is its answer. Two onefix
    // Builds armed their seven-day checks, pinned "watching" and waited at Build for hours (ct-74310, ct-86290,
    // 2026-11-07). A hand whose background work still runs reads waiting, and the run waits on it (ct-59925).
    const restPin = !subject && state === "dormant" && row.agent_status !== "waiting" && !row.is_killed
      ? await cliCall(options, "/cli/sessions/state/get", { session: conversationId })
      : undefined;
    // A row that reads dormant on the hand's own dormant pin is the wait it declared, held as the settled read is (below).
    if (restPin?.status === "dormant" && !row.awaiting_input && !row.blocked_on) {
      await holdDormant(row);
      continue;
    }
    const settled = state === "done" || state === "needs_input" || (!!subject && state === "dormant") || row.is_killed || (wasLive && !row.is_live)
      || restPin?.status === "done" || (dark && answered);
    if (!settled) {
      // A queued wake can make the inbox show dormant even without a dormant pin.
      // The station still waits here, but an approval must stop its clock too.
      if (state === "dormant" && !row.awaiting_input && !row.blocked_on
        && (!restPin?.status || restPin.status === "working")) await holdForDecision();
      continue;
    }
    const pinned = restPin ?? await cliCall(options, "/cli/sessions/state/get", { session: conversationId });
    // A presenter brought back still shows the pin it left last visit until it pins again.
    if (answeredAfter !== undefined && !row.is_killed && !(typeof pinned?.at === "number" && (answeredAfter === null || pinned.at > answeredAfter))) {
      askedOnce = false;
      continue;
    }
    // One quiet read is not yet the turn's end, and a pin from before the brief is the last turn's word, never this one's.
    if (subject && !row.is_killed && subjectQuiet < 2 && !(typeof briefAt === "number" && typeof pinned?.at === "number" && pinned.at > briefAt)) {
      askedOnce = false;
      continue;
    }
    // A writer whose brief's delivery cannot be read may have only ended a turn of its own: it has answered once it
    // has also pinned since the brief went out. `sentAt` is this machine's clock and the pin's `at` the server's, so
    // the two are compared with a skew's grace: held strictly, a pin in the same millisecond as the send, or a server
    // clock behind this one, never counted and the run waited on an answer it already had.
    if (subject?.awaitDelivery && briefAt === null && !row.is_killed && !(typeof pinned?.at === "number" && pinned.at >= subject.sentAt - CLOCK_SKEW_MS)) {
      askedOnce = false;
      continue;
    }
    // conversations.getThreadState: the pinned text is `state`, its status `status`.
    const pinnedText: string = typeof pinned?.state === "string" ? pinned.state : "";
    // A hand that pinned dormant said a machine wakes it next: a background
    // check, a replay, a Monitor. Its row reads needs_input or not live while
    // it waits, and that is the pause, not its answer: the Implement hand of
    // ct-59998 pinned dormant on a check and an eval, and the run routed on
    // the empty handoff (2026-10-16). Wait within the hand's cap (its node's
    // timeout), never its quiet window, for it to pin again. It still settles on done, on being killed, and on a real ask:
    // an open question, or an error it does not come back from by itself.
    // The run's subject is the exception: it pins dormant naming this run as its wake ("the run re-checks when this
    // turn ends", ct-85419 waited 15 minutes at Fix check), so its dormant pin after the brief is its answer, unless
    // its task waits (another change to land first, a PR, a time): its change is not ready, so the run holds as for a
    // person until its next turn ends or the wait clears, never on the pin read between the two (ct-110065, ct-115163); the same pin holds once (holdsOn).
    // Only that subject (`onTaskWait`): a writer does not hold the run's task, so the blocker's wake never reaches it.
    const taskWait = subject?.onTaskWait && pinned?.status === "dormant" && !row.is_killed && subject.turn.holdsOn(pinned?.at, row.message_count ?? 0) ? await taskWaiting((route, body) => cliCall(options, route, body), options.taskId) : null;
    if (taskWait) {
      console.log(`  ${c.yellow}waiting on its task${c.reset}: ${taskWait}; the run goes on once that clears or ${shortId} next ends a turn`);
      await subject!.onTaskWait!(taskWait);
      person = { at: pinned?.at, count: row.message_count ?? 0, shown: true, task: true };
      continue;
    }
    if (!subject && pinned?.status === "dormant" && (state !== "done" || asleepOnItsWait(row, pinned.status)) && !row.is_killed && !row.awaiting_input && !row.blocked_on) {
      await holdDormant(row);
      continue;
    }
    // Quiet alone, with no status and nothing the session declared, is no answer yet (UnjudgedHand).
    if (noStatusYet && !["done", "dormant", "blocked"].includes(pinned?.status)) {
      if (lastState !== "unjudged") console.log(`${c.dim}  ${shortId}: no status from its daemon, so its quiet is not read as finished yet${c.reset}`);
      lastState = "unjudged";
      askedOnce = false;
      continue;
    }
    // A hand can hibernate on a blocking decision without pinning dormant.
    if (!subject && !row.is_killed && !row.blocked_on && !row.awaiting_input
      && (!pinned?.status || pinned.status === "working" || pinned.status === "dormant")
      && await holdForDecision()) continue;
    // A reviewer that left no verdict is asked once to finish before it settles (verdictAsk.ts).
    if (node.reviewer && !subject && await holdForVerdict((route, body) => cliCall(options, route, body), verdictAsk, {
      row, pinned, taskId: options.taskId, since: verdictSince(), to: conversationId, from: options.runSession, shortId, runId: options.runId, graceMs: options.verdictAskGraceMs,
    })) {
      askedOnce = false;
      continue;
    }
    // The pin is display text, capped; its json block is stored whole as
    // `result`, which is what the station's edges route on.
    const pinnedResult: string = typeof pinned?.result === "string" ? pinned.result : "";
    const output = `work_state: ${state}${pinnedText ? `\n${pinnedText}` : ""}`;
    recordNodeOutput(context, node.id, output, pinnedResult || output);
    const pinnedStatus: string = pinned?.status || "";
    // A hand whose session holds no message and no pin never ran a turn: its
    // process never started, or its transcript went to another conversation.
    // It answered nothing, so the station fails instead of passing an empty
    // result down the graph. A live one gets a moment for its first sync.
    if (row.message_count === 0 && !pinnedStatus) {
      emptySince ||= Date.now();
      if (row.is_live && !row.is_killed && Date.now() - emptySince < EMPTY_HAND_GRACE_MS) continue;
      console.log(`  ${c.red}✗ ${shortId} never ran a turn${c.reset}`);
      return failWith(`hand ${shortId} at ${node.id} never ran a turn: its session holds no messages and no result`);
    }
    // A hand that stopped on an API error it does not come back from by itself
    // (a logged-out machine answers every prompt "Not logged in") and pinned
    // nothing did no work. Read as a settle, it passed, and the run routed on
    // the task's old fields: a whole box's runs parked their causes unread
    // (Union, 2026-10-14). The station fails with the error instead.
    if (!pinnedStatus && row.blocked_on && !CONTINUE_BANNER_KINDS.includes(row.blocked_on)) {
      console.log(`  ${c.red}✗ ${shortId} stopped on an ${row.blocked_on} error${c.reset}`);
      return failWith(`hand ${shortId} at ${node.id} stopped on an ${row.blocked_on} error before doing the work${row.session_error ? `: ${String(row.session_error).slice(0, 1500)}` : ""}`);
    }
    // A session the work was handed back to (the subject, a checkout's writer) that pinned blocked asks a person, for
    // the run or for anything else it holds (its own card, a CI outage). The run waits for that person, with no
    // clock running, and the session's next turn that ends otherwise answers the station as any turn would. Read as
    // the station's stop, such a pin ended 8 of 164 Land runs and each took a person's Ship again (ct-101065).
    // Only a cancel ends the wait. A killed session has no next turn to wait for: its pin stops the run (below), so a
    // person sees the ask instead of a run waiting on nothing.
    if (pinnedStatus === "blocked" && subject && !row.is_killed) {
      if (!person || person.at !== pinned?.at || !person.shown) {
        console.log(`  ${c.yellow}waiting for a person${c.reset}: ${pinnedText.split("\n")[0] || "(no detail)"}; the run goes on when ${shortId} next ends a turn`);
        await subject.onPerson?.(pinnedText);
      }
      person = { at: pinned?.at, count: row.message_count ?? 0, shown: true };
      clock.park();
      watch.active();
      askedOnce = false;
      await endIfCancelled();
      continue;
    }
    if (pinnedStatus === "blocked") {
      console.log(`  ${c.yellow}blocked${c.reset}: ${pinnedText.split("\n")[0] || "(no detail)"}`);
      context["last_error"] = pinnedText.slice(0, 2000);
      // What it pinned is the question its ask gate puts to a person: kept whole.
      context["blocked_note"] = pinnedText;
      // A hand of the run's own that pinned blocked waits on a person: the run
      // stops here, whatever its json says: the loop checks this before any edge.
      context["station_blocked"] = node.id;
      // A subject or writer gets here only killed (a live one waits above): the run ends with no wait open.
      if (subject) context["station_blocked_killed"] = node.id;
      return "failure";
    }
    if (answersByHandoff) {
      // A hand that ended a turn while its own check runs in the background
      // (the Bash tool backgrounds past 120s) has not answered yet: the ask
      // has it pin dormant, which the wait above holds to the hand's cap (the node's timeout).
      // Its handoff landed 1 to 60+ minutes later on 14 runs (ct-60145).
      if (!askedForHandoffAt && !row.is_killed) {
        askedForHandoffAt = Date.now();
        console.log(`${c.yellow}  ${shortId}: read as finished without a handoff; asking it to finish with one${c.reset}`);
        await cliCall(options, "/cli/messages/send", {
          to: conversationId,
          ...(options.runSession ? { from: options.runSession } : {}),
          body: `The run reads this session as finished, but ${options.taskId} has no handoff from it, and this station's next step routes on the handoff. If work you started is still running (a backgrounded check, a replay), pin \`cast state --status dormant\` naming what you wait on and end your turn: the run waits for your wake. When the work is done, or cannot be done, end with \`cast task handoff ${options.taskId} --status done|blocked|needs_context\` as your brief says.`,
          wake: true,
        });
        askedOnce = false;
        heldDormant = false;
        continue;
      }
      if (askedForHandoffAt && !row.is_killed && Date.now() - askedForHandoffAt < (options.handoffAskGraceMs ?? HANDOFF_ASK_GRACE_MS)) continue;
      console.log(`  ${c.red}✗ ${shortId} ended without a handoff${c.reset}`);
      return failWith(`hand ${shortId} at ${node.id} ended its turn without a handoff${askedForHandoffAt ? ", also after being asked for one" : ""}`);
    }
    console.log(`  ${c.green}✓ settled${c.reset} ${c.dim}(${state})${c.reset}`);
    return "success";
  }

  console.log(`  ${c.red}timeout${c.reset}: ${shortId} ${over} — killing it`);
  // The engine's stop line the web reads (lineWords.ts HAND_KILLED): the station's id ends at a space, and the
  // parenthesis says whether the hand went quiet or ran to its limit.
  const outlived = `hand ${shortId} killed after ${Math.round(clock.elapsed() / 60_000)}m at ${node.id} (it ${over})`;
  // The run ends on it. A fan-out's goes on to its fan-in, which may start another, so there it is shown gone first.
  if (fanoutOf(graph, node.id)) return failWith(outlived);
  context["last_error"] = outlived;
  context["killed_hand"] = shortId;
  context["station_dead"] = node.id;
  return "failure";
}

// The most of a fanin's findings one brief carries: each failed branch's words are already an excerpt.
const FANIN_STOP_CHARS = 12_000;

/**
 * When a writer's brief reached its session (flows.md FL4): the newest send from the run's session to it since the
 * brief went out, once delivered. "pending" while it waits in the queue (typed in counts as waiting too: a busy
 * agent holds it until its turn ends); null when nothing can say (no run session, a backend without the route, no
 * such send listed, a send that failed or whose landing is unconfirmed).
 */
async function briefDeliveredAt(options: RunOptions, subject: Subject & { sentAt: number }): Promise<number | "pending" | null> {
  if (!options.runSession) return null;
  const read = await cliCall(options, "/cli/messages/status", { to: subject.conversationId, from: options.runSession });
  if (!Array.isArray(read?.sends)) return null;
  const send = newestSendSince(read.sends, subject.sentAt); // the newest send is the brief
  if (!send) return null;
  if (send.status === "delivered" && typeof send.delivered_at === "number") return send.delivered_at;
  return send.status === "pending" || send.status === "injected" ? "pending" : null;
}

const CLOCK_SKEW_MS = 2_000; // how far the server's clock may lag this machine's when a pin's time is read against one taken here

// Agent statuses of a hand inside a turn: whatever its row's work_state says, it is at work (a subject has not
// answered yet, and no hand is quiet).
const AGENT_AT_WORK = new Set(["working", "thinking", "compacting"]);
// A hand whose background work still runs reads waiting between its turns: not at work for a subject's answer, but
// no quiet hand either.
const HAND_AT_WORK = new Set([...AGENT_AT_WORK, "waiting"]);

// How long a hand asked for its missing handoff has to start answering before
// a finished reading counts again: the message lands at its next turn.
const HANDOFF_ASK_GRACE_MS = 3 * 60_000;

/** Whether a station's every edge routes on the handoff, so that the task answers for it. */
function routesOnHandoff(node: WorkflowNode, graph: WorkflowGraph, options: RunOptions): boolean {
  const outgoing = graph.edges.filter((e) => e.from === node.id);
  return !!options.taskId && outgoing.length > 0 && outgoing.every((e) => /\bhandoff\b/.test(e.condition ?? ""));
}

/** Whether the run's task stands handed off: in review, with how the hand ended. */
async function handedOff(options: RunOptions): Promise<boolean> {
  const task = await cliCall(options, "/cli/work/get", { short_id: options.taskId });
  return String(task?.status || "") === "in_review" && !!task?.execution_status;
}

/** Stop a session of the run's own, on the record as the run's doing where the server keeps one (handStop.ts). */
const killHand = (session: string, options: RunOptions, kept: boolean): Promise<any> => cliCall(options, "/cli/sessions/kill", { session, ...(kept ? { run_id: options.runId ?? "unregistered" } : {}) });

/** The inbox row of one of the run's sessions, named by its id or short id: undefined when the read does not list it,
 *  null when the read failed, which says nothing about the session. */
async function readHandRow(ref: string, options: RunOptions): Promise<any> {
  const read = await cliCall(options, "/cli/inbox", { session_ids: [ref], show_all: true, include_killed: true, limit: 5 });
  if (!read) return null;
  return (read.sessions || []).find((r: any) => r.id === ref) ?? (read.sessions || []).find((r: any) => ref.length === 7 && String(r.id).startsWith(ref));
}

/** The same, read again while the server does not answer: null only when it did not for the whole grace. */
async function knownHandRow(ref: string, options: RunOptions): Promise<any> {
  const until = Date.now() + (options.reviveGraceMs ?? REVIVE_GRACE_MS);
  for (;;) {
    const row = await readHandRow(ref, options);
    if (row !== null || Date.now() >= until) return row;
    await new Promise((r) => setTimeout(r, options.pollIntervalMs ?? 10_000));
  }
}

/** How long a presenter sent back its brief has to come back for it before a fresh hand presents instead. */
const PRESENTER_GRACE_MS = 10 * 60_000;

/** Whether a presenter sent back its brief comes back for it within the grace: it reads live, or it has pinned since
 *  `since`. A killed one never does. */
async function presenterBack(conversationId: string, since: number | null, options: RunOptions): Promise<boolean> {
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
async function retirePresenter(conversationId: string, shortId: string, options: RunOptions): Promise<void> {
  console.log(`${c.yellow}  ${shortId} did not come back for its brief; a fresh hand presents${c.reset}`);
  const row = await readHandRow(conversationId, options);
  const listed = row?.session_id ? await cliCall(options, "/cli/decide", { action: "ls", session_id: row.session_id }) : null;
  for (const d of listed?.decisions ?? []) {
    if (d.status === "pending") await cliCall(options, "/cli/decide", { action: "cancel", decision_id: d.short_id ?? d.id });
  }
}

/** Start a station's hand through /cli/spawn, the way `cast spawn --unattended` starts one. */
async function spawnHand(
  node: WorkflowNode,
  graph: WorkflowGraph,
  context: Record<string, string>,
  cwd: string,
  options: RunOptions,
  agent: string,
  model: string | undefined,
  worktreeName: string | undefined,
): Promise<{ conversationId: string; shortId: string } | null> {
  const prompt = stationBrief(node, graph, context);
  const subagents = writeSubagentFiles(context["run_dir"], stationSubagents(node, graph, context));
  console.log(`${c.dim}  session: ${agent}${model ? `, model ${model}` : ""}${worktreeName ? `, worktree ${worktreeName}` : ""}${c.reset}`);

  let gitRoot = cwd;
  try {
    const r = spawnSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    if (r.status === 0 && r.stdout.trim()) gitRoot = r.stdout.trim();
  } catch {}

  const { spawned, refused } = await spawnPastShed((refuse) => cliCall(options, "/cli/spawn", {
    prompt,
    project_path: cwd,
    git_root: gitRoot,
    title: stationTitle(node, context, presentsDecision(node, graph)),
    // A station is the run's worker: nested under the run's own session, so
    // it reads, answers cast send and shows on the run, and stays out of the
    // inbox's top level. The task's blocker comment is what reaches a person.
    ...(options.runSession ? { parent_session: options.runSession } : {}),
    // With a definition the server folds its client in unless the node names one.
    ...(node.definition && !node.agent ? {} : { agent_type: agent }),
    ...(node.definition ? { definition: node.definition } : {}),
    ...(subagents.length && agent === "claude" ? { subagents } : {}),
    ...(model ? { model } : {}),
    // Every hand runs on the machine running the run: the branch, its worktree and the proof
    // directory live here. An isolated hand placed elsewhere left verify checking nothing; a shared
    // hand placed by its path alone landed on another host with the same checkout path and could not
    // read the run's branch (review on union-line-3 for a run on union-line-1, 2026-10-23). It starts
    // at once, never in the work queue (workflow_station): a queued hand reads quiet and HandWatch kills it.
    device: deviceId(), workflow_station: true,
    ...(worktreeName ? { isolated: true, worktree_name: worktreeName } : {}),
    // The review station is the task's reviewer, not the running role's hand (the-line.md L3): no spawner, so the
    // server files it under no role, and review_for_task so it counts against the role's caps and its approve is the
    // outside verdict the independence rule accepts.
    ...(node.reviewer && context["task_id"]
      ? { review_for_task: context["task_id"] }
      : options.spawnerSession ? { spawner_session: options.spawnerSession } : {}),
  }, refuse), node.id);
  if (!spawned?.conversation_id) {
    couldNotStart(node, context, refused ? `spawn failed: ${refused}` : "spawn failed");
    return null;
  }
  if (worktreeName) (await import("../isolatedStart.js")).recordIsolatedStart(spawned.conversation_id, worktreeName);
  return { conversationId: spawned.conversation_id, shortId: spawned.short_id || spawned.conversation_id.slice(0, 7) };
}

/**
 * What a finished station's node shows: a station script's own words (the dissolve station's JSON, a check's failure)
 * with what the runner noticed about it; an agent's conclusion, so the run reads it without loading the transcript,
 * or, for one that says `output="json"`, the JSON it pinned (a station result the run view reads: an outcome, a note,
 * a step left for the person).
 */
function stationPreview(node: WorkflowNode, context: Record<string, string>): string | undefined {
  const said = context[`${node.id}.output`] ?? "";
  if (node.type === "command" || node.type === "call") return [resultPreview(said), context[`${node.id}.notes`]].filter(Boolean).join("\n") || undefined;
  if (node.type !== "agent" && node.type !== "prompt") return undefined;
  const pinned = node.output === "json" ? context[`${node.id}.json`] : undefined;
  return pinned ? resultPreview(pinned) : agentResultPreview(said);
}

/** What a run keeps of a station's hand, so that one resumed waits on it again and reads its work since it started. */
const handKeys = (id: string): string[] => [`${id}.session_id`, `${id}.conversation_id`, `${id}.hand_at`];

/** The fanin node a fanout's branches converge on, or null. */
function findFanin(node: WorkflowNode, graph: WorkflowGraph): WorkflowNode | null {
  const branches = graph.edges.filter(e => e.from === node.id).map(e => graph.nodes.get(e.to)).filter((n): n is WorkflowNode => !!n);
  for (const b of branches) {
    const to = graph.edges.find(e => e.from === b.id)?.to;
    const n = to ? graph.nodes.get(to) : undefined;
    if (n?.type === "parallel_fanin") return n;
  }
  return null;
}

// A fanout node (shape=component) runs every node its edges point at
// concurrently, at most four at once, then continues past the fanin node
// (shape=tripleoctagon) they converge on. Each branch's output lands under
// `<id>.output` as usual, and the fanin's `<fanin>.output` is the branches'
// outputs joined under headings so the next node can read them all with one
// `$<fanin>.output`. A failed branch fails the fanout. With a fanin the run
// still goes on to it, which carries the failure (runNodeLoop) so its edges
// route on it, along with when the fanout started and what each failed branch
// said, for the one brief that answers them all. A branch whose edge has a
// condition runs only when it holds as the fanout starts (the change flow's
// review, when the round's head already has one); one passed over keeps what
// it last said.
async function executeFanout(
  node: WorkflowNode,
  graph: WorkflowGraph,
  state: WorkflowRunState,
  cwd: string,
  options: RunOptions,
  checkpoint: () => void,
): Promise<NodeOutcome> {
  const branches = graph.edges.filter(e => e.from === node.id && (!e.condition || evalCondition(e.condition, state.context))).map(e => graph.nodes.get(e.to)).filter((n): n is WorkflowNode => !!n);
  if (branches.length === 0) {
    console.log(`  ${c.yellow}fanout has no branches${c.reset}`);
    return "success";
  }
  const fanin = findFanin(node, graph);
  // A resumed fanout keeps its round's start: a verdict written before the restart is still this round's (ct-117059).
  const startedAt = state.context[`${node.id}.started_at`] = String((options.resumed?.node_id === node.id && options.resumed.round_started) || Date.now());
  console.log(`${c.dim}  ${branches.length} branches: ${branches.map(b => b.label).join(", ")}${fanin ? ` → ${fanin.label}` : ""}${c.reset}`);
  // A resumed fanout keeps the branches that finished green before its runner died (their outputs are in the
  // checkpoint) and runs only the rest: a CI already read is not polled again for a review that was cut short.
  const kept = new Set(options.resumed?.node_id === node.id ? options.resumed.finished : []);
  if (options.resumed) Object.assign(options.resumed, { finished: [], round_started: undefined });
  const finishedKey = `${node.id}.finished`;
  delete state.context["station_stopped"];
  state.context[finishedKey] = [...kept].join(" ");
  checkpoint();
  const sem = countingSemaphore(4);
  const changes = changesAsked({ task: options.taskId, since: Number(startedAt), get: (body) => cliCall(options, "/cli/work/get", body), everyMs: options.pollIntervalMs });
  const results = await Promise.all(branches.map(branch => sem.run(async () => {
    if (kept.has(branch.id)) {
      console.log(`  ${c.green}✓${c.reset} ${branch.label} ${c.dim}(finished before the resume)${c.reset}`);
      return { branch, outcome: "success" as NodeOutcome, error: undefined };
    }
    // A branch's keys from an earlier round go first: only what it sets this round flows back below, so a key it
    // leaves unset would otherwise keep the last round's value (a review's old json routed a looping flow, jx7389x).
    // A hand the resume waits on again keeps its name: it is this round's, not the last one's.
    const waitedOn = options.resumed?.hands[branch.id] ? handKeys(branch.id) : [];
    for (const k of Object.keys(state.context)) if (k.startsWith(`${branch.id}.`) && !waitedOn.includes(k)) delete state.context[k];
    const ctx = { ...state.context };
    let outcome: NodeOutcome;
    if (options.dryRun) outcome = "success";
    else if (branch.type === "command") outcome = await withStationSlot(branch, ctx, () => executeCommand(branch, ctx, cwd, { ...stationWatch(options), branch: branch.label || branch.id, unwanted: changes.asked }, stationEnv(options)), { what: slotHolder(branch, options), watch: stationWatch(options) });
    else if (branch.type === "call") outcome = await executeCallNode(branch, graph, ctx, cwd, options);
    // A hand is checkpointed when it starts, so a resumed fanout waits on it rather than starting a second (runResume.ts).
    else if ((branch.type === "agent" || branch.type === "prompt") && branch.backend === "session") outcome = await executeSessionNode(branch, graph, ctx, cwd, options, () => {
      for (const key of handKeys(branch.id)) if (ctx[key]) state.context[key] = ctx[key];
      checkpoint();
    });
    else if ((branch.type === "agent" || branch.type === "prompt") && branch.backend && branch.backend !== "builtin") outcome = await executeCliAgent(branch, graph, ctx, cwd, options);
    else if (branch.type === "agent" || branch.type === "prompt") outcome = await executeAgent(branch, graph, ctx, cwd, options);
    else outcome = "success";
    // Only the branch's own keys flow back; a shared draft would let branches
    // overwrite each other's last_error.
    for (const [k, v] of Object.entries(ctx)) {
      if (k.startsWith(`${branch.id}.`)) state.context[k] = v;
    }
    // Two endings are the whole run's: a hand not shown to be gone, which ends it here, and one somebody stopped, which
    // no edge or retry past the fan-in may answer with another (runNodeLoop).
    if (ctx["hand_unproven"] && ctx["killed_hand"]) state.context["killed_hand"] = ctx["killed_hand"];
    if (ctx["station_stopped"] === branch.id) state.context["station_stopped"] = fanin?.id ?? node.id;
    // The branch's own report ends its node, which stops its hand (workflow_runs.stopStationHands).
    // Its words are what its node shows, as a station's outside a fan-out; a branch that waited out its slot failed.
    if (options.runId) {
      const result_preview = stationPreview(branch, ctx);
      await reportProgress(options, { current_node_id: node.id, node_id: branch.id, node_status: outcome === "failure" || outcome === NO_SLOT ? "failed" : "completed", outcome, session_id: ctx[`${branch.id}.session_id`], ...(result_preview ? { result_preview } : {}) });
    }
    state.visitCounts[branch.id] = (state.visitCounts[branch.id] || 0) + 1;
    state.completed.push(branch.id);
    state.context[`${branch.id}.outcome`] = outcome;
    if (outcome === "success") {
      state.context[finishedKey] = [state.context[finishedKey], branch.id].filter(Boolean).join(" ");
      checkpoint();
    }
    console.log(`  ${outcome === "success" ? c.green + "✓" : c.red + "✗"} ${branch.label}${c.reset}`);
    return { branch, outcome, error: ctx["last_error"] };
  }).finally(() => changes.ended(branch)))).finally(changes.end);
  // Only a fanout cut short reads them: a later visit is a new round, which runs every branch.
  for (const key of [finishedKey, `${node.id}.started_at`]) delete state.context[key];
  const failed = results.filter(r => r.outcome !== "success");
  if (fanin) {
    state.context[`${fanin.id}.output`] = results
      .map(r => `## ${r.branch.label}\n\n${state.context[`${r.branch.id}.output`] ?? ""}`)
      .join("\n\n")
      .slice(0, 12000);
    state.context[`${fanin.id}.fanout`] = node.id;
    state.context[`${fanin.id}.fanout_outcome`] = failed.length ? "failure" : "success";
    state.context[`${fanin.id}.fanout_failed`] = failed.map((r) => r.branch.id).join(" ");
    state.context[`${fanin.id}.fanout_started`] = startedAt;
    state.context[`${fanin.id}.findings`] = failed
      .map(r => `## ${r.branch.label}\n\n${failureExcerpt(branchWords(state.context[`${r.branch.id}.output`], r.error))}`).join("\n\n");
  }
  if (failed.length) {
    state.context["last_error"] = failed.map(r => `${r.branch.label}: ${r.error ?? "failed"}`).join("\n").slice(0, 2000);
    return "failure";
  }
  return "success";
}

async function executeHumanGate(
  node: WorkflowNode,
  graph: WorkflowGraph,
  context: Record<string, string>
): Promise<NodeOutcome> {
  const outEdges = graph.edges.filter(e => e.from === node.id);
  const choices = outEdges
    .filter(e => e.label)
    .map((e, i) => ({ key: gateEdgeKey(e.label!), label: e.label!, target: e.to }));

  if (choices.length === 0) {
    // No labeled choices, just wait for enter
    await waitForEnter(node.label);
    return "success";
  }

  console.log(`\n${c.bold}${c.magenta}  Human gate: ${node.label}${c.reset}`);
  for (const choice of choices) {
    console.log(`  ${c.bold}${choice.key}${c.reset} → ${choice.label.replace(/^\[.\]\s*/, "")}`);
  }

  // An answer that names no option is asked again: defaulting to the first
  // option would take a typo for "ship".
  for (;;) {
    const answerUpper = (await promptUser("  Your choice: ")).trim().toUpperCase();
    const match = choices.find(c => c.key.toUpperCase() === answerUpper);
    if (match) {
      context["human.gate.selected"] = match.key;
      context["human.gate.label"] = match.label;
      context["human.gate.target"] = match.target;
      return match.key.toLowerCase();
    }
    console.log(`  ${c.yellow}pick one of ${choices.map(ch => ch.key).join(", ")}${c.reset}`);
  }
}

// An edge out of a gate is an option (shared contracts/gateReply.ts parseGateEdgeLabel, which the server reads a run's
// pinned graph with too). The label keeps its key so the run's gate_choices mirror reads as before.
export { parseGateEdgeLabel };

export { gateDoc };

// The gate's question (the-line.md L4): the node's prompt, expanded with the
// same $vars a node prompt reads. The card itself is the presenting station's
// (`asker=`): a gate composes none, so it carries no document of its own.
// A card attribute names the change card (LE11) the gate decides on; a card
// that is missing or fails its contract leaves the gate asking without it.
export function gatePayload(node: WorkflowNode, graph: WorkflowGraph, context: Record<string, string>) {
  const card = node.card ? readGateCard(expandPromptVars(node.card, graph, context).trim()) : null;
  return {
    prompt: inRepo(node.prompt ? expandPromptVars(node.prompt, graph, context) : node.label, graph, context),
    ...(node.category ? { category: node.category } : {}),
    ...(graph.stack ? { stack: expandPromptVars(graph.stack, graph, context) } : {}),
    ...(card && "card" in card ? { card: card.card } : {}),
    ...(card && "proposal" in card ? { proposal: card.proposal } : {}),
    ...(card && "judge_fix" in card ? { judge_fix: card.judge_fix } : {}),
    // The presenting station the gate names, and its session when it ran: such a gate asks only the card it posted.
    // By full conversation id when it has one: a shared short id sent ct-86756's gate to another session, back to Build.
    ...(node.asker ? { asker: node.asker } : {}),
    ...(node.asker && (context[`${node.asker}.conversation_id`] || context[`${node.asker}.session_id`]) ? { asker_session_id: context[`${node.asker}.conversation_id`] || context[`${node.asker}.session_id`] } : {}),
    ...reaskSince(context), // what stopped the run since a gate was last answered, for a card asked again (ct-109650)
  };
}

/**
 * A card a run that merges a change asks names the repository it merges into, first: its session may sit in another
 * repository, and a person reads the card cold (a card about another repository's change read as this one's). A
 * question that already names the repository stands. Every gate's question goes through here (gatePayload, so a
 * segment's gate too, the change flow's CI-edit card among them).
 */
function inRepo(question: string, graph: Pick<WorkflowGraph, "nodes">, context: Record<string, string>): string {
  const repo = context["repo_name"];
  // A run lands a change when its graph has a station that lands one (the change flow's Merge, the line's and the
  // personal Ship's Ship, a land segment's Land), not an exit named so; a review, intent or check run takes a branch
  // too, and lands nothing.
  if (!repo || !landingIds(graph).length || !context["branch"] || new RegExp(`(^|[^\\w-])${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`, "i").test(question.split("\n")[0])) return question;
  return `In ${repo}: ${question}`;
}

const LANDING_STATIONS = new Set(["merge", "ship", "land"]);
const landingIds = (graph: Pick<WorkflowGraph, "nodes">) =>
  [...graph.nodes.values()].filter((n) => n.type !== "exit" && LANDING_STATIONS.has(n.id.split("__").pop() ?? "")).map((n) => n.id);

/** The repository a checkout is of, as its origin names it (owner/name's name), else its directory's name. */
function repoNameOf(cwd: string): string {
  const r = spawnSync("git", ["-C", cwd, "remote", "get-url", "origin"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
  const origin = r.status === 0 ? r.stdout.trim() : "";
  return origin.replace(/\.git$/, "").replace(/\/+$/, "").split(/[/:]/).pop() || path.basename(cwd);
}

// LE1.4 one live run per cause: a run the server could not register must not
// execute when it is bound to a cause (the refusal of a second live run, or
// any failure that would leave a cause-bound run invisible) or handed to the
// daemon. Only an unbound local run may carry on unregistered.
export function runRegistrationIsFatal(opts: { detach?: boolean; taskId?: string; planId?: string }): boolean {
  return !!(opts.detach || opts.taskId || opts.planId);
}

// A workflow push: the stored stations and routes (graphPayload.ts), with the
// graph's own attributes.
export function graphToPushPayload(graph: WorkflowGraph) {
  const nodes = graphNodesPayload(graph);
  const edges = graphEdgesPayload(graph);
  // The graph attribute stack (the-line.md L4: one decision stack per run)
  // travels with the push so a daemon run keeps it.
  return { nodes, edges, ...(graph.stack ? { stack: graph.stack } : {}), ...(graph.serves?.length ? { serves: graph.serves } : {}) };
}

async function executeRemoteHumanGate(
  node: WorkflowNode,
  graph: WorkflowGraph,
  context: Record<string, string>,
  options: RunOptions
): Promise<NodeOutcome> {
  const outEdges = graph.edges.filter(e => e.from === node.id);
  // The one reading of a gate's edges, which the server reads the run's pinned graph with too (convex pinnedGateChoices).
  const choices = gateEdgeChoices(graph.edges, node.id);
  const payload = gatePayload(node, graph, context);
  // A resumed run never asks again what its gate already asked: an answer
  // that came while nothing drove the run is taken as given, and a gate
  // still open is waited on, not posted twice (runResume.ts).
  const resumed = options.resumed?.gate?.node_id === node.id ? options.resumed.gate : null;
  if (options.resumed) options.resumed.gate = null;
  // Why nobody's answer can come, kept for the run's stop: without it a gate that could not ask ended the run as a
  // dead end ("no outgoing edge from land__card__decide (outcome failure)", ct-109011 on Dec 15) with its cause lost.
  delete context[gateErrorKey(node.id)];
  const failed = (why: string) => { context[gateErrorKey(node.id)] = why; };
  const ask = (asked: typeof choices) => resumed?.response ? Promise.resolve(resumed.response)
    : resumed?.open ? pollGate(options, failed)
    : reportGate(options, node.id, payload, asked, failed);

  console.log(`\n${c.bold}${c.magenta}  Human gate: ${node.label} (${resumed?.response ? "answered while the run was down" : "waiting for web response"})${c.reset}`);

  if (choices.length === 0) {
    const response = await ask([{ key: "ok", label: "Continue", target: "" }]);
    if (response === PRESENT_AGAIN) return presentAgain(node, graph, context, options);
    if (response && !resumed?.response) await continueFreshIfStale(graph, options, node);
    return response ? "success" : "failure";
  }

  let response = await ask(choices);
  if (response === PRESENT_AGAIN) return presentAgain(node, graph, context, options);
  if (!response) return "failure";
  if (!resumed?.response) await continueFreshIfStale(graph, options, node);
  // A question the presenting station answered is spent once the gate asks again.
  delete context["human.gate.question"];
  delete context["human.gate.no_card"];

  for (;;) {
    // The human's message is context for the next hand.
    context["human.message"] = ownWordsOf(response);

    // The key alone, or the key opening the reply (matchGateChoice). It reads the reply as sent, so a person's own
    // words behind the server's lead never match; past the match, every reader gets the words as written (ownWordsOf).
    const trimmed = response.trim();
    const match = matchGateChoice(trimmed, choices);
    const said = ownWordsOf(trimmed);

    if (match) {
      // Strip the key prefix from the message so the agent gets clean instructions
      const stripped = trimmed.replace(new RegExp(`^\\[?${match.key}\\]?[:\\s]*`, "i"), "").trim();
      // A bare key ("A") is the choice, not a note: nothing to hand on, and neither is the option's own label the card
      // hands back with its key ("S: Approve merge"), which a later brief read as the person's words.
      const plain = (t: string) => t.replace(/^\[.\]\s*/, "").replace(/[.!\s]+$/, "").toLowerCase();
      if (stripped && plain(stripped) !== plain(match.label)) context["human.message"] = stripped;
      else delete context["human.message"];
      context["human.gate.selected"] = match.key;
      context["human.gate.label"] = match.label;
      context["human.gate.target"] = match.target;
      console.log(`  ${c.green}✓ received: ${match.label}${c.reset}`);
      return match.key.toLowerCase();
    }

    // Free text names no option, so it never follows one ("can you explain
    // plainly" once landed a change through Ship). A graph that routes free
    // text says so with an unlabelled edge out of the gate.
    if (outEdges.some(e => !e.label)) {
      console.log(`  ${c.green}✓ received message (free-form)${c.reset}`);
      return "success";
    }
    // Otherwise it is a question back: the station that presents the decision
    // answers it and the gate asks again; a gate with no presenter asks again
    // itself, the question on top of its document.
    const answerer = node.asker || node.answerer;
    const asker = answerer ? graph.nodes.get(answerer) : undefined;
    if (asker) {
      context["human.gate.question"] = said;
      context["human.gate.target"] = asker.id;
      console.log(`  ${c.yellow}? question back to ${asker.label}${c.reset}`);
      return "success";
    }
    console.log(`  ${c.yellow}? a question, not a choice: asking again${c.reset}`);
    response = await reportGate(options, node.id, { ...payload, doc_md: `**You asked:** ${said}` }, choices, failed);
    if (!response) return "failure";
  }
}

// ─── Prompt building ──────────────────────────────────────

export { answersGate, buildNodePrompt, expandAgentPrompt, expandPromptVars, PRESENTER_BASE, presentsDecision, stationBrief } from "./nodePrompt";

// ─── Main runner ──────────────────────────────────────────

export interface RunOptions {
  /** The flow's slug as the run's row has it, which a restart the run names runs it by (refreezeWords). */
  flowSlug?: string;
  autoApprove?: boolean;
  dryRun?: boolean;
  goalOverride?: string;
  agentTimeout?: number;
  cwd?: string;
  runId?: string;
  /** The attempt of the run this runner drives (runResume.ts runAttempt), named in its claim on the run. */
  attempt?: number;
  convexSiteUrl?: string;
  apiToken?: string;
  taskId?: string;
  planId?: string;
  /** The session running the workflow; stamped as spawned_by on session nodes. */
  spawnerSession?: string;
  /** The run's own session (workflow_runs.primary_conversation_id): stations nest under it. */
  runSession?: string;
  /** Settle poll for session nodes (tests shorten it). */
  pollIntervalMs?: number;
  /** How often the run checks whether its subject can be parked (SUBJECT_PARK_MS; tests shorten it). */
  subjectParkMs?: number;
  /** How often a run waiting for a place at a capped station asks again (waitForStationPlace; tests shorten it). */
  stationPollMs?: number;
  /** How long a resumed run waits for the hand it left to be revived (REVIVE_GRACE_MS; tests shorten it). */
  reviveGraceMs?: number;
  /** How long a presenter sent back its brief has to come back (PRESENTER_GRACE_MS; tests shorten it). */
  presenterGraceMs?: number;
  /** How long a hand asked for its missing handoff has before a finished reading counts (HANDOFF_ASK_GRACE_MS; tests shorten it). */
  handoffAskGraceMs?: number;
  /** How long a hand with no daemon status stays quiet before it reads as finished (UnjudgedHand; tests shorten it). */
  unjudgedQuietMs?: number;
  /** How long a reviewer that left no verdict has to take the ask to finish (VERDICT_ASK_GRACE_MS; tests shorten it). */
  verdictAskGraceMs?: number;
  /** How often a subject station held on its task's wait reads the task again (subjectTurn.ts TASK_WAIT_READ_MS; tests shorten it). */ taskWaitReadMs?: number;
  /** Continue this run row from where it stands instead of from start (runResume.ts). */
  resume?: ResumeRow;
  /** The resume is the daemon's own, after its runner died: a station it must not run again fails (automaticResumeRefusal). */
  automaticResume?: boolean;
  /** Set by runWorkflow on a resume: the gate and the hand the node it resumes at left open, and why it fails instead of running, each taken once. */
  resumed?: Pick<ResumePoint, "node_id" | "gate" | "hands" | "finished" | "round_started"> & { refused?: string; /** When this attempt of the run began: a stop before it is the last one's. */ since?: number };
  /**
   * How this run continues in a fresh runner (the daemon's runner passes one
   * that hands off and exits; runResume.ts handOffRun). Given, a gate answered
   * after the graph's files or the runner's code changed on disk continues there.
   */
  continueFresh?: () => Promise<void>;
  /** Set by runWorkflow when continueFresh is given: what this runner loaded (runResume.ts runnerStamp). */
  loadedStamp?: string;
  /** The flow versions the run was pinned to when this runner loaded its graph (flowVersionsKey). */
  loadedFlowVersions?: string;
  /** The flow versions the run is pinned to now, or null when that cannot be read. */
  pinnedFlowVersions?: () => Promise<string | null>;
  /** Set when the server answers a report with the run already over (workflow_runs runOver): why it ended. */
  endedOnServer?: string;
}

/** The run ended on the server while this runner drove it (a person stopped it, its problem closed). */
class RunEndedOnServer extends Error {}

/**
 * A runner whose run is over starts no station after it. A cancel cannot reach a runner waiting out a hold or inside
 * a station's command, so the runner learns of it from the answer to its next report, and stops there: five runs
 * stopped at their holds on Nov 5 went on through Build and Present when the holds ended (ct-73543's two cards).
 */
function stopIfEnded(options: RunOptions): void {
  if (options.endedOnServer) throw new RunEndedOnServer(options.endedOnServer);
}

/** A station's script has no session of its own: the run's is in its environment, so a comment it posts signs as the
 *  run. Posted bare, a station's notice read as the words of the person whose token the host holds and was relayed
 *  into the task's working session as theirs (ct-100734, 295 relays in a week). */
function stationEnv(options: RunOptions): Record<string, string> {
  return options.runSession ? { [RUN_CONVERSATION_ENV]: options.runSession } : {};
}

const slotHolder = (node: WorkflowNode, options: RunOptions): string => `${node.label} of ${options.taskId ?? options.runId ?? "a local run"}`;

/**
 * What a command station watches while its script runs: whether a person stopped the run. A cancel from the web
 * reaches no runner inside a station, so the station's processes ran on to its timeout (25 hours for a parked wait).
 * Asked through poll-gate, which reads the run's status alone, not the whole row with its graph.
 */
function stationWatch(options: RunOptions): StationWatch {
  if (!options.runId || !options.convexSiteUrl || !options.apiToken) return {};
  const runId = options.runId;
  return {
    ended: async () => {
      const status = (await cliCall(options, "/cli/workflow-runs/poll-gate", { run_id: runId }))?.status;
      if (status !== "completed" && status !== "failed") return false;
      options.endedOnServer ??= `the run is ${status}`;
      return true;
    },
    // A station gone quiet is told on its run's task while it still runs. The run's row takes no note mid-station:
    // a second "running" report restarts the station's clock and posts it as started again (updateProgress).
    ...(options.taskId ? { silent: (note: string) => void runComment(options, "note", `${note}: ${runPageUrl(runId)}`) } : {}),
  };
}

/** A run's pinned flow versions as one comparable string. */
export function flowVersionsKey(versions: ReadonlyArray<{ version_id?: unknown }> | null | undefined): string {
  return (versions ?? []).map((v) => String(v.version_id ?? "")).join(",");
}

/**
 * Whether the run moved onto other flow versions since this runner loaded its
 * graph (a re-pin). Such a run goes on in a fresh runner before its next
 * station starts, so the station and the edges out of it are the version's: a
 * re-pin restarted only runners paused at a gate, and ct-61929's runner,
 * loaded before the Wallet station existed, sent a wallet verdict to a
 * founder's card twice (Oct 30).
 */
async function pinnedElsewhere(options: RunOptions): Promise<boolean> {
  if (!options.continueFresh || options.loadedFlowVersions === undefined || !options.pinnedFlowVersions) return false;
  const now = await options.pinnedFlowVersions().catch(() => null);
  return now !== null && now !== options.loadedFlowVersions;
}

// The task fields node prompts and edge conditions read. Loaded once at start
// and again after every node, so a handoff or a verdict written by a hand is
// visible to the next edge. A verdict older than `freshSince` reads as "none":
// a review round that ended without a verdict must not re-route on the last
// round's answer.
/**
 * A task's title and description as node prompts read them. Why: every value here is expanded into node prompts
 * through $vars and the `# Context` list, so it is escaped and capped as it enters the context rather than at each
 * of those sites (ct-49593). `task_source` names where the prose came from, in the fence an agent reads it in
 * (nodePrompt agentFacingContext): "task ct-N · imported from github acme/api#412".
 */
export function taskProseVars(task: any): { task_title: string; task_name: string; task_source: string; task_description: string } {
  return {
    task_title: inlineForeignText(task.title),
    // The task's generated short name ("Advisor matching"), empty until the naming pass reaches it.
    task_name: inlineForeignText(task.short_title || ""),
    task_source: foreignTaskSource(task),
    task_description: capForeignText(escapeForeignControlChars(task.description || ""), FOREIGN_TEXT_CAPS.descriptionChars),
  };
}

async function loadTaskContext(options: RunOptions, context: Record<string, string>, freshSince = 0): Promise<void> {
  if (!options.taskId) return;
  const task = await cliCall(options, "/cli/work/get", { short_id: options.taskId });
  if (!task) return;
  Object.assign(context, taskProseVars(task));
  const criteria: string[] = (task.acceptance_criteria?.length ? task.acceptance_criteria : (task.steps || []).map((s: any) => s.title))
    .map((c: string) => inlineForeignText(c));
  context["acceptance_criteria"] = criteria.join("\n- ");
  context["task_status"] = String(task.status || "");
  context["execution_status"] = String(task.execution_status || "");
  context["review_verdict"] = freshVerdict(task, freshSince);
  const note = task.review_verdict?.note ? escapeForeignControlChars(String(task.review_verdict.note)) : "";
  context["review_note"] = capForeignText(note, FOREIGN_TEXT_CAPS.descriptionChars);
  // The question and document are the decide gate's card, which a person reads
  // whole (like handoff_note), so they split from the uncapped note. The split
  // already makes the question one line; agents see review_body fenced.
  const card = splitReviewNote(note);
  // A note with no words still asks something the person can place.
  context["review_question"] = card.question.replace(/\s+/g, " ") || `Ship "${context["task_title"]}"?`;
  context["review_body"] = card.body;
  // One routable value for "how did the hand end": the execution status of a
  // handoff that placed the task in review, else none. A `changes` verdict
  // moves the task to in_progress without clearing execution_status, so
  // status = in_review is the freshness signal; a hand that ended without a
  // handoff (an inline question, a decision, a crash) reads as none and no
  // edge fires, which is the failure path.
  context["handoff"] = String(task.status || "") === "in_review" ? String(task.execution_status || "none") : "none";
  // What a hand that stopped (blocked, needs_context) said in its handoff: the
  // question the line's ask gate puts to a person, whole. Only a gate's doc
  // names it (no hand's prompt does), and a person answers what they can read
  // to its end, so it carries no prompt cap.
  context["handoff_note"] = context["handoff"] === "blocked" || context["handoff"] === "needs_context"
    ? escapeForeignControlChars(String(task.verification_evidence || ""))
    : "";
  // The ground node's fields (the-line-end-to-end.md LE5), which the line's
  // edges route on; empty until ground writes them.
  context["goal_ref"] = inlineForeignText(task.goal_ref || "");
  context["category"] = String(task.category || "");
  context["risk"] = String(task.risk || "");
  context["readiness"] = String(task.readiness || "");
  context["readiness_note"] = inlineForeignText(task.readiness_note || "");
  // Whose line this is, for the line's decision stack (LE11).
  context["assignee"] = inlineForeignText(task.assignee_info?.name || task.assignee || "unassigned");
}

// A cause remembers its attempts (line-workspace.md LW5): every run on a cause,
// in any graph, is handed what the earlier runs on it found, proposed, built
// and shipped, when each fix went live and whether the problem came back, as
// $cause_history. The server assembles it from codecast's own records with the
// derivation the web's timeline uses (lineWorkspace.causeHistoryForTask). Read
// once at start: nothing a run does mid-way is an earlier attempt.
export { NO_CAUSE_HISTORY };
const UNREAD_CAUSE_HISTORY = "The problem's earlier attempts could not be read for this run; `cast task history <task>` shows them.";
async function loadCauseHistory(options: RunOptions, context: Record<string, string>): Promise<void> {
  if (!options.taskId) return;
  const read = await cliCall(options, "/cli/work/history", { short_id: options.taskId, ...(options.runId ? { except_run_id: options.runId } : {}) });
  context["cause_history"] = !read ? UNREAD_CAUSE_HISTORY : read.brief ? escapeForeignControlChars(String(read.brief)) : NO_CAUSE_HISTORY;
}

// The plan fields node prompts and edge conditions read, refreshed after
// every node like the task's: `ready_tasks` counts the plan's tasks that can
// start now, so plan-autopilot's loop routes on the plan as it is.
async function loadPlanContext(options: RunOptions, context: Record<string, string>): Promise<void> {
  if (!options.planId) return;
  const plan = await cliCall(options, "/cli/plans/get", { short_id: options.planId });
  if (!plan) return;
  context["plan_title"] = inlineForeignText(plan.title);
  context["plan_goal"] = capForeignText(
    escapeForeignControlChars(plan.goal || ""),
    FOREIGN_TEXT_CAPS.descriptionChars,
  );
  context["plan_acceptance_criteria"] = (plan.acceptance_criteria || [])
    .map((c: string) => inlineForeignText(c)).join("\n- ");
  const { open, ready } = planReadiness<any>(plan.tasks || [], plan.graph_outside);
  context["ready_tasks"] = String(ready.length);
  context["open_tasks"] = String(open.length);
}

// One name per graph and task: the isolated hand's worktree (and branch) and
// the run's files directory share it, so a second visit or a later run on the
// same task finds the same worktree and the same files.
const slugPart = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export function runSlug(graph: WorkflowGraph, context: Record<string, string>, fallback: string): string {
  return `${slugPart(graph.name)}-${slugPart(context["task_id"] || `${fallback}-${Date.now().toString(36)}`)}`;
}

/**
 * `$run_dir` (line-profile.md LP4): the run's files (proof, reps, the card),
 * inside the repository's own git directory so nothing there is ever
 * committed, and known from the first node, so every station and every
 * project command names the same place. Outside a repository it lives under
 * the temp directory.
 */
export function lineRunDir(cwd: string, slug: string): string {
  return path.join(lineRunsRoot(cwd), slug);
}

// The repo's default branch, for prompts that diff a hand's branch against it.
/** `origin/<default branch>` when this checkout has that ref, else the local default branch. */
function defaultDiffBase(cwd: string, defaultBranch: string): string {
  const remote = `origin/${defaultBranch}`;
  return spawnSync("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", `refs/remotes/${remote}`], { stdio: "ignore" }).status === 0 ? remote : defaultBranch;
}

function detectDefaultBranch(cwd: string): string {
  try {
    const r = spawnSync("git", ["-C", cwd, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    const ref = r.status === 0 ? r.stdout.trim() : "";
    if (ref) return ref.replace(/^origin\//, "");
  } catch {}
  return "main";
}

// A station's name, fixed at spawn: the node and what it works on, so the row
// reads on its own ("Prove · ct-42") instead of a title drawn from the
// unattended preamble every station's prompt opens with. A station that
// presents a decision is the session a person talks the fix over with, and its
// title shows wherever they meet it (the inbox's decision card, the decision's
// chat, its page's bar): it carries the problem's short name, the way a person
// would say it, and the problem itself only until the task has one.
export function stationTitle(node: Pick<WorkflowNode, "id" | "label">, context: Record<string, string>, presents = false): string {
  const name = context["task_name"]?.trim();
  if (presents && name) return name;
  const problem = context["task_title"]?.replace(/\s+/g, " ").trim();
  if (presents && problem) return problem.length > 100 ? `${problem.slice(0, 99).trimEnd()}…` : problem;
  const subject = context["task_id"] || context["plan_id"] || context["goal"];
  const label = node.label || node.id;
  return subject ? `${label} · ${subject.slice(0, 80)}` : label;
}

// The failure path for a bound task (the-line.md L4). A hand that handed off
// blocked or needs_context already parked the task in review: keep it there.
// Retries exhausted parks it in review as blocked. Anything else (a killed
// hand, a hand that ended without a handoff) returns it to open. Either way
// a blocker comment says what happened; no card is posted for it.
async function returnTaskOnFailure(options: RunOptions, graph: WorkflowGraph, state: WorkflowRunState): Promise<void> {
  // A dry run validates the graph; it never moves or comments on the real task.
  if (!options.taskId || options.dryRun) return;
  // A problem closed while the run stood (merged into another, dropped by a person) ended the run, not the
  // other way round: its close stands and its closing note says why (ct-59242 and ct-59534 came back open).
  const closed = await cliCall(options, "/cli/work/get", { short_id: options.taskId });
  if (closed && (closed.status === "done" || closed.status === "dropped")) return;
  // A station's visit limit, or a way back to the session that ran out (subjectStation.sentBackWords).
  const exhausted = /max_visits|sent the change back \d+ times/.test(state.failReason || "");
  const parkedByHand = !!handedBack(state);
  // The card names the station's session, which a nested worker no longer
  // puts in the inbox on its own, so the blocker leads straight there.
  const card = taskStopCard(graph, state, options.taskId);
  // The whole output stays on the run: the comment carries what it comes to, and the way there.
  const output = options.runId ? `\n\nFull output: ${runPageUrl(options.runId)}` : "";
  let text = `${card.body ? `${card.summary}\n\n${card.body}` : card.summary}${output}`;
  // A stop the machine caused (no test database, a missing tool) says nothing about the change: the task keeps it
  // in review with a note, and the run's owner hears it (its subject session at the run's end, else the person),
  // never the task's followers as a blocker.
  const stoppedAt = state.context["stopped_at"] ? graph.nodes.get(state.context["stopped_at"]) : undefined;
  if (stoppedAt?.machine) {
    await cliCall(options, "/cli/work/update", { short_id: options.taskId, status: "in_review" });
    const why = (state.failReason ?? "").replace(/^Stopped:\s*/, "");
    // A flow that names who answers for its machinery hands the stop to that role as a task the problem waits on.
    let refused = "";
    const owned = graph.machine_owner
      ? await fileMachineStop((route, body) => cliCall(options, route, body, (said) => { refused = said; }), {
        owner: graph.machine_owner, flow: graph.name, flowLabel: graph.label, stopId: stoppedAt.id, stopLabel: stoppedAt.label || stoppedAt.id,
        why, taskId: options.taskId, projectPath: state.context["project_path"], workspace: closed?.workspace, ...(options.runId ? { runUrl: runPageUrl(options.runId) } : {}),
      })
      : null;
    await runComment(options, "note", `${why}${owned ? `\n\nFiled for ${graph.machine_owner} as ${owned}; this problem waits on it.` : graph.machine_owner ? `\n\nThe task for ${graph.machine_owner} could not be found or filed${refused ? ` (${refused})` : ""}, so nothing waits on it yet.` : ""}${output}`, { toOwner: !subjectOf(state.context) });
    return;
  }
  // A run that stopped on purpose (a stop exit), or any failure on a graph
  // that stops on failure, leaves its problem open with why and asks nobody.
  if (state.context["stopped_at"] || graph.on_failure === "stop") {
    const stopped = state.context["stopped_at"] ? `${state.failReason}${state.context[`${state.context["stopped_at"]}.from`] ?? ""}${output}` : text;
    await cliCall(options, "/cli/work/update", { short_id: options.taskId, status: "open" });
    await runComment(options, "blocker", stopped);
    return;
  }
  // A hand that handed off blocked already parked the task in review; a
  // station that only pinned blocked did not, so the run parks it.
  const stationBlocked = !!state.context["station_blocked"];
  if (!parkedByHand || stationBlocked) {
    await cliCall(options, "/cli/work/update", exhausted || stationBlocked
      ? { short_id: options.taskId, status: "in_review", execution_status: "blocked" }
      : { short_id: options.taskId, status: "open" });
  }
  // A run parked by hand or out of rounds asks nobody a canned question: the blocker says what happened, and the
  // session that owns the work settles it (presenter.md, "Whether to ask at all").
  await runComment(options, "blocker", text);
}

/** The run's page, where its every station's output is kept. */
function runPageUrl(runId: string): string {
  return `${webBaseUrl().replace(/\/+$/, "")}/workflows/runs/${runId}`;
}

/**
 * A comment the run posts on its task, in the run's own voice: through its primary session, so the task and every
 * notification name the run, never the person whose account runs it. `toOwner` is for the run's owner alone, not the
 * task's followers. A backend from before `to_owner` refuses the call whole; the note then posts plainly.
 */
async function runComment(options: RunOptions, type: "blocker" | "note", text: string, opts: { toOwner?: boolean } = {}): Promise<void> {
  const body = { short_id: options.taskId, comment_type: type, text, ...(options.runSession ? { conversation_id: options.runSession } : {}) };
  if (opts.toOwner && options.runSession && (await cliCall(options, "/cli/work/comment", { ...body, to_owner: true }))) return;
  await cliCall(options, "/cli/work/comment", body);
}

// ─── Goal gate check (runs when exit node is reached) ────
// Mirrors Fabro: iterates all completed node outcomes, returns first failed gate node id.
function checkGoalGates(
  graph: WorkflowGraph,
  nodeOutcomes: Record<string, NodeOutcome>
): string | null {
  for (const [nodeId, outcome] of Object.entries(nodeOutcomes)) {
    const node = graph.nodes.get(nodeId);
    if (node?.goal_gate && outcome !== "success") {
      return nodeId;
    }
  }
  return null;
}

// ─── retry_target resolution ──────────────────────────────
// Node-level takes priority over graph-level (matching Fabro's 4-level priority).
function getRetryTarget(nodeId: string, graph: WorkflowGraph): WorkflowNode | null {
  const node = graph.nodes.get(nodeId);
  const targetId = node?.retry_target;
  if (targetId && graph.nodes.has(targetId)) return graph.nodes.get(targetId)!;
  return null;
}

/** The node each unfinished run last reported, so a stopped runner can say where it stopped. */
const lastReportedNode = new Map<string, string>();

/**
 * A runner stopped by a signal (Ctrl-C, a kill) records its run as failed at
 * the node it was on, with why. Without this the run stays "running" for good:
 * every surface shows a run in build that nothing is building, and the cause
 * refuses a new run until it is forced.
 */
export async function reportRunStopped(options: RunOptions, signal: string): Promise<void> {
  const node = options.runId ? lastReportedNode.get(options.runId) : undefined;
  if (!node) return;
  await reportProgress(options, {
    current_node_id: node,
    node_id: node,
    node_status: "failed",
    run_status: "failed",
    fail_reason: `the runner was stopped (${signal}) at ${node}`,
  });
}

/**
 * A person's Ctrl-C stops the run: it is recorded failed where it stood. A
 * SIGTERM or SIGHUP is the machine going away under the runner (a shutdown,
 * a daemon restart, a closed pane), not a decision about the run, so the run
 * stays live and is resumed where it stood (runResume.ts).
 */
export function stopRunOnSignals(options: RunOptions): void {
  process.once("SIGINT", () => {
    void reportRunStopped(options, "SIGINT").finally(() => process.exit(130));
  });
  process.once("SIGTERM", () => process.exit(143));
  process.once("SIGHUP", () => process.exit(129));
}

async function reportProgress(options: RunOptions, payload: Record<string, any>): Promise<boolean> {
  if (!options.runId || !options.convexSiteUrl || !options.apiToken) return false;
  // A run that reported its end has nothing left to stop: forget it, so a late
  // signal cannot mark a finished run failed.
  const node = payload.current_node_id ?? payload.node_id;
  if (payload.run_status === "completed" || payload.run_status === "failed") lastReportedNode.delete(options.runId);
  else if (typeof node === "string") lastReportedNode.set(options.runId, node);
  const post = (p: Record<string, any>) => fetch(`${options.convexSiteUrl}/cli/workflow-runs/progress`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: options.apiToken, run_id: options.runId, ...p }),
  });
  try {
    let res = await post(payload);
    // A backend older than this CLI rejects the whole report for an arg it does not know: the enrichments go, the report stays.
    const extras = PROGRESS_ENRICHMENTS.filter((k) => k in payload);
    if (!res.ok && extras.length) res = await post(Object.fromEntries(Object.entries(payload).filter(([k]) => !extras.includes(k))));
    if (!res.ok) return false;
    const answer = await res.json().catch(() => null) as { ended?: { status: string; reason: string | null } } | null;
    if (answer?.ended) options.endedOnServer = answer.ended.reason || `the run is ${answer.ended.status}`;
    return true;
  } catch {}
  return false;
}

/**
 * A report about the runner itself (its machine, its graph), naming no station: a run resumed at a capped station
 * waits outside it for a place, and marking the station running here read every waiting run as inside it (Eval 6
 * and Prove 8 under caps of 4, 07:08 UTC Nov 5). A backend that still needs a node gets the station as before.
 */
async function reportRunner(options: RunOptions, nodeId: string, payload: Record<string, any>): Promise<void> {
  if (await reportProgress(options, { current_node_id: nodeId, ...payload })) return;
  await reportProgress(options, { current_node_id: nodeId, node_id: nodeId, node_status: "running", ...payload });
}
const PROGRESS_ENRICHMENTS = ["visits", "waiting_on_session", "free_visit"];

// A gate with a presenting station (`asker=`) decides on the card that station
// posted and asks no question of its own. With no card of it standing, nobody
// is asked, and the run goes back to the station to present one.
const PRESENT_AGAIN = "\0present again";

async function presentAgain(node: WorkflowNode, graph: WorkflowGraph, context: Record<string, string>, options: RunOptions): Promise<NodeOutcome> {
  const asker = node.asker ? graph.nodes.get(node.asker) : undefined;
  if (!asker) return "failure";
  // A card taken back failed the run's row on the server; the run goes on, so it reads as running again.
  if (options.runId && !options.dryRun) await reportProgress(options, { current_node_id: node.id, node_id: node.id, node_status: "completed", outcome: "success", run_status: "running" });
  context["human.gate.target"] = asker.id;
  // Nobody answered, so this is no new attempt: the station's visits keep counting.
  context["human.gate.no_card"] = node.label;
  // What the station is told sent the run back, beside the note its brief carries (nodePrompt.ts): a "Decide:" with
  // nothing after it said nothing of where the card had gone (ct-92392, Nov 16).
  recordNodeOutput(context, node.id, "no open decision of yours stands here, so nobody has been asked.");
  console.log(`  ${c.yellow}no card from ${asker.label} stands at ${node.label}: back to ${asker.label}${c.reset}`);
  return "success";
}

async function reportGate(
  options: RunOptions,
  nodeId: string,
  payload: ReturnType<typeof gatePayload> & { doc_md?: string },
  choices: Array<{ key: string; label: string; description?: string; target: string }>,
  failed: (why: string) => void = () => {},
): Promise<string | null> {
  if (!options.runId || !options.convexSiteUrl || !options.apiToken) return null;
  try {
    const resp = await fetch(`${options.convexSiteUrl}/cli/workflow-runs/gate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: options.apiToken,
        run_id: options.runId,
        node_id: nodeId,
        ...payload,
        choices,
      }),
    });
    const asked = await resp.json().catch(() => null) as { error?: string; present_again?: boolean } | null;
    if (asked?.error && payload.reask_since && /reask_since/.test(asked.error)) return reportGate(options, nodeId, withoutReask(payload), choices, failed); // a backend from before it
    if (asked?.present_again) return PRESENT_AGAIN;
    // Nobody was asked: stop here so the failure path says why, rather than
    // wait on an answer that cannot come.
    if (asked?.error) {
      console.log(`  ${c.red}gate not asked${c.reset}: ${asked.error}`);
      failed(`The gate asked nobody: ${asked.error}`);
      return null;
    }
  } catch (err) {
    failed(`The gate could not be posted: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  return pollGate(options, failed);
}

/** Where a gate that could not ask keeps why, for the run's stop. */
export const gateErrorKey = (nodeId: string) => `${nodeId}.gate_error`;

/**
 * A gate was answered: when the graph's files or the runner's code changed
 * since this runner loaded them, the run continues in a fresh runner, which
 * resumes at this gate with the answer the row holds and the stations as they
 * are on disk now. Nothing is reported first, so the row still shows the answer.
 */
async function continueFreshIfStale(graph: WorkflowGraph, options: RunOptions, node: WorkflowNode): Promise<void> {
  if (!options.continueFresh || options.loadedStamp === undefined) return;
  if (runnerStamp(graph) === options.loadedStamp) return;
  console.log(`${c.dim}  ${node.label} answered; the graph or the runner changed since this runner started: continuing in a fresh runner${c.reset}`);
  await options.continueFresh();
}

// A hand's first minutes are when it fails to start or answers at once, so the
// station reads its session every 10 s then; a hand that has worked longer is
// read every 30 s. Each read is a backend call, and 200 line runs read every
// 10 s for an hour were prod's largest single cost on 2026-11-10 (51k an hour).
export const HAND_POLL_FAST_MS = 10_000;
export const HAND_POLL_SLOW_MS = 30_000;
export const HAND_POLL_FAST_WINDOW_MS = 3 * 60_000;
export function handPollIntervalMs(workedMs: number, override?: number): number {
  if (override !== undefined) return override;
  return workedMs < HAND_POLL_FAST_WINDOW_MS ? HAND_POLL_FAST_MS : HAND_POLL_SLOW_MS;
}

// An answer that comes while the person is still at the card is picked up at
// once; a gate that has waited longer is waiting on someone who walked away,
// and a few seconds more cost nothing. Polling every 3s for days made paused
// runs 7.9 backend calls a second (ct-56547).
export const GATE_POLL_FAST_MS = 3000;
export const GATE_POLL_SLOW_MS = 15_000;
export const GATE_POLL_FAST_WINDOW_MS = 2 * 60_000;
export function gatePollIntervalMs(waitedMs: number, override?: number): number {
  if (override !== undefined) return override;
  return waitedMs < GATE_POLL_FAST_WINDOW_MS ? GATE_POLL_FAST_MS : GATE_POLL_SLOW_MS;
}

/** Wait on the run's open gate: its answer, or null when the run stops waiting. */
// A gate waits on a person for as long as they take: hours, or days. It ends
// only with an answer or when the run leaves "paused" (withdrawn, cancelled);
// a clock ending the wait would read as an answer nobody gave.
async function pollGate(options: RunOptions, failed: (why: string) => void = () => {}): Promise<string | null> {
  if (!options.runId || !options.convexSiteUrl || !options.apiToken) return null;
  const startedAt = Date.now();
  for (;;) {
    await new Promise(r => setTimeout(r, gatePollIntervalMs(Date.now() - startedAt, options.pollIntervalMs)));
    try {
      const resp = await fetch(`${options.convexSiteUrl}/cli/workflow-runs/poll-gate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ api_token: options.apiToken, run_id: options.runId }),
      });
      const data = await resp.json() as { status?: string; gate_response?: string | null; gate_answer?: string | null; present_again?: boolean };
      if (data.gate_response) return withOptionWords(data.gate_response, data.gate_answer);
      // The card was taken back (`cast decide cancel`): it asks for a card in its place, not an end.
      if (resp.ok && data.present_again) return PRESENT_AGAIN;
      // Only the run's own status ends the wait. A refused or errored poll (an
      // overloaded backend answers {error} with no status) is a poll that
      // failed, not a gate taken back: four trial gates died that way at once.
      if (resp.ok && typeof data.status === "string" && data.status !== "paused") {
        failed(`The run left the gate before anyone answered: the run is ${data.status}, not paused at it`);
        return null;
      }
    } catch {}
  }
}

// Library entry point — returns the run's terminal outcome instead of touching
// process exit state. Setting process.exitCode here poisoned every consumer
// process that legitimately drives a workflow to failure: the test suite's
// failure-routing tests passed 100% yet bun exited 1 (0 fail), which tripped
// the CLI deploy gate. The CLI command wrappers translate the outcome to an
// exit code at the process boundary (src/index.ts).
export type WorkflowRunOutcome = "completed" | "failed" | "invalid";

export async function runWorkflow(graph: WorkflowGraph, options: RunOptions = {}): Promise<WorkflowRunOutcome> {
  const cwd = options.cwd || process.cwd();
  // What the repository's default branch says before anything runs (its ship mode), read only for a flow whose start
  // routes on it: a start it decides runs, and shows, only its own path. A resumed run keeps the start it took and the
  // facts it saved, and never reads them again: a main that says otherwise now cannot move it or pick its commands.
  let facts: Record<string, string> = {};
  try {
    if (!options.resume) facts = factsFor(graph, cwd);
    graph = runGraph(graph, facts, options.resume ? { resumeAt: options.resume.current_node_id } : {});
  } catch (err) {
    if (!(err instanceof StartFactsError)) throw err;
    console.error(`${c.red}✗ ${err.message}${c.reset}`);
    const start = [...graph.nodes.values()].find((n) => n.type === "start");
    if (options.runId && !options.dryRun && start) await reportProgress(options, profileFailure(start.id, err.message));
    return "invalid";
  }

  if (options.goalOverride) {
    graph.goal = options.goalOverride;
  }

  const { validateWorkflow, graphHash, graphNodeHashes, emptySlots } = await import("./parser");
  // A backbone runs only once a flow that extends it fills every slot.
  const errors = [...validateWorkflow(graph), ...emptySlots(graph).map((s) => `Slot '${s.id}' is empty (${s.does}): fill it from a flow that extends this one, with subgraph ${s.id} { ... }`)];
  if (errors.length > 0) {
    console.error(`${c.red}Workflow validation errors:${c.reset}`);
    errors.forEach(e => console.error(`  ${c.red}✗ ${e}${c.reset}`));
    const start = [...graph.nodes.values()].find((n) => n.type === "start");
    if (options.runId && !options.dryRun) await reportProgress(options, invalidGraphFailure(start?.id ?? "start", errors));
    return "invalid";
  }

  const startNode = [...graph.nodes.values()].find(n => n.type === "start")!;

  const initialContext: Record<string, string> = {};
  initialContext["project_path"] = cwd;
  Object.assign(initialContext, facts);
  initialContext["default_branch"] = detectDefaultBranch(cwd);
  // What the run's messages are signed with when it has no session of its own (sendToSubject).
  initialContext["flow_label"] = graph.label || graph.name;
  // The repository the run merges into, which its cards name (gatePayload).
  initialContext["repo_name"] = repoNameOf(cwd);
  // Where a reviewer's diff starts ($diff_base...$branch): the default branch as the remote has it (a local one can
  // lag), unless the run's change says where it was cut.
  initialContext["diff_base"] = defaultDiffBase(cwd, initialContext["default_branch"]);
  // The run's own id, for a node that reports to the server about this run
  // (the line's merge step, the-line.md L12). Empty on a run with no row.
  initialContext["run_id"] = options.runId ?? "";
  // The day the run started (local), so a graph stack can group one day's
  // gates (the-line-end-to-end.md LE11: "Line · <role> · <date>").
  const today = new Date();
  initialContext["run_date"] = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const hash = graphHash(graph);

  if (options.taskId) {
    initialContext["task_id"] = options.taskId;
    await loadTaskContext(options, initialContext);
    await loadCauseHistory(options, initialContext);
  }

  if (options.planId) {
    initialContext["plan_id"] = options.planId;
    await loadPlanContext(options, initialContext);
  }

  // A malformed profile stops the run before anything runs, rather than standing in defaults.
  const profile = currentLineVars(cwd);
  if (profile instanceof LineProfileError) {
    console.error(`${c.red}✗ ${profile.message}${c.reset}`);
    if (options.runId && !options.dryRun) await reportProgress(options, profileFailure(startNode.id, profile.message));
    return "invalid";
  }
  Object.assign(initialContext, profile);
  pinDirectCommands(initialContext);
  // A run with no cause keeps its files under its own id, so a resume finds them.
  initialContext["run_dir"] = lineRunDir(cwd, !initialContext["task_id"] && options.runId ? `${slugPart(graph.name)}-${slugPart(options.runId)}` : runSlug(graph, initialContext, "run"));
  // A change frozen for this run (flows.md FL4) waits on its own branch and worktree: every station starts on it.
  Object.assign(initialContext, frozenChangeContext(initialContext["run_dir"], cwd));

  if (options.continueFresh) options.loadedStamp = runnerStamp(graph);
  // One runner per run: a resume never drives a run a live runner holds.
  const claim = options.runId && !options.dryRun ? claimRun(options.runId, options.attempt) : null;
  if (claim && "heldBy" in claim) {
    console.error(`${c.yellow}Run ${options.runId} is already driven by pid ${claim.heldBy} on this machine${c.reset}`);
    return "invalid";
  }
  // The session the change came from is parked while the run goes on without it (subjectPark.ts).
  // A checkout's change parks nobody: its subject is the session that ran it, and its writers are others' sessions.
  const subject = options.dryRun || checkoutChangeOf(initialContext["run_dir"]) ? null : subjectOf(initialContext);
  const parker = subject
    ? startSubjectParker((route, body) => cliCall(options, route, body), subject, options.subjectParkMs ?? SUBJECT_PARK_MS, (line) => console.log(`${c.dim}  ${line}${c.reset}`))
    : undefined;
  // The run's state as driveRun leaves it, so its end can release the worktree it made.
  const ran: { state?: WorkflowRunState } = {};
  try {
    return await driveRun(graph, options, cwd, initialContext, startNode, hash, graphNodeHashes, parker, ran);
  } catch (err) {
    if (!(err instanceof RunEndedOnServer)) throw err;
    // Nothing is reported: the run's end, its task and its hands were settled when it ended.
    console.log(`\n${c.bold}${c.yellow}━━━ The run is over on the server (${err.message}): this runner stops ━━━${c.reset}`);
    return "failed";
  } finally {
    await parker?.stop();
    // A run that ended mid-station (on the server, or by a throw) leaves no browser behind either,
    // and a preview the run brought up and no Ship freed goes with it.
    if (!options.dryRun) { await stopRunBrowser(cwd, ran.state?.context ?? initialContext); if (ran.state) await freeRunPreview(cwd, ran.state.context); }
    claim?.release();
    // Whatever ended the run (it completed, failed, or was cancelled on the server), its
    // worktree goes once main holds all of it; its branch stays (runWorktree.ts).
    if (ran.state && !options.dryRun) await releaseEndedRunTree(cwd, ran.state.context);
  }
}

/** The run's own machine settles a run whose station today's flow no longer has (goneStation.ts). */
async function replaceGoneRun(options: RunOptions, row: ResumeRow, graph: WorkflowGraph, cwd: string, initialContext: Record<string, string>): Promise<void> {
  const runId = options.runId!;
  const context = { ...readCheckpoint(initialContext["run_dir"], runId)?.context, ...initialContext };
  const session = row.no_subject ? undefined : subjectOf(context)?.conversationId ?? options.spawnerSession;
  const { settleGoneStation } = await import("./goneStation.js");
  await settleGoneStation({ runId, row, graph, flow: options.flowSlug ?? graph.name, taskId: options.taskId, branch: context["branch"], session, projectPath: cwd, runUrl: runPageUrl(runId) }, {
    call: (route, body) => cliCall(options, route, body),
    end: async (fail_reason) => (await reportProgress(options, { current_node_id: row.current_node_id || "start", run_status: "failed", fail_reason })) && !options.endedOnServer,
    answer: async () => { const said = await pollGate(options); return said === PRESENT_AGAIN ? "" : said; },
    comment: (type, text) => runComment(options, type, text),
    tell: async (to, text) => void (await sendToSubject(options, context, { conversationId: to, shortId: to.slice(0, 7) }, text, `${runId}.gone`, false)),
    start: async (args) => (await import("../flowAcquire.js")).acquireWithin(args, cwd, { waitMs: 30 * 60_000, env: { ...process.env, ...(session ? { CODECAST_SESSION_ID: session } : {}) } }),
  });
}

// How often a run looks at its subject to park it: a long station (Deploy waits up to a week) keeps looking.
const SUBJECT_PARK_MS = 60_000;

async function driveRun(
  graph: WorkflowGraph,
  options: RunOptions,
  cwd: string,
  initialContext: Record<string, string>,
  startNode: WorkflowNode,
  hash: string,
  graphNodeHashes: (g: WorkflowGraph) => Array<{ id: string; h: string }>,
  parker?: SubjectParker,
  ran: { state?: WorkflowRunState } = {},
): Promise<WorkflowRunOutcome> {
  // Where a resumed run continues: its checkpoint on this machine, else what the row holds.
  const resumeAt = options.resume && options.runId
    ? resumePoint(graph, options.resume, readCheckpoint(initialContext["run_dir"], options.runId))
    : null;
  if (options.resume && !resumeAt) {
    console.error(`${c.red}✗ cannot resume: the run stands at ${options.resume.current_node_id ?? "no node"}, which this graph does not have${c.reset}`);
    if (options.runId && !options.dryRun && options.resume.runner_device === deviceId()) await replaceGoneRun(options, options.resume, graph, cwd, initialContext);
    return "invalid";
  }

  // Expand $variables in the graph goal
  if (graph.goal) {
    graph.goal = graph.goal.replace(/\$(\w+)/g, (_, key) => initialContext[key] || `$${key}`);
  }
  // A script reads the goal as $goal too, the way a prompt does: a graph run
  // with no task names its subject there (judge-review.cast, LL11).
  if (graph.goal && initialContext["goal"] === undefined) initialContext["goal"] = graph.goal;

  const state: WorkflowRunState = {
    currentNodeId: startNode.id,
    visitCounts: {},
    context: initialContext,
    completed: [],
    failed: false,
  };
  ran.state = state;

  // Per-run outcome record for goal gate checking (all completed nodes)
  const nodeOutcomes: Record<string, NodeOutcome> = {};

  if (resumeAt) {
    // What the run learned before stays; what every run reads fresh (the
    // task, the profile, the run's ids) is read again.
    state.context = { ...resumeAt.context, ...initialContext };
    // The working tree's profile came in above: a direct run checks and lands with the commands its facts saved.
    pinDirectCommands(state.context);
    if (!holdsItsFacts(graph, state.context)) {
      const why = "this run went its way on facts its checkpoint held, and this machine has no checkpoint of it";
      console.error(`${c.red}✗ cannot resume: ${why}${c.reset}`);
      const refused = resumeRefused({ ...options.resume!, current_node_id: resumeAt.node_id }, deviceId(), why);
      if (options.runId && !options.dryRun && refused) await reportProgress(options, refused);
      return "invalid";
    }
    state.visitCounts = resumeAt.visit_counts;
    for (const [id, n] of Object.entries(state.visitCounts)) state.context[`${id}.visits`] = String(n);
    state.completed = resumeAt.completed;
    state.currentNodeId = resumeAt.node_id;
    Object.assign(nodeOutcomes, resumeAt.node_outcomes);
    // A row-built resume has no context of its own: the shared worktree is
    // named for the cause, so a station past an isolated one finds it again.
    const isolated = state.completed.map((id) => graph.nodes.get(id)).find((n) => n?.isolated);
    if (isolated && !state.context["worktree"]) {
      state.context["worktree"] = runSlug(graph, state.context, isolated.id);
      state.context["branch"] = `codecast/${state.context["worktree"]}`;
    }
    // A run waiting days at its card can lose its checkout; its branch puts it back, if what it runs first uses it.
    const first = [graph.nodes.get(resumeAt.node_id), ...refreshedOnResume(graph, state.completed)];
    if (!options.dryRun && first.some((n) => n && usesRunTree(n, graph))) await restoreRunTree(cwd, state.context);
    options.resumed = { node_id: resumeAt.node_id, gate: resumeAt.gate, hands: resumeAt.hands, finished: resumeAt.finished, round_started: resumeAt.round_started, since: options.resume!.visits_reset_at ?? undefined, refused: (options.automaticResume && automaticResumeRefusal(options.flowSlug, resumeAt.node_id)) || undefined };
    console.log(`${c.dim}Resuming at ${graph.nodes.get(resumeAt.node_id)?.label ?? resumeAt.node_id} (state from the ${resumeAt.from})${c.reset}`);
    // The line's own text is read as it is now (line-versions.md LV4).
    for (const node of refreshedOnResume(graph, state.completed)) await executeCommand(node, state.context, cwd, {}, stationEnv(options));
  }

  // A person who brought the subject back keeps it, across a resume too: the parker reads that off the run's context.
  parker?.bind(state.context);

  // The machine driving the run, so the run is resumed there when its runner
  // dies (runResume.ts). Its own report: a server without the arg rejects it.
  if (options.runId && !options.dryRun) await reportRunner(options, state.currentNodeId, { runner_device: deviceId(), ...(state.context["branch"] ? { branch: state.context["branch"] } : {}) });
  if (options.runId && !options.dryRun && subjectOf(state.context)) await reportRunner(options, state.currentNodeId, { subject_conversation_id: subjectOf(state.context)!.conversationId });

  if (options.runId && !resumeAt) {
    await reportProgress(options, {
      current_node_id: startNode.id,
      node_id: startNode.id,
      node_status: "running",
      run_status: "running",
    });
  }
  // The graph the run is on now, on a start or a resume that read a newer
  // one (line-versions.md LV4). Its own report: a server without the
  // graph_hash arg rejects the whole call, and the run must still read as
  // running there.
  if (options.runId && !options.dryRun) await reportRunner(options, state.currentNodeId, { graph_hash: hash, graph_nodes: graphNodeHashes(graph) });

  console.log(`\n${c.bold}${c.cyan}━━━ Workflow: ${graph.name} ━━━${c.reset}`);
  if (graph.goal) console.log(`${c.dim}Goal: ${graph.goal}${c.reset}`);
  console.log();

  let current: WorkflowNode = await runNodeLoop(resumeAt ? graph.nodes.get(resumeAt.node_id)! : startNode, graph, state, nodeOutcomes, cwd, options, parker);

  // An exit with `stop` ends the run on purpose, in the graph's own words for why.
  if (current.type === "exit" && current.stop && !state.failed) {
    const why = sessionEndWords(expandPromptVars(current.stop, graph, state.context)).trim().replace(/\s+/g, " ");
    state.failed = true;
    state.failReason = `Stopped: ${(why || current.label).slice(0, 1000)}`;
    state.context["stopped_at"] = current.id;
  }

  // ── Stage 6: Exit node reached — check goal gates ─────────────────────────
  // Fabro: goal gates are only checked when reaching the exit node.
  // Any goal_gate node whose outcome is not "success" triggers retry_target on that node.
  if (current.type === "exit" && !state.failed) {
    const failedGateId = checkGoalGates(graph, nodeOutcomes);
    if (failedGateId) {
      const failedGate = graph.nodes.get(failedGateId)!;
      const retryNode = getRetryTarget(failedGateId, graph);
      if (retryNode) {
        console.log(`\n${c.yellow}  goal gate '${failedGate.label}' failed → retry_target '${retryNode.label}'${c.reset}\n`);
        // Re-enter the loop from the retry target. The initial run_status
        // "running" seed is NOT re-emitted here — it fires once per run.
        current = await runNodeLoop(retryNode, graph, state, nodeOutcomes, cwd, options, parker);

        // Re-check goal gates after retry loop
        if (current.type === "exit") {
          const failedGate2 = checkGoalGates(graph, nodeOutcomes);
          if (failedGate2) {
            state.failed = true;
            state.failReason = `goal_gate failed on ${failedGate2} after retry`;
          }
        }
      } else {
        state.failed = true;
        state.failReason = `goal_gate failed on ${failedGateId} (no retry_target)`;
      }
    }
  }

  if (current.type === "exit" && !state.failed) {
    console.log(`\n${c.bold}${c.green}━━━ ${completeBanner(lastSaid(graph, state.completed, state.context))} ━━━${c.reset}`);
    console.log(`${c.dim}Nodes: ${state.completed.join(" → ")}${c.reset}`);
    // A reject verdict ends the run but not the task: it stays open with the reviewer's note as a blocker, and no
    // card is posted (the-line.md L4): the session that owns the work settles what comes next.
    if (options.taskId && state.context["review_verdict"] === "reject") {
      const note = state.context["review_note"] ? `\n\nReviewer note:\n${state.context["review_note"]}` : "";
      await runComment(options, "blocker", `Review rejected; task left open.${note}`);
    }
    await parker?.stop();
    const kept = subjectKept(graph, state.completed, current);
    if (kept) console.log(`${c.dim}  the session the change came from stays: the run ended at ${current.label}${kept === current ? "" : `, past ${kept.label}`}, which leaves something for a person${c.reset}`);
    const retired = kept ? null : await retireSubject(options, state.context, cwd);
    if (options.runId) {
      await reportProgress(options, {
        current_node_id: current.id,
        node_id: current.id,
        node_status: "completed",
        run_status: "completed",
        ...(retired ? { result_preview: retired } : {}),
      });
    }

    // A retired subject is not told, nor one already stopped: the send would revive it just to read that the run is
    // over. A failed run's end message (below) revives it on purpose, so the failure reaches someone.
    if (!retired) await tellSubject(options, state.context, runEndMessage(graph, { taskId: options.taskId, endLabel: current.label, failed: false, lastOutput: lastSaid(graph, state.completed, state.context) }), { key: "end", unless: (row) => !!row?.is_killed });

    // Log completion to bound plan
    if (options.planId && options.apiToken && options.convexSiteUrl && !options.dryRun) {
      try {
        await fetch(`${options.convexSiteUrl}/cli/plans/log`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            api_token: options.apiToken,
            short_id: options.planId,
            entry: `Workflow "${graph.name}" completed: ${state.completed.join(" → ")}`,
          }),
        });
      } catch {}
    }
  } else if (state.failed) {
    const diskFull = options.dryRun ? null : diskFullFailReason(options.cwd ?? process.cwd(), `${state.failReason ?? ""}\n${state.context["last_error"] ?? ""}`.trim(), options.taskId);
    if (diskFull) state.failReason = diskFull.slice(0, 2000); // the run failed, not the problem: the host holds line runs, the problem requeues
    console.log(`\n${c.bold}${c.red}━━━ Workflow failed: ${state.failReason} ━━━${c.reset}`);
    // The run is reported over first: that stops its hands. The blocker
    // comment that follows goes to the session that owns the task, which is
    // often the hand itself, and a hand still reading as working is woken by
    // it: ct-59998's dead Implement hand was resumed by its own run's failure
    // comment three seconds after the run ended, and kept working the task
    // with no run waiting on it (2026-10-16).
    if (options.runId) {
      await reportProgress(options, {
        current_node_id: current.id,
        node_id: current.id,
        node_status: "failed",
        run_status: "failed",
        fail_reason: state.failReason,
      });
    }
    const requeued = diskFull && options.taskId ? await requeueAfterDiskFull((route, body) => cliCall(options, route, body), options.taskId) : null;
    if (requeued) console.log(requeued.text);
    if (!requeued?.queued) await returnTaskOnFailure(options, graph, state); // a refused requeue (a trial's) fails as usual
    // Landed is git's to say (changeLanded), never a station's name: onefix's `shipped` is its card's Ship answer (ct-97798).
    const landed = !options.dryRun && await (await import("./awaitDeploy.js")).changeLanded(cwd, landingIds(graph), state.context);
    const rounds = /^max_visits=/.test(state.failReason ?? "") ? roundsOut(graph, state) : null; // out of rounds: name what sent the last one back
    await parker?.stop();
    await tellSubject(options, state.context, runEndMessage(graph, { taskId: options.taskId, endLabel: current.label, failed: true, failReason: rounds ? `it ${rounds.ran}` : state.failReason, detail: rounds?.detail, landed, whole: !!current.whole_stop }), { key: "end" });
    return "failed";
  }
  return "completed";
}

// The repo's line profile (line-profile.md LP2), every value as $line.<key>, so a
// shipped template names no path or tool of its own. Read at a run's start and
// again before every station: a run started (or checkpointed) before the profile
// changed would otherwise run the old commands through every wait and resume.
function currentLineVars(cwd: string): Record<string, string> | LineProfileError {
  try {
    return lineProfileVars(loadLineProfile(cwd).profile);
  } catch (err) {
    if (err instanceof LineProfileError) return err;
    throw err;
  }
}

// Core node-execution loop, shared by the initial pass and goal-gate retries.
// Runs from startNode until an exit node or a dead end, mutating state and
// nodeOutcomes, and returns the terminal node.
async function runNodeLoop(
  startNode: WorkflowNode,
  graph: WorkflowGraph,
  state: WorkflowRunState,
  nodeOutcomes: Record<string, NodeOutcome>,
  cwd: string,
  options: RunOptions,
  parker?: SubjectParker,
): Promise<WorkflowNode> {
  let current: WorkflowNode = startNode;

  while (current.type !== "exit") {
    if (await pinnedElsewhere(options)) {
      console.log(`${c.dim}  The run moved onto a newer flow version: ${current.label} starts in a fresh runner on it${c.reset}`);
      await options.continueFresh!();
    }
    // ── Stage 1: Increment visit count, enforce max_visits ───────────────────
    // Fabro: checked first, before anything else. Exceeding limit = hard abort.
    // Within an attempt visit counts are never reset (even after retry_target jumps); a gate's answer starts the next.
    state.currentNodeId = current.id;
    // A round sent back only because main moved under the change (a clash) is not the station failing: up to its
    // max_free_visits such rounds spend none of its visits (a person's answer starts the count again, clearVisits). Ten runs ran out of Build visits on clashes alone after the
    // Nov 5 lift, each Eval finding that main had moved again while the run rebuilt and waited. An entry along a free
    // edge is free even as the node's first visit since a gate cleared the counts: the line's first red-CI round after
    // a Ship answer spent a Build visit, so its budget depended on which kind of round came first.
    const freeUsed = Number(state.context[`${current.id}.free.visits`] || 0);
    const free = state.context[`${current.id}.free_visit`] === "1" && freeUsed < (current.max_free_visits ?? 0);
    delete state.context[`${current.id}.free_visit`];
    if (free) state.context[`${current.id}.free.visits`] = String(freeUsed + 1);
    const visits = (state.visitCounts[current.id] || 0) + (free ? 0 : 1);
    state.visitCounts[current.id] = visits;
    // Edges may route on how often a station has run (`build.visits >= 3`).
    state.context[`${current.id}.visits`] = String(visits);
    // A station's own id as the graph runs it (a segment's station is `<node>__<id>`), for a script that reports on itself.
    state.context["station_id"] = current.id;

    if (current.max_visits !== undefined && visits > current.max_visits) {
      console.log(`\n${c.red}${c.bold}  ✗ max_visits=${current.max_visits} exceeded on '${current.label}' — aborting${c.reset}`);
      state.failed = true;
      // A way back to the session that ran out says so in words, like every other stop of the run.
      state.failReason = current.backend === "subject"
        ? `Stopped: ${sentBackWords(state.context["stop_stage"] || current.label, current.max_visits)}`
        : `max_visits=${current.max_visits} exceeded on ${current.id}`;
      break;
    }

    // A run that waited days at a card runs the commands the profile names now, and nothing once its checkout is gone.
    const profile = currentLineVars(cwd), gone = options.dryRun ? null : checkoutGone(cwd);
    if (gone || profile instanceof LineProfileError) {
      state.failed = true;
      state.failReason = gone ? `${gone}, so the run stopped at ${current.label}` : profileFailure(current.id, (profile as LineProfileError).message).fail_reason;
      break;
    }
    Object.assign(state.context, profile);
    pinDirectCommands(state.context);

    // ── Stage 2: Print node header ────────────────────────────────────────────
    const icon = nodeIcon(current);
    console.log(`${c.bold}${icon} ${current.label}${c.reset}${visits > 1 ? c.dim + ` (visit ${visits})` + c.reset : ""}`);

    // A station that takes only so many of the team's runs at once (the line profile's caps.stations): the run
    // waits outside it for a place, and the station's clock starts once the place is the run's.
    const stationCap = Number(state.context[`line.caps.stations.${current.id}`] || 0);
    if (stationCap > 0 && options.runId && !options.dryRun) await waitForStationPlace(current, stationCap, options);
    // A runner alive through days at a hold loses its checkout as a parked one does (ct-68695); only a station that uses the tree puts it back, once it holds its place (a run at Queue holds none), and a branch a newer run took stops the run.
    const taken = !options.dryRun && usesRunTree(current, graph) ? await restoreRunTree(cwd, state.context) : null;
    if (taken) { state.failed = true; state.failReason = `Stopped: ${taken}`; break; }

    // ── Stage 3: Execute node ─────────────────────────────────────────────────
    if (options.runId) {
      await reportProgress(options, {
        current_node_id: current.id,
        node_id: current.id,
        node_status: "running",
        // A free entry says so: one asked again in place (a wait that ran out) keeps its clock on the server (stationStay).
        visits, ...(free ? { free_visit: true } : {}),
      });
    }
    stopIfEnded(options);
    const checkpoint = (next?: string) => {
      if (options.runId && !options.dryRun) writeCheckpoint(state.context["run_dir"], options.runId, state, nodeOutcomes, next);
    };
    checkpoint();

    let outcome: NodeOutcome;
    const nodeStartedAt = Date.now();
    // Every other station runs without the subject: a settled one leaves the inbox and is parked (subjectPark.ts).
    if (current.backend !== "subject") await parker?.tick();

    if (options.dryRun) {
      console.log(`${c.dim}  [dry-run]${c.reset}`);
      outcome = "success";
      // A dry run walks a gate through its first option, as if it were chosen.
      const option = current.type === "human" ? graph.edges.find(e => e.from === current.id && e.label) : undefined;
      if (option) state.context["human.gate.target"] = option.to;
    } else if (current.type === "start") {
      outcome = "success";
    } else if (current.type === "command") {
      outcome = options.resumed?.refused && options.resumed.node_id === current.id ? refuseResumedStation(current, state.context, options.resumed)
        : await withStationSlot(current, state.context, () => executeCommand(current, state.context, cwd, stationWatch(options), stationEnv(options)), { what: slotHolder(current, options), watch: stationWatch(options) });
    } else if (current.type === "call") {
      outcome = await executeCallNode(current, graph, state.context, cwd, options);
    } else if (current.type === "human" && options.runId) {
      outcome = await executeRemoteHumanGate(current, graph, state.context, options);
    } else if (current.type === "human") {
      outcome = await executeHumanGate(current, graph, state.context);
    } else if (current.type === "parallel_fanout") {
      outcome = await executeFanout(current, graph, state, cwd, options, () => checkpoint());
    } else if (current.type === "parallel_fanin") {
      // The fanin carries its fanout's outcome: a failed branch is what its edges route on.
      outcome = state.context[`${current.id}.fanout_outcome`] === "failure" ? "failure" : "success";
    } else if ((current.type === "agent" || current.type === "prompt") && current.backend === "subject") {
      // The station is the subject's own: nothing parks it while it works on the brief.
      await parker?.pause();
      outcome = await executeSubjectNode(current, graph, state.context, cwd, options, () => checkpoint());
      parker?.resume();
    } else if ((current.type === "agent" || current.type === "prompt") && current.backend === "session") {
      outcome = await executeSessionNode(current, graph, state.context, cwd, options, () => checkpoint());
    } else if (current.type === "agent" || current.type === "prompt") {
      const backend = current.backend || "builtin";
      if (backend !== "builtin") {
        outcome = await executeCliAgent(current, graph, state.context, cwd, options);
      } else {
        outcome = await executeAgent(current, graph, state.context, cwd, options);
      }
    } else {
      outcome = "success";
    }
    // A browser the station started ends with it, so a run waiting at a gate, on CI or at Go live holds none (ct-98941).
    if (!options.dryRun) await stopRunBrowser(cwd, state.context);
    // A person's answer is the next attempt: a Revise sent back to a build that spent its visits is carried out (Oct 26).
    if (current.type === "human" && outcome !== "failure" && !options.dryRun && !state.context["human.gate.no_card"]) clearVisits(state.visitCounts, state.context);
    // "No decision of yours stands" is news for the one visit the gate sent back. Left set, every later visit (a card
    // the card station refused) read it too, and Present withdrew its open card and posted it again unchanged,
    // dropping the ladder's recommendations each time (sd-2513, sd-2527, sd-2528 on ct-62633, Nov 5).
    if (current.type !== "human" && presentsDecision(current, graph)) delete state.context["human.gate.no_card"];

    if (options.runId) {
      await reportProgress(options, {
        current_node_id: current.id,
        node_id: current.id,
        // A gate's outcome is the key it was answered with ("s" for Ship):
        // only "failure" is a failed node, and a no_slot with nowhere to go.
        node_status: outcome === "failure" || (outcome === NO_SLOT && !current.no_slot) ? "failed" : "completed",
        outcome: reportedOutcome(current.id, state.context, outcome),
        session_id: state.context[`${current.id}.session_id`],
        result_preview: stationPreview(current, state.context),
        // A call node's cost, as the server charged it (learning-loop.md LL10).
        cost_usd: current.type === "call" ? Number(state.context[`${current.id}.cost_usd`] ?? 0) : undefined,
      });
    }
    stopIfEnded(options);

    // A hand may have moved the task (handoff, verdict); the next edge routes
    // on the task as it is now. Verdicts older than this node read as none; a
    // fanin's node is its fanout's, whose branches wrote them.
    if (options.taskId && current.type !== "start" && !options.dryRun) {
      const since = current.type === "parallel_fanin" ? Number(state.context[`${current.id}.fanout_started`] || nodeStartedAt) : nodeStartedAt;
      await loadTaskContext(options, state.context, since);
    }
    // At a fanin, everything its branches found is one stop: the failed branches' words and a review that asked
    // for changes, so the station it routes to (the subject's fix) gets one brief with all of it.
    // A round that found nothing leaves no stop: the last round's would otherwise brief the next station again.
    if (current.type === "parallel_fanin") {
      const findings = [state.context[`${current.id}.findings`], state.context["review_verdict"] === "changes" ? `## Review asked for changes\n\n${failureExcerpt(state.context["review_note"] || "(no note)")}` : ""].filter(Boolean);
      if (findings.length) {
        state.context["stop_reason"] = findings.join("\n\n").slice(0, FANIN_STOP_CHARS);
        state.context["stop_stage"] = current.label;
      } else {
        delete state.context["stop_reason"];
        delete state.context["stop_stage"];
      }
    }
    if (options.planId && current.type !== "start" && !options.dryRun) {
      await loadPlanContext(options, state.context);
    }

    // A gate's note is for the hand it routes to (a Revise note to the
    // builder), not for every hand after it: the reviewer sees only what its
    // prompt names (the-line.md L3). A command node in between keeps it.
    if (current.type === "agent" || current.type === "prompt") delete state.context["human.message"];

    // A segment's stop the flow routes on (a failed check, a finding, a Revise, a conflict): its words are what
    // the station it routes to reads as $stop_reason, cut to what a session needs.
    if (current.segment_exit === "stop" && current.stop) {
      state.context["stop_reason"] = failureExcerpt(expandPromptVars(current.stop, graph, state.context));
      state.context["stop_stage"] = current.segment_label ?? current.label;
    }

    // ── Stage 4: Record outcome in context and per-node map ───────────────────
    state.context["outcome"] = outcome;
    state.context[`${current.id}.outcome`] = outcome;
    nodeOutcomes[current.id] = outcome;
    state.completed.push(current.id);
    noteSinceAnswer(current, graph, state.context, outcome);

    // A hand killed for outliving its node is a stall, not a routable outcome
    // (the-line.md L4): the run ends here and the bound task returns to open.
    if (state.context["killed_hand"]) {
      state.failed = true;
      state.failReason = state.context["last_error"] || `hand killed at ${current.id}`;
      break;
    }

    // Log node completion to bound plan
    if (options.planId && options.apiToken && options.convexSiteUrl && current.type !== "start" && !options.dryRun) {
      try {
        await fetch(`${options.convexSiteUrl}/cli/plans/log`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            api_token: options.apiToken,
            short_id: options.planId,
            entry: `Workflow node "${current.label}" ${outcome === "failure" ? "failed" : "completed"}`,
          }),
        });
      } catch {}
    }

    // ── Stage 5: Select next node ─────────────────────────────────────────────
    // Priority: human gate target > conditional edges > unconditional edges >
    //           retry_target on failure with no edge > abort
    // A fanout's branches already ran inside executeFanout; the run continues
    // at the fanin they converge on, never down one branch again, and a
    // fanout with a failed branch does not continue at all.
    // A station that pinned blocked waits on a person: it routes only on an
    // edge for a blocked handoff (the line's ask gate), never on its json, and
    // without one the run stops here.
    const stationBlocked = outcome === "failure" && state.context["station_blocked"] === current.id;
    if (stationBlocked) {
      state.context["handoff"] = "blocked";
      state.context["handoff_note"] = state.context["blocked_note"] || state.context["last_error"] || "";
    }
    // A gate that came back without an answer (its question taken back,
    // dismissed, or timed out) follows none of its choices: its labelled edges
    // are the person's answers, and nobody gave one. Only an edge conditioned
    // on that outcome routes it; without one the run stops here.
    const unanswered = current.type === "human" && outcome === "failure";
    // A station whose hand left no answer (it never ran a turn, or outlived
    // its timeout and was killed) has nothing for the next node to read: only
    // an edge that asks about the outcome routes it, never a plain one.
    const stationDead = outcome === "failure" && state.context["station_dead"] === current.id;
    // A fanin whose fanout failed routes the same way: an edge on a verdict or a branch's json never asks about the
    // failure, and would carry a red branch on as if it passed (a loop's "again != true" went on, a "verdict = pass"
    // shipped with CI red). With no such edge it takes its retry_target, or its fanout's, or the run stops (below).
    const faninFailed = current.type === "parallel_fanin" && outcome === "failure";
    const unstarted = takeUnstarted(state.context, current.id) && outcome === "failure";
    delete state.context["station_dead"];
    // One somebody stopped is not started again behind their back: only an edge that asks who stopped it
    // (`<station>.stopped_by`) routes it, and without one the run stops here with their name.
    const stationStopped = outcome === "failure" && state.context["station_stopped"] === current.id;
    if (current.type !== "parallel_fanout" || stationStopped) delete state.context["station_stopped"];
    const landedExit = outcome === "success" ? landedExitOf(graph, current, state.context) : null;
    if (landedExit) console.log(`  ${c.green}✓${c.reset} the change is already on upstream at ${state.context["change_landed"].slice(0, 10)}: the run ends done`);
    // A station that waited out its machine slot goes where its no_slot= says, or stops the run (stationSlot.ts).
    const noSlot = outcome === NO_SLOT;
    const next = noSlot ? (current.no_slot ? graph.nodes.get(current.no_slot) ?? null : null) : landedExit ? landedExit : stationBlocked
      ? resolveNextNode({ ...graph, edges: graph.edges.filter((e) => e.from !== current.id || /\bhandoff\b/.test(e.condition ?? "")) }, current, state.context)
      : stationStopped
        ? resolveNextNode({ ...graph, edges: graph.edges.filter((e) => e.from !== current.id || /\bstopped_by\b/.test(e.condition ?? "")) }, current, state.context)
      : stationDead || faninFailed
        ? resolveNextNode({ ...graph, edges: graph.edges.filter((e) => e.from !== current.id || /\boutcome\b/.test(e.condition ?? "")) }, current, state.context)
      : unstarted
        ? resolveNextNode(unstartedGraph(graph, current.id), current, state.context)
      : unanswered
        ? resolveNextNode({ ...graph, edges: graph.edges.filter((e) => e.from !== current.id || (!e.label && !!e.condition)) }, current, state.context)
      : current.type === "parallel_fanout"
        // A fanout's own edges are its branches, which all ran: a failed one
        // follows none of them (that reran the first branch alone and went on
        // to the fanin). It goes on to its fanin, which carries the failure;
        // with none it takes its retry_target, or the run stops here.
        ? findFanin(current, graph)
        : resolveHumanGateTarget(current, graph, state.context)
          || resolveNextNode(graph, current, state.context);
    if (stationBlocked && next) { delete state.context["station_blocked"]; delete state.context["station_blocked_killed"]; }
    // A gate's answer reaches the session the change came from, unless where it routes says it anyway: a station the
    // session does (a Revise note) or a stop (the run's end message). A question back to the reviewer is no answer.
    if (current.type === "human" && outcome !== "failure" && next && next.backend !== "subject" && next.segment_exit !== "stop" && !state.context["human.gate.question"] && state.context["human.gate.label"]) {
      await tellSubject(options, state.context, gateAnswerMessage(current.segment_label ?? current.label, state.context["human.gate.label"], state.context["human.message"], { taskId: options.taskId, branch: state.context["branch"] }), { key: `${current.id}.answer`, quiet: true, unless: (row) => row?.agent_status === "hibernated" });
    }
    if (stationBlocked && !next) {
      console.log(`\n${c.yellow}  '${current.label}' is waiting on a person; the run stops here${c.reset}`);
      state.failed = true;
      // A killed session waits on nobody any more: its reason says so in the past tense (web runReport reads both).
      state.failReason = state.context["station_blocked_killed"] === current.id ? `${current.id} stopped: its session was killed while it waited on a person` : `${current.id} is waiting on a person`;
      break;
    }

    if (!next) {
      if (outcome === "failure" && !stationStopped) {
        // Fabro: node failed with no matching outgoing edge → check retry_target (a fanin's, else its fanout's)
        const fanout = faninFailed ? state.context[`${current.id}.fanout`] : undefined;
        const own = getRetryTarget(current.id, graph);
        const fanoutRetry = !own && fanout ? getRetryTarget(fanout, graph) : null;
        // A fanout's retry_target that is one of its branches runs only that branch again, so it is taken only when
        // that branch is every one that failed: re-running it cannot fix another branch's failure, and would only
        // spend its visits (or loop forever without max_visits). Otherwise the run ends here with the branches'
        // error. A target off the fanout (a fix that comes back to it) runs every branch again, and is taken.
        const failedBranches = (state.context[`${current.id}.fanout_failed`] ?? "").split(" ").filter(Boolean);
        const retriesBranch = !!fanoutRetry && graph.edges.some((e) => e.from === fanout && e.to === fanoutRetry.id);
        const retryNode = own ?? (fanoutRetry && (!retriesBranch || (failedBranches.length && failedBranches.every((id) => id === fanoutRetry.id))) ? fanoutRetry : null);
        if (retryNode) {
          console.log(`${c.yellow}  no fail edge → retry_target '${retryNode.label}'${c.reset}\n`);
          // The branch retried on its own reaches the fanin through its own edges: the fanout's failure is spent
          // with the retry (else the fanin fails on it again and retries forever), and so are its findings.
          if (retriesBranch && retryNode === fanoutRetry) for (const k of ["fanout_outcome", "fanout_failed", "findings"]) delete state.context[`${current.id}.${k}`];
          current = retryNode;
          continue;
        }
      }
      console.log(`\n${c.yellow}  No outgoing edge from '${current.label}', workflow ends${c.reset}`);
      // A dead end short of exit is not a completion: nothing routed, so the
      // run (and any bound task) must not read as delivered.
      state.failed = true;
      // A dead station says why it left no answer; a routable outcome no edge
      // takes names the fields its edges route on.
      const saysWhy = stationDead || unstarted || faninFailed || (current.type === "parallel_fanout" && outcome === "failure");
      // A segment's stop exit the flow does not route on (Land's Not merged on the direct path) ends the run in its
      // own words: they carry why its station failed, which a dead end's words dropped (ct-111061).
      const stopWords = current.segment_exit === "stop" ? state.context["stop_reason"] : undefined;
      const said = unstarted && state.context["last_error"] ? unstartedReason(current, state.context["last_error"]) : state.context["last_error"];
      const gateError = current.type === "human" && outcome === "failure" ? state.context[gateErrorKey(current.id)] : undefined;
      state.failReason = noSlot ? state.context[`${current.id}.output`] : saysWhy && said ? said : stopWords || (gateError ? `${current.label || current.id}: ${gateError}` : deadEndReason(graph, current.id, outcome, state.context));
      // The station's own error stopped the run, whatever handoff the task reads (runFailure handedBack).
      if (saysWhy && state.context["last_error"]) state.context["stopped_on_error"] = current.id;
      else delete state.context["stopped_on_error"];
      break;
    }

    // A station the run comes back to is told what sent it back: the station
    // that routed here and what it said. A hand reads only what its prompt
    // names, so without this a builder sent back by a failed check could not
    // tell that round from its first and checked its own work again (ct-58757).
    // A station that parks (a hold in front of another) is told what sent the run there even on its first visit, so it
    // can pass it on: ct-61678's Revise note was lost at a hold the run had not passed before (Oct 30).
    // `sent_back_from` names that station by id, for a script or route that reads which one it was.
    if (state.completed.includes(next.id) || next.parks) {
      state.context["sent_back"] = `${current.label}: ${state.context[`${current.id}.output`] ?? ""}`.trim();
      state.context["sent_back_from"] = current.id;
    } else {
      delete state.context["sent_back"];
      delete state.context["sent_back_from"];
    }

    checkpoint(next.id);
    console.log();
    current = next;
  }

  return current;
}

/** The station or end of a finished run that keeps its subject (`keep_subject`): the end itself first, else one it passed. */
export function subjectKept(graph: WorkflowGraph, completed: ReadonlyArray<string>, end: WorkflowNode): WorkflowNode | null {
  if (end.keep_subject) return end;
  return completed.map((id) => graph.nodes.get(id)).find((n) => n?.keep_subject) ?? null;
}

/**
 * A subject's change found already on upstream when frozen again has nothing left to check or land: the run goes to
 * its exit and ends done, rather than back through stages that would read an empty change. A station whose own edges
 * read `change_landed` routes that case itself (the personal flow deploys what landed), so it has none. Null when the
 * run goes on by the station's edges.
 */
export function landedExitOf(graph: WorkflowGraph, current: WorkflowNode, context: Record<string, string>): WorkflowNode | null {
  if (current.backend !== "subject" || !context["change_landed"]) return null;
  if (graph.edges.some((e) => e.from === current.id && /\bchange_landed\b/.test(e.condition ?? ""))) return null;
  return [...graph.nodes.values()].find((n) => n.type === "exit" && !n.stop && !n.segment_exit) ?? null;
}

// Human gate edges use the selected key to find the right target
function resolveHumanGateTarget(
  node: WorkflowNode,
  graph: WorkflowGraph,
  context: Record<string, string>
): WorkflowNode | null {
  if (node.type !== "human") return null;
  const target = context["human.gate.target"];
  if (target && graph.nodes.has(target)) {
    // Clear for next gate
    delete context["human.gate.target"];
    return graph.nodes.get(target)!;
  }
  return null;
}
