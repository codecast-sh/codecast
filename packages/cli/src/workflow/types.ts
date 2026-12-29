import type { FlowEditChange } from "@codecast/shared/contracts/flowEdit";
export type NodeShape =
  | "Mdiamond"       // start
  | "Msquare"        // exit
  | "hexagon"        // human gate
  | "parallelogram"  // command/script
  | "diamond"        // conditional
  | "component"      // parallel fan-out
  | "tripleoctagon"  // parallel fan-in
  | "tab"            // prompt: a Claude Code session given one prompt
  | "note"           // call: one model call, one answer, no tools (learning-loop.md LL1)
  | "box";           // agent (default)

export type NodeType =
  | "start"
  | "exit"
  | "agent"
  | "prompt"
  | "call"
  | "command"
  | "human"
  | "conditional"
  | "parallel_fanout"
  | "parallel_fanin";

// "session": a codecast session started through /cli/spawn (inbox visible,
// unattended, waited on until it settles); the client comes from `agent`.
export type AgentBackend = "builtin" | "claude" | "codex" | "tmux" | "session" | "subject";

export interface WorkflowNode {
  id: string;
  label: string;
  shape: NodeShape;
  type: NodeType;
  // Agent/prompt nodes
  prompt?: string;
  reasoning_effort?: string;
  model?: string;
  backend?: AgentBackend;
  // Session nodes: the agent client (claude, codex, ...) and whether the
  // session gets its own worktree (named after the graph and the bound task).
  agent?: string;
  isolated?: boolean;
  // A station where the run waits on something outside it (an eval wallet's
  // room): while a run stands here it holds no machine slot, and it counts
  // again once it moves on (linePlacement.holdsSlot reads it from the flow).
  parks?: boolean;
  // A station that parks may hold at most this many of the flow's runs: while it holds that many, the flow's live
  // admission starts nothing (convex liveFlows.queueFullWords). Union's onefix Queue says room=8.
  room?: number;
  // Command nodes: a cap of this machine's (machineCaps.ts MACHINE_SLOTS) the station takes a place in before its script
  // runs, waiting up to its timeout with its clock stopped; no place by then is the outcome `no_slot` (stationSlot.ts).
  // Not `slot=`, which marks a backbone's segment for a variant to fill.
  machine_slot?: string;
  // Where a `no_slot` outcome goes: a station id. An attribute rather than an edge, so a station placed with before=
  // or after= can say it, and a cast that predates machine slots ignores it. Without one, no_slot stops the run there.
  no_slot?: string;
  // Command nodes that render the line's own text (Union's shared text from
  // _shared.md): re-made whenever the run resumes, so a resumed run reads the
  // text as it is now, never the copy in its checkpoint (line-versions.md LV4).
  refresh?: boolean;
  // Session nodes: the hand reviews the bound task (the-line.md L3). It is
  // spawned as the task's reviewer, never as the running role's hand.
  reviewer?: boolean;
  // Session nodes: nothing automatic reaches the hand after its brief. One out of usage does not go on as the other
  // agent, one that ends with no verdict or handoff is not asked for it, and one that stopped or died is not woken by
  // the run, account recovery or the crash revive: the station fails minutes later, so the flow can start another. For
  // a reviewer whose verdict counts only when nothing reached it. A person's Continue on that one session, and a
  // message somebody sends it, still get through.
  one_brief?: boolean;
  // A named agent definition (cast agent ls): client, model, effort, tools
  // and prompt. Node-level agent/model/reasoning_effort override its parts.
  definition?: string;
  temperature?: number;
  // Call nodes (learning-loop.md LL1): the answer's cap and shape, and an
  // optional system prompt. `prompt` and `model` are shared with agent nodes.
  max_tokens?: number;
  system?: string;
  output?: "json" | "text";
  // Command nodes
  script?: string;
  // Command nodes: seconds the script may run (default 120).
  timeout?: number;
  // Command nodes: seconds with no output before the runner flags the station as silent (default 1800, none for a
  // station that parks; 0 never).
  silent?: number;
  // Control flow
  max_visits?: number;
  /** How many entries along `free_visit` edges this node takes without counting them toward max_visits. */
  max_free_visits?: number;
  max_retries?: number;
  retry_target?: string;
  goal_gate?: boolean;
  // Context
  thread_id?: string;
  fidelity?: string;
  // Gate nodes (the-line.md L4): the decision document body ($vars expand)
  // and the proposed decision category.
  doc?: string;
  category?: string;
  // LE11: a built change card (card.json, $vars expand) the gate decides on.
  card?: string;
  // A subagent (flows.md FL12): not a step of the flow but a helper the named station's session may start, with this
  // node's prompt as its instructions and its label as when to use it. It has no edges and never runs as a station.
  subagent_of?: string;
  // The station whose session asks the gate: the decision lives in that
  // session's thread (its own, when it posted one; else asked from it).
  asker?: string;
  // A station that answers a question typed at this gate without presenting
  // the decision: the run goes back to it with the question, and the gate asks
  // again from what it writes. A flow node names it for its segment's gates.
  answerer?: string;
  // An exit that ends the run on purpose: the run fails with these words
  // ($vars expand) as "Stopped: ...", its task goes back to open, and nobody
  // is asked anything.
  stop?: string;
  // A stop that says the machine the run ran on could not do the step (no
  // test database, a missing tool), not that the change is wrong: the task
  // gets a note and the run's owner hears it, never followers as a blocker.
  machine?: boolean;
  // A stop that says the shared pipeline is broken (main red, CI or a deploy
  // down), not this change: the same stop on two changes is one incident for
  // whoever's change caused it, and the runs it stopped resume when it closes (convex
  // flowStops.ts). The value names the breakage (`shared="main_red"`), so every
  // flow composing one segment, and every exit that means the same breakage, is
  // one incident; a bare `shared=true` names it by the exit's own id. A segment
  // exit's mark rides onto the step a routed stop leaves by.
  shared?: true | string;
  // A stop exit: the station a run stopped here resumes at (a station id), when the station that failed is not the
  // one to start again from (a resume is a new attempt, and Merge clears only on that attempt's CI and review). The
  // incident that holds the run resumes it there (convex flowStops.ts); without one it resumes at what failed.
  resume?: string;
  // Bookkeeping (flows.md FL6): the station finishes the stage before it (reads
  // its verdicts, records the sha it merged), so a person sees it as part of
  // that stage, never as a stage of its own. It runs like any other station.
  fold?: boolean;
  // A station or end that keeps the session its change came from alive instead of retiring it (Live for production
  // validation, a deploy nobody saw live, a step left to a person, or a merge handed to its role; runner.ts subjectKept).
  keep_subject?: boolean;
  // A subject station that waits on, rather than sends back to be checked, a change its turn left as it was and
  // disputed nothing of (subjectHold.ts).
  hold_unchanged?: boolean;
  // A station of a segment composed with its `dry_run` param set (Union's change-proof): it lands nothing, so the run
  // never says it landed a change, even one main already holds (runner.ts landingIds).
  dry_run?: boolean;
  // A stop whose own words say all of how the change stands (it left the run, a fix the run cannot take): the run's
  // end message adds no "was not merged, run it again" to them (subjectStation.ts runEndMessage).
  whole_stop?: boolean;
  // A person's step a run reaches only on a side route (flows.md FL6): what
  // makes a run ask, as words that finish "Asks you if …" ("it edits CI").
  asks_if?: string;
  // A station that came from a segment (flows.md FL3): the node that named the
  // segment, the segment's name and slug, and for its entry and exits which one.
  segment?: string;
  segment_label?: string;
  /** The segment's own graph description, on its entry: what it does, in its author's words. */
  segment_description?: string;
  segment_flow?: string;
  segment_entry?: boolean;
  segment_exit?: "done" | "stop";
  /** A slot: a segment a flow leaves for the flow that extends it to fill, in words saying what it must do. */
  slot?: string;
  /** On a segment's stations: steps a flow wrote in place (`subgraph <node> { ... }`), not a flow of the pool. */
  segment_generated?: boolean;
}

