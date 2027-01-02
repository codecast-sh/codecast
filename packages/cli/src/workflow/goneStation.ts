// A run whose flow was rewritten while it waited stands at a station today's graph does not have, so no runner can take
// it up again. Union's change flow dropped its card station on Dec 21 with 16 runs paused there: a person's Ship then
// only failed the run, and nothing landed (ct-117625). On the run's own machine such a run now ends, and what its person
// answered is done: a Ship (or no gate at all) starts a fresh run of today's flow on the same task and branch, and any
// other answer goes to the session the change came from, with nothing started. The run's stored old graph is never
// driven: it would land by rules the flow has since replaced. The approval stays on its card, and the fresh run's own
// landing decides whether it covers the change as it is then.
import { optionIsShip } from "@codecast/shared/contracts/shipAnswer";
import { matchGateChoice, ownWordsOf, standingGateAnswer } from "@codecast/shared/contracts/gateReply";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileMachineStop } from "./machineOwner.js";
import { parseWorkflowFile } from "./parser.js";
import { fetchDefaultBranch, repoFlowAtDefault } from "./repoFlowAtDefault.js";
import type { ResumeRow } from "./runResume.js";
import type { WorkflowGraph } from "./types.js";

type Call = (route: string, body: Record<string, any>) => Promise<any | null>;

export type GoneRun = {
  runId: string;
  row: ResumeRow;
  graph: WorkflowGraph;
  /** The flow's slug as the run's row has it. */
  flow: string;
  taskId?: string;
  changeId?: string;
  branch?: string;
  /** The session the change came from, else the one that started the run. */
  session?: string;
  projectPath: string;
  runUrl: string;
};

export type GoneDeps = {
  call: Call;
  /** Ends the run on the server; false when it was over already or the report did not arrive, so nothing may follow it. */
  end: (reason: string) => Promise<boolean>;
  /** Waits on the run's open card: its answer, "" when the card was taken back (a new one is wanted), null when the run ended first. */
  answer: () => Promise<string | null>;
  comment: (type: "note" | "blocker", text: string) => Promise<void>;
  tell: (session: string, text: string) => Promise<void>;
  start: (args: string[]) => Promise<{ code: number; out: string; err: string }>;
};

type Choice = { key: string; label: string };

/** Whether an answer is the yes that lands a change: by the gate's edge the picked option takes (the server writes an
 *  answer as that edge's key), else, for an option that names no edge, by the words of the option itself. */
export function answerShips(answer: string, picked: string | null | undefined, choices: ReadonlyArray<Choice>): boolean {
  const edge = matchGateChoice(answer, choices.filter((c) => c.key));
  return optionIsShip(edge ? edge.label.replace(/^\[.\]\s*/, "") : picked);
}

/** An answer as its person gave it: the option's words on the card, and the note typed beside it. */
export function answerWords(answer: string, picked: string | null | undefined, choices: ReadonlyArray<Choice>): string {
  const edge = matchGateChoice(answer, choices.filter((c) => c.key));
  const key = edge?.key;
  const note = key ? answer.trim().replace(/^\[?/, "").slice(key.length).replace(/^\]?:?\s*/, "") : ownWordsOf(answer);
  const option = picked || (edge ? edge.label.replace(/^\[.\]\s*/, "") : "");
  return option && note && note !== option ? `${option} (their note: ${note})` : option || note;
}

/** The flags that put a run on the same work: its change, else its task. */
const onWork = (run: Pick<GoneRun, "taskId" | "changeId">): string[] => (run.changeId ? ["--change", run.changeId] : run.taskId ? ["--task", run.taskId] : []);

/** The `cast flow run` that starts today's flow on what the run carried. */
export function freshRunArgs(run: Pick<GoneRun, "flow" | "taskId" | "changeId" | "branch" | "session" | "row">): string[] {
  return ["flow", "run", run.flow, ...onWork(run), "--branch", run.branch!, "--device", "here", "--json", // its worktree is on this machine
    ...(run.row.team_id ? ["--team", run.row.team_id] : []),
    ...(run.row.no_subject ? ["--no-subject"] : run.session ? ["--session", run.session] : [])];
}

/**
 * Today's graph of the repo flow a waiting run is of, when it no longer has the station the run stands at; null when it
 * still does, or the run is of no repo flow. A run pins the graph it started on and reads the file it was pushed from,
 * often a worktree cut before the flow was rewritten, so its own graph still has the station: today's flow is the one
 * `cast flow run` would start here (repoFlowAtDefault.ts). One this cast cannot parse says nothing.
 */
export async function flowWithoutStation(run: { current_node_id?: string | null }, wf: { slug?: string | null; origin?: { file: string } | null; library?: unknown } | null | undefined, cwd: string): Promise<WorkflowGraph | null> {
  const rel = `.codecast/flows/${wf?.slug}.cast`;
  if (!run.current_node_id || !wf?.slug || wf.library || wf.origin?.file !== rel) return null;
  const here = path.join(cwd, rel);
  try {
    await fetchDefaultBranch(cwd);
    const at = repoFlowAtDefault(wf.slug, cwd, fs.existsSync(here) ? here : null);
    const file = at.use === "default" ? at.file : at.use !== "unparsed" && fs.existsSync(here) ? here : null;
    const graph = file ? parseWorkflowFile(file) : null;
    return graph && !graph.nodes.has(run.current_node_id) ? graph : null;
  } catch {
    return null;
  }
}

