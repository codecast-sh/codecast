// What a shepherd still has to answer for on a pull request: the comments
// nobody on the author's side has replied to yet. Pure, so the rules are
// testable without a database; prShepherd.ts gathers the rows.

import type { CommentLine } from "./prWakePrompt";

/** The person who owns the shepherding session, as far as the rows can say. */
export type SessionOwner = { login?: string; userId?: string };

type Options = {
  prAuthor?: string;
  owner?: SessionOwner | null;
  /** When the last wake was handed over (`shepherd_last_wake_at`). */
  lastWakeAt?: number;
};

const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * The review threads and ordinary comments still waiting on the shepherd,
 * oldest first.
 *
 * A review comment is not a note, it is one turn in a conversation, so asking
 * "is this comment resolved" is the wrong question. It reads every reply the
 * session already sent as another thing to answer, because the session replies
 * through gh as the pull request author and that sets no flag anywhere.
 *
 * A line thread is outstanding when nobody has resolved it AND the last word in
 * it is not the author's or the session owner's. The comment shown is the one
 * that OPENED the thread, because that is the ask; the reply that answered it
 * is not news.
 *
 * A comment on the pull request page (no file, not a reply in a line thread)
 * has no thread and nothing ever resolves it, so the pull request's ordinary
 * comments are read as one conversation. One is left out when the author or the
 * session owner spoke after it AND the row was already stored when the last
 * wake was handed over: the first half says it was answered, the second that
 * the session has seen it. Without the second half a comment that arrives while
 * the session is running would vanish when the session answers an older one.
 * `_creationTime` is when the row was stored, which GitHub's `created_at` is
 * not (a comment can predate its webhook).
 *
 * What the owner wrote is never an ask, on someone else's pull request too.
 */
export function outstandingThreads(comments: any[], { prAuthor, owner, lastWakeAt }: Options): CommentLine[] {
  const isOwnWords = (c: any) =>
    same(c.author_github_username, prAuthor)
    || same(c.author_github_username, owner?.login)
    || (!!owner?.userId && !!c.author_user_id && String(c.author_user_id) === owner.userId);
  // A reply mirrored to GitHub from codecast is the author speaking in a line
  // thread, whatever GitHub calls the account it went out under.
  const isAuthor = (c: any) => !!c.codecast_origin || isOwnWords(c);

  // On the page, a codecast row is the session's own unless a known other
  // person wrote it: a teammate's comment from the page is an ask.
  const isOwnOrdinary = (c: any) =>
    isOwnWords(c)
    || (!!c.codecast_origin && (!c.author_user_id || !owner?.userId || String(c.author_user_id) === owner.userId));

  const isOrdinary = (c: any) => !c.file_path && !c.github_in_reply_to_id;
  const line = (ask: any) => ({
    author: ask.author_github_username ?? "someone",
    association: ask.author_association,
    teammate: !!ask.author_user_id,
    file_path: ask.file_path,
    line_number: ask.line_number,
    content: ask.content,
    url: ask.html_url,
    created_at: ask.created_at,
  });

  const threads = new Map<string, any[]>();
  const ordinary: any[] = [];
  for (const c of comments) {
    if (isOrdinary(c)) {
      ordinary.push(c);
      continue;
    }
    // in_reply_to_id names the comment that opened the thread; a comment that
    // opened one is its own root. Rows from before threads were recorded have
    // neither and stand alone, which is how they behaved before.
    const root = String(c.github_in_reply_to_id ?? c.github_comment_id ?? c._id);
    const bucket = threads.get(root);
    if (bucket) bucket.push(c);
    else threads.set(root, [c]);
  }

  const out: any[] = [];
  for (const bucket of threads.values()) {
    const ordered = [...bucket].sort((a, b) => a.created_at - b.created_at);
    if (ordered.some((c) => c.resolved || c.resolved_at)) continue;
    if (isAuthor(ordered[ordered.length - 1])) continue;

    // The ask is the first thing in the thread that the author did not write.
    out.push(line(ordered.find((c) => !isAuthor(c)) ?? ordered[0]));
  }

  const lastOwnWord = Math.max(0, ...ordinary.filter(isOwnOrdinary).map((c) => c.created_at));
  for (const c of ordinary) {
    if (c.resolved || c.resolved_at || isOwnOrdinary(c)) continue;
    const answered = lastOwnWord > c.created_at;
    const seen = lastWakeAt != null && (c._creationTime ?? 0) <= lastWakeAt;
    if (answered && seen) continue;
    out.push(line(c));
  }

  return out
    .sort((a, b) => a.created_at - b.created_at)
    .map(({ created_at: _drop, ...rest }) => rest);
}
