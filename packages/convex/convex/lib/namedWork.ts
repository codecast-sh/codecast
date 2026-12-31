// What the tasks and plans a text mentions by id are called, for a prompt that
// must name the work in words. A brief often says only "review ct-123", and
// without the task's title there is nothing else to name the session by.
import { inlineForeignText } from "@codecast/shared/contracts";
import type { Doc } from "../_generated/dataModel";
import { computeWorkspaceKey, readersMayRead } from "./accessKeys";
import { vendorRefusalFromDb } from "./vendorGuard";

export type NamedWork = { id: string; title: string };

const WORK_ID_RE = /(?<![\w-])(ct|pl)-(\d+)(?![\w-])/gi;
const NAMED_MAX = 8;

/** The task and plan ids a text mentions, first mention first. */
export function workIdsIn(text: string): string[] {
  return [...new Set([...text.matchAll(WORK_ID_RE)].map((m) => m[0].toLowerCase()))].slice(0, NAMED_MAX);
}

/** The text with each id that has a name replaced by that name in quotes. A
 *  prompt that lists the names beside the text still gets ids back: the model
 *  repeats the words of the brief. An id inside a branch or a path stays. */
export function withWorkNamed(text: string, named: readonly NamedWork[]): string {
  const titles = new Map(named.map((w) => [w.id, w.title]));
  return text.replace(WORK_ID_RE, (id, _kind, _n, at: number) => {
    const title = text[at - 1] === "/" ? undefined : titles.get(id.toLowerCase());
    return title ? JSON.stringify(title) : id;
  });
}

/** Whether a row's title may go to every vendor a title call can reach. The
 *  call's own gate asks only about the conversation, and a private session can
 *  name work of another team. A row answers to the team it is filed under too,
 *  as a conversation does (VendorScope). */
async function mayGoToVendors(ctx: { db: any }, table: "tasks" | "plans", row: Doc<"tasks"> | Doc<"plans">): Promise<boolean> {
  const scope = { row: { table, id: String(row._id) }, workspace: row.team_id ? `team:${row.team_id}` : null };
  const refusals = await Promise.all((["anthropic", "openrouter"] as const).map((vendor) => vendorRefusalFromDb(ctx, scope, vendor)));
  return refusals.every((refusal) => refusal === null);
}

/** The titles of the work `text` mentions that everyone who reads this
 *  session's title may read too: a session its team sees takes only that
 *  team's work, a private one whatever its owner can open. Work whose own team
 *  keeps its content from the title model's vendors is left out. */
export async function namedWorkFor(ctx: { db: any }, conversation: Doc<"conversations">, text: string): Promise<NamedWork[]> {
  const readers = computeWorkspaceKey({ user_id: conversation.user_id }, conversation);
  const found = await Promise.all(workIdsIn(text).map(async (id): Promise<NamedWork | null> => {
    const table = id.startsWith("ct-") ? "tasks" : "plans";
    const row: Doc<"tasks"> | Doc<"plans"> | null = await ctx.db
      .query(table)
      .withIndex("by_short_id", (q: any) => q.eq("short_id", id))
      .first();
    if (!row?.title) return null;
    const shown = (await readersMayRead(ctx as any, readers, row)) && (await mayGoToVendors(ctx, table, row));
    return shown ? { id, title: inlineForeignText(row.title) } : null;
  }));
  return found.filter((w): w is NamedWork => w !== null);
}
