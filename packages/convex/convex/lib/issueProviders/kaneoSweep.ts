// Which tasks left a Kaneo board without a word (docs/architecture/issue-sync.md S13).
//
// Kaneo tells a project's webhook about a move only when the task arrives, never
// when it leaves, and a source with no webhook hears of no deletion at all. A
// pull that listed the whole board therefore asks about the tasks we hold that
// it did not list: one GET each, and the task is gone only on a 404 or a read
// of a task that shows another project. Anything else (a 429, a 5xx, an answer
// that is no task, the same project) changes nothing, so a board that merely
// hides a task never loses it.
import { internal } from "../../_generated/api";
import type { NormalizedIssue } from "../issueMapping";
import * as api from "./kaneoApi";
import type { ProviderConn } from "./types";

/**
 * Tasks one pull may ask about. A pull of a full board already makes 10 page
 * reads, a member list and up to 40 comment reads against a key's 100 requests
 * a minute, so 10 more leaves it under 65. The ones not asked about wait for
 * the next pull: the batch starts further along by the source's own pull count,
 * so each missing task is reached within ceil(missing / 10) pulls.
 */
export const SWEEP_READS = 10;

export async function sweepMissing(ctx: any, conn: ProviderConn, source: { _id: any; external_id: string; comment_round?: number }, seen: string[]): Promise<void> {
  const onBoard = new Set(seen);
  const held: NormalizedIssue[] = await ctx.runQuery((internal as any).kaneoWebhooks.heldBySource, { source_id: source._id });
  const missing = held.filter((issue) => !onBoard.has(issue.id));
  if (missing.length === 0) return;
  const start = missing.length > SWEEP_READS ? ((source.comment_round ?? 0) * SWEEP_READS) % missing.length : 0;
  for (const issue of [...missing.slice(start), ...missing.slice(0, start)].slice(0, SWEEP_READS)) {
    let look: api.TaskLook;
    try {
      look = await api.lookAtTask(conn, issue.id);
    } catch {
      return;
    }
    // An answer that is no task says nothing about this one: the next pull asks again.
    if (look.found === "unreadable") continue;
    const projectId = look.found === "task" && typeof look.raw.projectId === "string" ? look.raw.projectId : "";
    // Marked only if the row is still this source's, in the project it was seen in, after the reads before this one.
    if (look.found === "none" || (projectId !== "" && projectId !== source.external_id)) {
      await ctx.runMutation((internal as any).kaneoWebhooks.markGone, { source_id: source._id, task_id: issue.id, project_id: issue.project_id });
    }
  }
}
