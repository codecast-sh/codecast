// What a run recorded, read against the flow it is drawn on (lib/ship/journey.ts): the commit it landed, and its steps
// by their ids in today's graph. Pure, with relative imports only: the phone's run card reads a run here too.
import { landedSha } from "@codecast/shared/contracts/shipRun";
import { SEGMENT_SEP, type FlowEdgeIn, type FlowNodeIn } from "@codecast/shared/contracts/flowPool";

type RecordedRun = {
  merge?: { sha?: string | null } | null;
  current_node_id?: string | null;
  waiting_on_session?: { node_id: string } | null;
  gate_node_id?: string | null;
  node_statuses?: ReadonlyArray<{ node_id: string; status?: string; result_preview?: string | null; started_at?: number }> | null;
};

export { landedSha };

/** The change that shipping a run again is for, by `chg-N`: its own, and none once that is on main. */
export const runShips = (run: RecordedRun & { change_short_id?: string | null }): string | null => (landedSha(run) ? null : run.change_short_id ?? null);

const leafOf = (id: string) => id.split(SEGMENT_SEP).pop()!;
/** The segment a step sits in, "" for a top-level one. */
export const parentOf = (id: string) => (id.includes(SEGMENT_SEP) ? id.slice(0, id.lastIndexOf(SEGMENT_SEP)) : "");

/**
 * The steps a run recorded, by their ids in this graph. A run with no pinned version is drawn on the flow as it stands,
 * and one of an older version may have named its steps before a segment held them (`merge`, now `land__merge`). Such a
 * flat id becomes the one segment step with the same last part, and only in a segment the run entered at its start (one
 * of the steps its entry leads to is among them): a step of the same name in a segment the run never reached is another
 * step (an old `revise` is not the card's `decide__revise`). Every other id stays as recorded.
 */
export function recordedIds(graph: { nodes: ReadonlyArray<FlowNodeIn>; edges: ReadonlyArray<FlowEdgeIn> }, run: RecordedRun): (id: string) => string {
  const recorded = [...(run.node_statuses ?? []).map((n) => n.node_id), run.current_node_id, run.waiting_on_session?.node_id, run.gate_node_id];
  const own = new Set(graph.nodes.map((n) => n.id));
  const byLeaf = new Map<string, string | null>();
  for (const n of graph.nodes) byLeaf.set(leafOf(n.id), byLeaf.has(leafOf(n.id)) ? null : n.id);
  const guess = new Map<string, string>();
  for (const id of recorded) {
    const to = id && !own.has(id) && !id.includes(SEGMENT_SEP) ? byLeaf.get(id) : null;
    if (id && to && parentOf(to)) guess.set(id, to);
  }
  const entered = new Set([...guess.values()].filter((to) => graph.edges.some((e) => e.from === parentOf(to) && e.to === to)).map(parentOf));
  return (id) => { const to = guess.get(id); return to && entered.has(parentOf(to)) ? to : id; };
}
