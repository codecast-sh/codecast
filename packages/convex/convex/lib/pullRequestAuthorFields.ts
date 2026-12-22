import { v } from "convex/values";

/**
 * The pull request author's numeric GitHub id, beside the login the row already keeps. A login can be renamed or
 * taken over by someone else, the id cannot, so every reader that works from the row alone (a backfill, a stored
 * pull request's token, a commit link, a merge activity) matches the person on this. Optional: a row written before
 * it behaves as it did, matching on the login, and gains the id on its next write. Compare it as a string.
 */
export const pullRequestAuthorFields = {
  author_github_id: v.optional(v.string()),
};
