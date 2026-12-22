import { v } from "convex/values";

/**
 * Who opened a pull request: the login, the avatar and the numeric GitHub id, kept together on the row. A login can
 * be renamed or taken over by someone else, the id cannot, so every reader that works from the row alone (a backfill,
 * a stored pull request's token, a commit link, a merge activity, the approval rule) matches the person on the id.
 * `author_github_id` is optional: a row written before it matches on the login, and gets the id from the next
 * webhook that carries the pull request's author (opened, edited, synchronize, closed, a review) or the next
 * listing of it, whichever comes first (`authorFieldsToWrite`, `authorFromPayloadUser`). Compare it as a string.
 */
export const pullRequestAuthorFields = {
  author_github_username: v.string(),
  author_github_id: v.optional(v.string()),
  author_avatar_url: v.optional(v.string()),
};

type AuthorOnRow = { author_github_username?: string; author_github_id?: string } | null | undefined;
type AuthorPair = { author_github_username?: string; author_github_id?: string };

/**
 * The author fields a webhook payload's `pull_request.user` gives: the login and the id together, or nothing. A
 * login beside an id from another moment (or an id beside no login) is the mismatch this exists to prevent.
 */
export function authorFromPayloadUser(user: { login?: unknown; id?: unknown } | null | undefined): AuthorPair {
  if (typeof user?.login !== "string" || !user.login || user.id == null || user.id === "") return {};
  return { author_github_username: user.login, author_github_id: String(user.id) };
}

/**
 * The author fields a write that always names a login (a match at open, a listing) puts on the row. With an id the
 * pair is written, replacing a stored pair whole. Without one, a row that already holds an id keeps its stored login
 * and id (a listing with `user: null` must not turn `ana`/`100` into `unknown`/`100`), and a row without one gets
 * the login as it always did.
 */
export function authorFieldsToWrite(row: AuthorOnRow, login: string, id: string | null | undefined): AuthorPair {
  if (id) return { author_github_username: login, author_github_id: id };
  if (row?.author_github_id) return {};
  return { author_github_username: login };
}

const sameLogin = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a !== "" && a.toLowerCase() === b.toLowerCase();

/**
 * Whether this codecast user is the author a pull request's row names: the one rule for who may not approve it, asked
 * by the approval card when it picks people and again when one of them answers. The stored GitHub id decides when both
 * sides have one, whatever logins they carry. A user with a GitHub login but no stored id cannot be told apart from an
 * author known by id (their login may be from before a rename), so they count as the author: the rule fails closed, and
 * their next GitHub sign-in stores the id. A row without an id goes by the login. A user with no GitHub account is no author.
 */
export function isAuthorOnRow(row: AuthorOnRow, user: { github_id?: string; github_username?: string } | null | undefined): boolean {
  if (!row || !user) return false;
  if (!row.author_github_id) return sameLogin(user.github_username, row.author_github_username);
  return user.github_id ? String(user.github_id) === String(row.author_github_id) : !!user.github_username;
}
