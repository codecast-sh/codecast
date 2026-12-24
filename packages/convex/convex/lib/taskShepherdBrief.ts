// What a task's shepherd is told: the comments since it was last told, who wrote each, and what else happened.
// Comments are read from the task, not copied into the shepherd row, so a chatty issue costs the row nothing and a
// comment is told once whichever way it reached the session (lib/taskShepherdWake).

import type { Doc } from "../_generated/dataModel";
import { MAX_BRIEF_COMMENTS, type BriefComment, type TaskBrief } from "./taskWakePrompt";
import { KEPT_TEXT, type KeptWhy } from "./taskWakeAuthor";

type Row = Doc<"task_shepherds">;
type Ctx = { db: any };
type Wait = NonNullable<Row["waits"]>[number];

const READ_CAP = 300;

const providerName = (p: string) => (p === "github" ? "GitHub" : p === "linear" ? "Linear" : p === "kaneo" ? "Kaneo" : p);

/** Are these the owner's or codecast's own words, or a session's, or already told to the session directly? */
function isOwnWords(c: Doc<"task_comments">, row: Row, owner: Doc<"users"> | null): boolean {
  if (c.conversation_id || String(c.delivered_to_conversation_id ?? "") === String(row.conversation_id)) return true;
  if (c.author_user_id && String(c.author_user_id) === String(row.user_id)) return true;
  const ext = c.external;
  if (ext?.author_id && row.own_ids?.includes(ext.author_id)) return true;
  if (ext?.provider === "github" && ext.author && owner?.github_username && ext.author.toLowerCase() === owner.github_username.toLowerCase()) return true;
  // A system note (an unblocked notice, a status line) is nobody's comment.
  return !c.author_user_id && !ext;
}

async function labelOf(ctx: Ctx, c: Doc<"task_comments">): Promise<Pick<BriefComment, "where" | "author" | "standing">> {
  if (c.author_user_id) {
    const user = await ctx.db.get(c.author_user_id);
    return { where: "codecast", author: user?.name ?? c.author, standing: user?.is_bot ? "bot account" : "codecast teammate" };
  }
  const ext = c.external!;
  const name = providerName(ext.provider);
  const standing = ext.author_bot === true ? "bot or integration"
    : ext.author_role ? `${name} ${ext.author_role}`
    : ext.author_bot === false ? `a person of the ${name} workspace` : `${name} did not say who wrote it`;
  return { where: name, author: ext.author ?? "unknown", standing };
}

/**
 * The brief of one task, and the waits that still have something to say. A comment wait whose comment was told to the
 * session directly, or is its own, has nothing left: it is dropped here, so the session hears each comment once.
 */
export async function gatherBrief(ctx: Ctx, row: Row, task: Doc<"tasks">, now: number): Promise<{ brief: TaskBrief; waits: Wait[] }> {
  const owner: Doc<"users"> | null = await ctx.db.get(row.user_id);
  const since = row.told_at ?? row.created_at;
  const rows: Doc<"task_comments">[] = await ctx.db
    .query("task_comments")
    .withIndex("by_task_created", (q: any) => q.eq("task_id", task._id).gt("created_at", since))
    .take(READ_CAP);
  const listable = rows.filter((c) => !isOwnWords(c, row, owner));
  const shown = listable.slice(-MAX_BRIEF_COMMENTS);
  const comments: BriefComment[] = [];
  for (const c of shown) comments.push({ ...(await labelOf(ctx, c)), at: c.created_at, text: c.text });
  const told = new Set(listable.map((c) => String(c._id)));
  const waits = (row.waits ?? []).filter((w) => w.reason !== "comment" || (w.comment_id && told.has(String(w.comment_id))));
  const edited = waits.some((w) => w.reason === "edited" && /description/.test(w.detail ?? ""));
  return {
    waits,
    brief: {
      short_id: task.short_id ?? String(task._id),
      title: task.title ?? "",
      status: task.status,
      link: task.external?.url || undefined,
      waits: waits.map((w) => ({ reason: w.reason, at: w.at, detail: w.detail })),
      comments,
      older: listable.length - shown.length,
      ...(edited ? { description: task.description ?? "" } : {}),
      ...(row.kept_why ? { kept: KEPT_TEXT[row.kept_why as KeptWhy] ?? row.kept_why } : {}),
    },
  };
}
