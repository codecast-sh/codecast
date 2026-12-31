// Where a reviewer's words on a run go (docs/architecture/changes.md CH11): on the change the run carries, with a copy for
// the people of its task, or on the task for a run with no change. The verdict itself is on the run (orgLineMerge).
import type { Doc, Id } from "../_generated/dataModel";
import { resolveSessionConversation } from "./access";
import { noteOnRun } from "./runNotes";

type Ctx = { db: any; scheduler?: any; runMutation?: any };
type Run = Doc<"workflow_runs">;

export type FiledVerdict = { verdict: string; head_sha: string; note?: string; session: string };

/** Say the verdict's words. Returns their entry on the change, or the one an equal verdict filed before this already has: a reviewer who only adds its mechanism answer says nothing new. */
export async function fileVerdict(ctx: Ctx, userId: Id<"users">, run: Run, said: FiledVerdict): Promise<Id<"change_notes"> | undefined> {
  const last = run.review_verdict;
  const again = last?.verdict === said.verdict && last.head_sha === said.head_sha ? last.note_id : undefined;
  const text = said.note?.trim();
  if (!text) return again;
  const conv = await resolveSessionConversation(ctx as any, userId, said.session);
  return (await noteOnRun(ctx, run, { kind: "review", author: "reviewer", text, ...(conv ? { from: conv._id } : {}) }))?.note_id ?? again;
}
