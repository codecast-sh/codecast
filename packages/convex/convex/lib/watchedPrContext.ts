// What a wake prompt lists for a watched pull request: its stored notes, in the shape the rows of a pull_requests
// row give (lib/prWakeContext), so lib/prOutstanding and the prompt builder read them the same way.

import type { Doc } from "../_generated/dataModel";
import { outstandingThreads } from "./prOutstanding";
import { isReaderAuthor, shepherdOwner } from "./prWakeAuthor";

type Watched = Doc<"watched_pull_requests">;
type Note = NonNullable<Watched["notes"]>[number];

/** A note's id in a briefing: stable, and never a database id. */
export const noteRef = (n: Pick<Note, "kind" | "github_id">) => `${n.kind}:${n.github_id}`;

/** `unreadAt` and `unlisted` as in lib/prWakeContext: what a wake nobody read had stamped counts as not listed. */
export async function watchedWakeContext(ctx: { db: any }, row: Watched, unreadAt?: number) {
  const notes = row.notes ?? [];
  const unread = (n: Note) => unreadAt != null && n.listed_at === unreadAt;
  const owner = await shepherdOwner(ctx, row);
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
    shepherd_listed_at: unread(n) ? undefined : n.listed_at,
    codecast_origin: false,
    // What an account of the person's own machines wrote is the session's, so it answers a thread as the owner's words do.
    ...(owner?.userId && isReaderAuthor({ login: n.author_login, id: n.author_id }, row.readers) ? { author_user_id: owner.userId } : {}),
  }));
  const reviews = notes.filter((n) => n.kind === "review").sort((a, b) => a.created_at - b.created_at);
  return {
    rows: notes.length,
    comments: outstandingThreads(comments, { prAuthor: row.author_github_username, owner }),
    // The machine keeps only the newest notes and sends no count of the rest.
    more_comments: false,
    unlisted: notes.filter((n) => n.kind !== "review" && unread(n)).map(noteRef),
    reviews: reviews.map((r) => ({ author: r.author_login ?? "a reviewer", association: r.author_association, teammate: false, state: r.review_state ?? "commented", body: r.body, url: r.html_url })),
    tasks: [] as Array<{ short_id: string; title: string }>,
    // Codecast never handed a watched review to the session itself, so none is "heard directly".
    review_stamps: reviews.map((r) => ({ submitted_at: r.created_at, delivered: false })),
  };
}

/**
 * The page comments a message listed for the first time, stamped: only a word spoken after this can have answered them.
 * `cleared` are the ones an unread message had stamped and this one does not list.
 */
export async function stampWatchedListed(ctx: { db: any }, row: Watched, listed: string[], cleared: string[], now: number): Promise<void> {
  if ((!listed.length && !cleared.length) || !row.notes) return;
  const at = (ref: string, old: number | undefined) => (listed.includes(ref) ? now : cleared.includes(ref) ? undefined : old);
  await ctx.db.patch(row._id, { notes: row.notes.map((n) => ({ ...n, listed_at: at(noteRef(n), n.listed_at) })) });
}
