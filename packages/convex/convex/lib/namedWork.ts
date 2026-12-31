// What the tasks and plans a text mentions by id are called, for a prompt that
// must name the work in words. A brief often says only "review ct-123", and
// without the task's title there is nothing else to name the session by.
import { inlineForeignText } from "@codecast/shared/contracts";
import type { Doc } from "../_generated/dataModel";
import { teamVisibleConvTeam } from "../privacy";
import { workspaceGrantsAccess } from "./accessKeys";

export type NamedWork = { id: string; title: string };

const WORK_ID_RE = /(?<![\w-])(ct|pl)-(\d+)(?![\w-])/gi;
const NAMED_MAX = 8;

/** The task and plan ids a text mentions, first mention first. */
export function workIdsIn(text: string): string[] {
  return [...new Set([...text.matchAll(WORK_ID_RE)].map((m) => m[0].toLowerCase()))].slice(0, NAMED_MAX);
}

/** The titles of the work `text` mentions that everyone who reads this
 *  session's title may read too: a session its team sees takes only that
 *  team's work, a private one whatever its owner can open. */
export async function namedWorkFor(ctx: { db: any }, conversation: Doc<"conversations">, text: string): Promise<NamedWork[]> {
  const team = teamVisibleConvTeam(conversation);
  const found = await Promise.all(workIdsIn(text).map(async (id): Promise<NamedWork | null> => {
    const row: Doc<"tasks"> | Doc<"plans"> | null = await ctx.db
      .query(id.startsWith("ct-") ? "tasks" : "plans")
      .withIndex("by_short_id", (q: any) => q.eq("short_id", id))
      .first();
    if (!row?.title) return null;
    const readable = team ? row.workspace === `team:${team}` : await workspaceGrantsAccess(ctx as any, conversation.user_id, row.workspace);
    return readable ? { id, title: inlineForeignText(row.title) } : null;
  }));
  return found.filter((w): w is NamedWork => w !== null);
}
