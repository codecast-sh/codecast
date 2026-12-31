// Creating the run of a change (docs/architecture/changes.md CH7): the change goes with the run, in the server's one
// mutation, and a refusal there is the start's.
import type { ChangeFacts } from "../flowChangeRecord.js";

type Post = (route: string, body: Record<string, any>, opts?: { throwOnError?: boolean }) => Promise<any>;
/** `changeId` and `taskId`: what the server put the run on, by short id. A flow that ships nothing carries no change. */
export type CreatedRun = { result: any; changeId?: string; taskId?: string };

/** Register the run, carrying `change` when one is named. */
export async function createRun(post: Post, body: Record<string, any>, o: { change?: string; facts?: ChangeFacts }): Promise<CreatedRun> {
  const result = await post("/cli/workflow-runs/create", { ...body, ...(o.change ? { change_id: o.change, ...o.facts } : {}) }, { throwOnError: true });
  return { result, ...(result?.change?.short_id ? { changeId: result.change.short_id } : {}), ...(result?.task_short_id ? { taskId: result.task_short_id } : {}) };
}

/** `--change-facts`, or none when it is not the JSON `cast flow run` writes. */
export function readFacts(json: string | undefined): ChangeFacts {
  try { const f = JSON.parse(json ?? "{}"); return f && typeof f === "object" ? f : {}; } catch { return {}; }
}
