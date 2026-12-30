import { v } from "convex/values";

/**
 * Whether a gate with no presenting station writes its own card from the flow's prompt and doc (pauseAtGateCore).
 * Every card is to be written by a presenter and read before a person sees it, so a gate only adopts the card its
 * `asker=` station posted. This stays on while shipped flows (decide.cast, climb.cast) still have gates without one;
 * once they all name it, it goes off, gateProblems refuses such a graph, and the composing path is deleted.
 */
export const GATE_COMPOSES_CARDS = true;

/** What is wrong with a graph's gates once gates stop composing cards: each must name the station that presents its card, and none carries a doc of its own. */
export function gateProblems(nodes: ReadonlyArray<{ id: string; shape: string; asker?: string; doc?: string }>, strict: boolean = !GATE_COMPOSES_CARDS): string[] {
  if (!strict) return [];
  const out: string[] = [];
  for (const n of nodes) {
    if (n.shape !== "hexagon") continue;
    if (!n.asker) out.push(`gate ${n.id} names no asker=: the station that writes and posts its card`);
    if (n.doc) out.push(`gate ${n.id} carries doc=: the presenting station's page is the card's body`);
  }
  return out;
}

// A graph's stations and routes as a workflows row stores them, and as a
// session's graph is kept (session_flows): one shape, so the web draws either.
export const workflowNodeValidator = v.object({
  id: v.string(),
  label: v.string(),
  shape: v.string(),
  type: v.string(),
  prompt: v.optional(v.string()),
  script: v.optional(v.string()),
  reasoning_effort: v.optional(v.string()),
  model: v.optional(v.string()),
  max_visits: v.optional(v.number()),
  max_retries: v.optional(v.number()),
  retry_target: v.optional(v.string()),
  goal_gate: v.optional(v.boolean()),
  // The CLI pushes these three; a validator without them rejected every push
  // that named a backend (the run then went unrendered in the web UI).
  backend: v.optional(v.string()),
  agent: v.optional(v.string()),
  isolated: v.optional(v.boolean()),
  // A station where a run waits on something outside it holds no machine slot
  // while the run stands there (linePlacement.holdsSlot).
  parks: v.optional(v.boolean()),
  // How many of the flow's runs a parking station holds before its live flow starts nothing (liveFlows.queueFullWords).
  room: v.optional(v.number()),
  // the-line.md L8: a run the daemon executes from this copy must match a
  // local run, so every attribute the runner reads is stored.
  definition: v.optional(v.string()),
  reviewer: v.optional(v.boolean()),
  keeps_agent: v.optional(v.boolean()),
  timeout: v.optional(v.number()),
  temperature: v.optional(v.number()),
  doc: v.optional(v.string()),
  category: v.optional(v.string()),
  card: v.optional(v.string()),
  asker: v.optional(v.string()),
  // A subagent (flows.md FL12): the station whose session may start it; never a step.
  subagent_of: v.optional(v.string()),
  answerer: v.optional(v.string()),
  // A run's stop (flowStops.ts): an exit that says the shared pipeline broke, and the segment exit steps and
  // bookkeeping stations a stop is never resumed at. A string names the breakage (the incident's key); true, pushed by
  // a CLI before names and by a bare `shared=true`, names it by the exit's id.
  shared: v.optional(v.union(v.boolean(), v.string())),
  // The station a run stopped at this exit resumes at, when it is not the one that failed.
  resume: v.optional(v.string()),
  segment: v.optional(v.string()),
  segment_exit: v.optional(v.union(v.literal("done"), v.literal("stop"))),
  fold: v.optional(v.boolean()),
  // How a run ends at an exit (cli types.ts): a stop's words, a stop about the machine, words that say it all, and an
  // end that keeps the change's session. A runner reading this copy fails a stop exit as a run of the source does.
  stop: v.optional(v.string()),
  machine: v.optional(v.boolean()),
  whole_stop: v.optional(v.boolean()),
  keep_subject: v.optional(v.boolean()),
  hold_unchanged: v.optional(v.boolean()),
  dry_run: v.optional(v.boolean()),
  // A station's machine slot and where no place goes, seconds of quiet before it reads silent, a station re-made on
  // resume, and how many free_visit entries it takes without spending a visit.
  machine_slot: v.optional(v.string()),
  no_slot: v.optional(v.string()),
  silent: v.optional(v.number()),
  refresh: v.optional(v.boolean()),
  max_free_visits: v.optional(v.number()),
  // A call station's answer cap, system prompt and shape, and the stage name a station's stop and gate answer say.
  max_tokens: v.optional(v.number()),
  system: v.optional(v.string()),
  output: v.optional(v.union(v.literal("json"), v.literal("text"))),
  segment_label: v.optional(v.string()),
});

export const workflowEdgeValidator = v.object({
  from: v.string(),
  to: v.string(),
  label: v.optional(v.string()),
  condition: v.optional(v.string()),
  free_visit: v.optional(v.string()),
  weight: v.optional(v.number()),
});

/** Each station's text file, repo-relative, for a graph that reads them (`@file`). */
export const graphFilesValidator = v.array(v.object({ node: v.string(), prompt: v.optional(v.string()), script: v.optional(v.string()) }));

/** Each station's own hash in a graph (cli parser.graphNodeHashes). */
export const graphNodeHashesValidator = v.array(v.object({ id: v.string(), h: v.string() }));

/** One version of a flow whole (ct-70169): what a library run materializes and a restore writes back. */
export const workflowSnapshotValidator = v.object({
  name: v.string(),
  label: v.optional(v.string()),
  goal: v.optional(v.string()),
  source: v.string(),
  nodes: v.array(workflowNodeValidator),
  edges: v.array(workflowEdgeValidator),
  file: v.string(),
  files: graphFilesValidator,
  model_stylesheet: v.optional(v.string()),
});

/** A graph as a run path hands it over. */
export const runGraphValidator = v.object({
  hash: v.string(),
  name: v.string(),
  label: v.optional(v.string()),
  source: v.string(),
  nodes: v.array(workflowNodeValidator),
  edges: v.array(workflowEdgeValidator),
  file: v.string(),
  files: graphFilesValidator,
  graph_nodes: graphNodeHashesValidator,
  script: v.optional(v.string()),
});

// workflow_runs.ingestSnapshot's args: a Claude Code Workflow run as the
// daemon reads it from the runtime's snapshot (cli daemon.ts).
export const ingestSnapshotArgs = {
  api_token: v.string(),
  external_run_id: v.string(),
  session_id: v.string(),
  project_path: v.optional(v.string()),
  workflow_name: v.string(),
  status: v.string(),
  // The runtime's meta.phases may carry more than a title and detail (a
  // per-phase `model`); older daemons forward each entry whole, so the args
  // accept it and the handler stores only title and detail.
  phases: v.array(v.object({ title: v.string(), detail: v.optional(v.string()), model: v.optional(v.string()) })),
  agents: v.array(v.object({
    agent_id: v.string(),
    label: v.optional(v.string()),
    phase: v.optional(v.string()),
    state: v.string(),
    tokens: v.optional(v.number()),
    duration_ms: v.optional(v.number()),
    started_at: v.optional(v.number()),
    result_preview: v.optional(v.string()),
    last_tool_name: v.optional(v.string()),
    last_tool_summary: v.optional(v.string()),
  })),
  total_tokens: v.optional(v.number()),
  agent_count: v.optional(v.number()),
  started_at: v.optional(v.number()),
  // The script as a graph (cli flowImport.traceScriptGraph), sent until the
  // run holds its hash (flowLibrary.recordScriptRunGraph).
  graph: v.optional(runGraphValidator),
};