export interface WorkflowEdge {
  from: string;
  to: string;
  label?: string;
  condition?: string;
  weight?: number;
  fidelity?: string;
  /** A node this edge sends the run back to without spending one of its visits (bounded by its max_free_visits). */
  free_visit?: string;
}

export interface WorkflowGraph {
  name: string;
  goal?: string;
  model_stylesheet?: string;
  rankdir?: string;
  fidelity?: string;
  join_policy?: string;
  // the-line.md L4: one decision stack per run; the first gate creates it
  // and every later gate appends to it.
  stack?: string;
  // "stop": every failure of a run on this graph ends like a stop exit (task
  // open, a blocker comment saying why) instead of queueing a decision, so
  // the graph's own gates are the only questions it puts to a person.
  on_failure?: "stop";
  // Who answers for the flow's own machinery (`machine_owner="@release"`): a machine stop (a stop exit marked
  // machine=true) files a task for that role, or comments on the open one for the same stop, and blocks the run's
  // problem on it, so plumbing reaches the people who fix plumbing and never a person's decision card.
  machine_owner?: string;
  // The finding sources whose problems this line version runs (`serves`, one
  // graph per scenario): a line run started for a problem takes the version
  // that serves the source of its oldest finding (workflows.lineRouteFor).
  serves?: string[];
  // What the flow is in the pool (flows.md FL2): a whole line or a segment,
  // its name and one line a picker shows, and what it needs from the change.
  kind?: "line" | "segment";
  label?: string;
  description?: string;
  takes?: string[];
  /** An import not yet made general (flows.md FL5): the session that owns it. Offered to nobody else; never published. */
  draft?: string;
  nodes: Map<string, WorkflowNode>;
  edges: WorkflowEdge[];
  /** The files the graph was read from: its own file and every @file it inlined (parser.ts). */
  sources?: string[];
  /** The shipped flows (by slug) the graph is built from: itself, a base it extends, a segment it runs (parser.ts). */
  shipped?: string[];
  /** The edits a variant made over the flow it extends (after=, skip, guide=, when=), as written: not part of the graph's hash. */
  edits?: FlowEditChange[];
  /** The base stations a skip took off the path, with the ones nothing reached after it: not part of the graph's hash. */
  pruned?: string[];
  /** Stations that run only when the change touches their paths (when=), with those paths: not part of the graph's hash. */
  gated?: Record<string, string[]>;
}

export interface WorkflowRunState {
  currentNodeId: string;
  visitCounts: Record<string, number>;
  context: Record<string, string>;
  completed: string[];
  failed: boolean;
  failReason?: string;
}

export type NodeOutcome = "success" | "failure" | string;