/** Ends the run and does what its person answered. */
export async function settleGoneStation(run: GoneRun, deps: GoneDeps): Promise<void> {
  const { row, taskId, changeId, branch } = run;
  const ref = changeId ?? taskId;
  const at = row.current_node_id ?? "no node";
  const gone = `the run stands at ${at}, which this graph does not have`;
  const refused = `cannot resume on this machine: ${gone}`;
  const flow = run.graph.label || run.graph.name;

  // Its card is still open: the person's answer decides what happens, and ending the run now would withdraw the card.
  // Only an answer the run still has to act on counts: a Revise made since is spent.
  let answer = standingGateAnswer(row);
  const open = !answer && row.status === "paused" && (!!row.gate_decision_id || !!row.gate_card) && row.gate_node_id === at;
  if (open && (answer = await deps.answer()) === null) return;

  // Which run is the newest of its change (of its task, for a run with no change), and the card's short id. Unread, nothing is ended: the next sweep asks again.
  const runs: any[] | undefined = ref ? (await deps.call("/cli/workflow-runs/list", { ...(changeId ? { change_id: changeId } : { task_id: taskId }), limit: 20, slim: true }))?.runs : [];
  const own = runs?.find((r) => String(r._id) === run.runId);
  if (ref && !own) return;
  const card = own?.gate_decision_short_id ?? row.gate_card ?? "its card";
  const newer = own && runs!.find((r) => r.created_at > own.created_at);
  // The option's words as the server has them now: a card answered while this waited was not answered in `row`.
  const picked: string | null = own?.gate_answer ?? row.gate_answer ?? null;
  const choices = own?.gate_choices ?? row.gate_choices ?? [];
  const said = answer ? answerWords(answer, picked, choices) : "";

  // A closed problem wants no run, and its close stands.
  const task = taskId ? await deps.call("/cli/work/get", { short_id: taskId }) : null;
  if (task?.status === "done" || task?.status === "dropped") return void (await deps.end(`${refused}, and ${taskId} is ${task.status}`));

  if (answer && !answerShips(answer, picked, choices)) {
    if (!(await deps.end(`Not merged: ${card} was answered "${said}"`))) return;
    const text = `${card} was answered: ${said}\n\nThe ${flow} run it stopped was from before the flow changed, so that run is over and nothing was landed or started.`;
    if (ref) {
      if (taskId && !newer) await deps.call("/cli/work/update", { short_id: taskId, status: "open" });
      await deps.comment("note", text);
    }
    if (run.session) await deps.tell(run.session, `${text}${branch ? ` The change is on ${branch}. If it should still land once the answer is dealt with, run it again with \`cast flow run ${run.flow}${onWork(run).map((w) => ` ${w}`).join("")} --branch ${branch}\`.` : ""}`);
    return;
  }

  if (newer) {
    if ((await deps.end(`${refused}; a newer run of ${ref} has taken its place`)) && answer) await deps.comment("note", `${card} was answered: ${said}. Its run is over, since the step it waited at is gone from today's flow. Nothing new was started, because ${ref} already has a newer run (${newer.status}): ${run.runUrl.replace(run.runId, String(newer._id))}`);
    return;
  }

  // Ended before the fresh run starts: a change holds one live run, and only the resume whose report ends it starts one.
  if (!(await deps.end(refused))) return;
  let why = `${gone}, and it names no ${!ref ? "change or task" : "branch"} to start a fresh run on`;
  if (ref && branch) {
    const started = await deps.start(freshRunArgs(run));
    const id = /"run_id"\s*:\s*"([^"]+)"/.exec(started.out)?.[1];
    if (started.code === 0 && id) {
      await deps.comment("note", `The ${flow} flow changed while this run waited, and the step it stood at is gone. A fresh run of today's flow has taken its place on ${branch}${answer ? `, after ${card} was answered: ${said}. That answer stays on its card, and the landing checks whether it still covers the change` : ""}. New run: ${run.runUrl.replace(run.runId, id)}`);
      return;
    }
    why = `${gone}, and a fresh run on ${branch} did not start: ${(started.err || started.out).trim().slice(-800) || `exit ${started.code}`}`;
  }

  const text = `The ${flow} run${ref ? ` on ${ref}` : ""} stopped, and nothing landed${answer ? ` though ${card} was answered: ${said}` : ""}. ${why[0].toUpperCase()}${why.slice(1)}. Run: ${run.runUrl}`;
  if (ref) await deps.comment("blocker", text);
  if (run.session) await deps.tell(run.session, text);
  if (run.graph.machine_owner) {
    await fileMachineStop(deps.call, { owner: run.graph.machine_owner, flow: run.graph.name, flowLabel: run.graph.label, stopId: "station_gone", stopLabel: "a waiting run's step is gone", why, taskId, projectPath: run.projectPath, workspace: row.workspace, runUrl: run.runUrl });
  }
}
