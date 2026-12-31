// What a run, a session or a person said on a code change (docs/architecture/changes.md CH11).
import type { Doc, Id } from "../_generated/dataModel";
import type { ChangeNoteKind } from "@codecast/shared/contracts/codeChange";
import { makePermanent } from "./accessKeys";
import { changeRefusal } from "./codeChangeRead";

const NOTE_MAX = 20_000;

/** Write one entry on a change, read by whoever reads the change. */
export async function addChangeNote(
  ctx: { db: any },
  change: Pick<Doc<"code_changes">, "_id" | "workspace">,
  note: { user_id: Id<"users">; kind: ChangeNoteKind; text: string; run_id?: Id<"workflow_runs">; conversation_id?: Id<"conversations"> },
  now = Date.now(),
): Promise<Id<"change_notes">> {
  const text = note.text.trim().slice(0, NOTE_MAX);
  if (!text) throw changeRefusal("INVALID", "A note needs words");
  if (note.conversation_id) await makePermanent(ctx, note.conversation_id, "workflow");
  return await ctx.db.insert("change_notes", {
    change_id: change._id, workspace: change.workspace, user_id: note.user_id, kind: note.kind, text, created_at: now,
    ...(note.run_id ? { run_id: note.run_id } : {}),
    ...(note.conversation_id ? { conversation_id: note.conversation_id } : {}),
  });
}
