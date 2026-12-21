// Who a page's commenters read as to anybody holding the link. A comment keeps
// the name it was stamped with, and older rows were stamped from the email's
// local part, so a verified commenter is named again from their account when
// the comment is read: name, then GitHub username, then a neutral word. A leaf
// module, so any function module can use it without pulling another's graph.

import type { Id } from "../_generated/dataModel";
import { publicPersonLabel } from "./personLabel";

type CommentLike = { author_name: string; author_user_id?: Id<"users"> };

/** The comments with a verified author renamed as a stranger may see them. */
export async function withPublicAuthorNames<T extends CommentLike>(
  ctx: { db: { get: (id: Id<"users">) => Promise<any> } },
  comments: T[],
): Promise<T[]> {
  const names = new Map<string, string>();
  for (const c of comments) {
    const id = c.author_user_id;
    if (!id || names.has(id)) continue;
    names.set(id, publicPersonLabel(await ctx.db.get(id)));
  }
  return comments.map((c) => (c.author_user_id ? { ...c, author_name: names.get(c.author_user_id)! } : c));
}

// A name written down as free text (a log entry's author, a task comment's
// author) was the writer's team name at the time, which falls back to the full
// address. A stranger reads it with the address taken out.
const ADDRESS = /[^\s@]+@[^\s@]+/;

/** A stored author string as a stranger may read it: an address becomes the neutral label. */
export function publicStoredAuthor(author: string | undefined | null): string | undefined {
  if (author === undefined || author === null) return undefined;
  return ADDRESS.test(author) ? publicPersonLabel(null) : author;
}

/** Log entries (a plan's or a doc's) with their stored author made safe to read. */
export function withPublicEntryAuthors<T extends { author?: string }>(entries: T[] | undefined): T[] | undefined {
  return entries?.map((e) => (e.author === undefined ? e : { ...e, author: publicStoredAuthor(e.author)! }));
}

/** A task's comments for a stranger: a signed-in author by their account, anyone else by their stored name made safe. */
export async function publicTaskComments<T extends { author: string; author_user_id?: Id<"users"> }>(
  ctx: { db: { get: (id: Id<"users">) => Promise<any> } },
  comments: T[],
): Promise<T[]> {
  const live = await withPublicAuthorNames(ctx, comments.map((c) => ({ author_name: c.author, author_user_id: c.author_user_id })));
  return comments.map((c, i) => ({ ...c, author: c.author_user_id ? live[i].author_name : publicStoredAuthor(c.author)! }));
}
