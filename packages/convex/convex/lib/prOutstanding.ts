// What a shepherd still has to answer for on a pull request: the comments
// nobody on the author's side has replied to yet. Pure, so the rules are
// testable without a database; prShepherd.ts gathers the rows.

import type { CommentLine } from "./prWakePrompt";

/** The person who owns the shepherding session, as far as the rows can say. */
export type SessionOwner = { login?: string; githubId?: string; userId?: string };

type Options = {
  prAuthor?: string;
  owner?: SessionOwner | null;
};

/** What a codecast user is called in a briefing: their GitHub login, else their name. Never an email. */
export const codecastWriterName = (user: { github_username?: string; name?: string } | null | undefined): string =>
  user?.github_username ?? user?.name ?? "a teammate";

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
 * comments are read as one conversation. The wake that first lists one stamps
 * it (`shepherd_listed_at`), and it leaves the list once the author or the
 * session owner spoke AFTER that stamp: only then could the session have
 * answered it. A comment never listed stays, whatever was said around it, so
 * one that arrives while the session runs cannot vanish before it is read.
 * Because the page has no threads, one answer clears every comment listed in
 * the same wake. A GitHub edit clears the stamp, so a changed ask is shown again.
 *
 * What the owner wrote is never an ask, on someone else's pull request too. A
 * comment another person wrote in codecast is one, on a line as on the page:
 * their words are not the session's answer because they were typed here.
 */
export function outstandingThreads(comments: any[], { prAuthor, owner }: Options): CommentLine[] {
  const isOwnWords = (c: any) =>
    same(c.author_github_username, prAuthor)
    || same(c.author_github_username, owner?.login)
    || (!!owner?.githubId && c.author_github_id === owner.githubId)
    || (!!owner?.userId && !!c.author_user_id && String(c.author_user_id) === owner.userId);
  // On the page, a codecast row is the session's own unless a known other
  // person wrote it: a teammate's comment from the page is an ask.
  const isOwnOrdinary = (c: any) =>
    isOwnWords(c)
    || (!!c.codecast_origin && (!c.author_user_id || !owner?.userId || String(c.author_user_id) === owner.userId));

  // In a line thread the same, and an agent's reply from codecast is an answer,
  // whatever GitHub calls the account it went out under.
  const isAuthor = (c: any) => isOwnOrdinary(c) || (!!c.codecast_origin && c.author_kind === "agent");

  const isOrdinary = (c: any) => !c.file_path && !c.github_in_reply_to_id;
  const line = (ask: any) => ({
    id: String(ask._id),
    listed: ask.shepherd_listed_at != null,
    author: ask.author_github_username ?? ask.author_name ?? "someone",
    codecast: !!ask.codecast_origin && !ask.github_comment_id,
    association: ask.author_association,
    teammate: !!ask.author_user_id,
    file_path: ask.file_path,
    line_number: ask.line_number,
    content: ask.content,
    url: ask.html_url,
    created_at: ask.created_at,
  });

  // in_reply_to_id names the comment that opened the thread; a comment that
  // opened one is its own root. A codecast reply GitHub has not named yet knows
  // its parent's row. Rows from before threads were recorded have neither and
  // stand alone, which is how they behaved before.
  const byId = new Map(comments.map((c) => [String(c._id), c]));
  const rootOf = (c: any): string => {
    const parent = !c.github_in_reply_to_id && c.parent_id ? byId.get(String(c.parent_id)) : undefined;
    return String(c.github_in_reply_to_id ?? parent?.github_in_reply_to_id ?? parent?.github_comment_id ?? parent?._id ?? c.github_comment_id ?? c._id);
  };

  const threads = new Map<string, any[]>();
  const ordinary: any[] = [];
  for (const c of comments) {
    if (isOrdinary(c)) {
      ordinary.push(c);
      continue;
    }
    const root = rootOf(c);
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
    if (c.shepherd_listed_at != null && lastOwnWord > c.shepherd_listed_at) continue;
    out.push(line(c));
  }

  return out
    .sort((a, b) => a.created_at - b.created_at)
    .map(({ created_at: _drop, ...rest }) => rest);
}
