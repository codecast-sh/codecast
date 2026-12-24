// What a wake prompt lists for a watched pull request: its stored notes, in the shape the rows of a pull_requests
// row give (lib/prWakeContext), so lib/prOutstanding and the prompt builder read them the same way.

import type { Doc } from "../_generated/dataModel";
import { outstandingThreads } from "./prOutstanding";
import { isOwnerAuthor } from "./prWakeAuthor";

type Watched = Doc<"watched_pull_requests">;
type Note = NonNullable<Watched["notes"]>[number];

/** A note's id in a briefing: stable, and never a database id. */
export const noteRef = (n: Pick<Note, "kind" | "github_id">) => `${n.kind}:${n.github_id}`;

export async function watchedWakeContext(ctx: { db: any }, row: Watched) {
  const notes = row.notes ?? [];
  const owner: any = row.shepherd_conversation_id ? await ctx.db.get(row.shepherd_conversation_id) : null;
  const ownerUser: any = owner?.user_id ? await ctx.db.get(owner.user_id) : null;
  const reader = { login: row.reader_login, githubId: row.reader_id };
  const comments = notes.filter((n) => n.kind !== "review").map((n) => ({
    _id: noteRef(n),
    github_comment_id: n.github_id,
    github_in_reply_to_id: n.in_reply_to_id,
    author_github_username: n.author_login,
    author_association: n.author_association,
    content: n.body,
    file_path: n.file_path,
    line_number: n.line_number,
    html_url: n.html_url,
    created_at: n.created_at,
    shepherd_listed_at: n.listed_at,
    codecast_origin: false,
    // What the machine's own gh account wrote is the session's, so it answers a thread as the owner's words do.
    ...(owner?.user_id && isOwnerAuthor({ login: n.author_login, id: n.author_id }, reader) ? { author_user_id: String(owner.user_id) } : {}),
  }));
  const reviews = notes.filter((n) => n.kind === "review").sort((a, b) => a.created_at - b.created_at);
  return {
    rows: notes.length,
    comments: outstandingThreads(comments, {
      prAuthor: row.author_github_username,
      owner: { login: ownerUser?.github_username, userId: owner?.user_id ? String(owner.user_id) : undefined },
    }),
    reviews: reviews.map((r) => ({ author: r.author_login ?? "a reviewer", association: r.author_association, teammate: false, state: r.review_state ?? "commented", body: r.body, url: r.html_url })),
    tasks: [] as Array<{ short_id: string; title: string }>,
    // Codecast never handed a watched review to the session itself, so none is "heard directly".
    review_stamps: reviews.map((r) => ({ submitted_at: r.created_at, delivered: false })),
  };
}

/** The page comments a message listed for the first time, stamped: only a word spoken after this can have answered them. */
export async function stampWatchedListed(ctx: { db: any }, row: Watched, listed: string[], now: number): Promise<void> {
  if (!listed.length || !row.notes) return;
  const ids = new Set(listed);
  await ctx.db.patch(row._id, { notes: row.notes.map((n) => (ids.has(noteRef(n)) ? { ...n, listed_at: now } : n)) });
}
