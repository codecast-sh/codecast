// A folder export's answer that arrived after its request was settled. A leaf,
// so users.ts (every heartbeat) does not load folderSync.ts.
import type { Id } from "../_generated/dataModel";

/** An export answer that arrives after its requester discarded the request
 *  (or after another answer settled it) is not recorded: its archive is
 *  deleted and the row stays as it was. True when the report was handled here. */
export async function dropLateExportAnswer(ctx: { storage: any }, command: { command: string; executed_at?: number }, result: string | undefined): Promise<boolean> {
  if ((command.command !== "export_folder" && command.command !== "export_session") || command.executed_at === undefined) return false;
  let storageId: unknown;
  try { storageId = result ? JSON.parse(result)?.storage_id : undefined; } catch {}
  if (typeof storageId === "string" && storageId) await ctx.storage.delete(storageId as Id<"_storage">).catch(() => {});
  return true;
}
