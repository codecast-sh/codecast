// The stages `cast flow run` names when a run starts (flows.md FL4): the path the web's picker and run card show beside
// the flow (PR → CI + Review → Merge → Deploy → Live for the library change flow), by the same planner over the same
// graph (shared contracts/flowStagePlan.ts), never every station a segment expands into.
import { stagePathWords } from "@codecast/shared/contracts/flowStagePlan";
import { sourceSaysOwnResults } from "@codecast/shared/contracts/ownResults";
import { graphOf } from "./flowBase.js";
import type { FoundFlow } from "./flowFind.js";
import { decideStart, safeStartFacts } from "./workflow/startFacts.js";

/** The flow's stages by name, in path order, on the path its start takes in `cwd` (a repository that ships straight to
 *  main runs the change flow's direct path, flows.md FL4); null when its graph does not parse. */
export function flowStagePath(found: FoundFlow, cwd?: string): string | null {
  const parsed = graphOf(found);
  const graph = parsed && cwd ? decideStart(parsed, safeStartFacts(cwd)) : parsed;
  return graph ? stagePathWords({ nodes: [...graph.nodes.values()], edges: graph.edges }, { personal: sourceSaysOwnResults(found.source) }) : null;
}
