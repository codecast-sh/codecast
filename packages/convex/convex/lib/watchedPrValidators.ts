// A pull request a person's own machine watches (watched_pull_requests): what the machine reads of it and what
// the shepherd keeps beside it. A leaf: no Convex functions, so the schema and the wake rules may both import it.

import { defineTable } from "convex/server";
import { v } from "convex/values";
import { prCheckValidator } from "./prPartValidators";

/**
 * One thing someone wrote on the pull request, as GitHub gave it: a comment on the page, a line comment, or a
 * review. The machine reports who wrote it with GitHub's own words (login, id, type, association) and never
 * whether it may wake the session: the server decides that (lib/prWakeAuthor).
 */
export const watchedNoteValidator = v.object({
  kind: v.union(v.literal("comment"), v.literal("line"), v.literal("review")),
  // The id GitHub's webhooks and REST name it by, so the App can take the same row over without a second copy.
  github_id: v.number(),
  created_at: v.number(),
  edited_at: v.optional(v.number()),
  author_login: v.optional(v.string()),
  author_id: v.optional(v.string()),
  author_type: v.optional(v.string()),
  author_association: v.optional(v.string()),
  body: v.string(),
  html_url: v.optional(v.string()),
  file_path: v.optional(v.string()),
  line_number: v.optional(v.number()),
  // The first comment of the line thread this one answers.
  in_reply_to_id: v.optional(v.number()),
  // The review a line comment came with.
  review_id: v.optional(v.number()),
  // A review's verdict: approved, changes_requested, commented or dismissed.
  review_state: v.optional(v.string()),
  // When a briefing first listed this page comment (the same stamp review_comments.shepherd_listed_at is).
  listed_at: v.optional(v.number()),
});

/**
 * The GitHub accounts the person's machines are signed in with (gh). The session posts through one of them, so their
 * words are its own whether or not the person linked GitHub to their codecast account.
 */
export const watchedReadersValidator = v.array(v.object({ login: v.string(), id: v.optional(v.string()) }));

/** What the machine read of the pull request itself on one look. */
export const watchedReadValidator = v.object({
  title: v.string(),
  state: v.union(v.literal("open"), v.literal("closed"), v.literal("merged")),
  draft: v.optional(v.boolean()),
  head_ref: v.optional(v.string()),
  base_ref: v.optional(v.string()),
  head_sha: v.optional(v.string()),
  mergeable: v.optional(v.union(v.boolean(), v.null())),
  mergeable_state: v.optional(v.string()),
  review_decision: v.optional(v.string()),
  author_login: v.string(),
  author_id: v.optional(v.string()),
  // The account this machine's gh is signed in with.
  reader_login: v.optional(v.string()),
  reader_id: v.optional(v.string()),
  // GitHub's own times for the pull request.
  created_at: v.number(),
  updated_at: v.number(),
  checks: v.optional(v.array(prCheckValidator)),
});

/** One look of one watched pull request, or the reason the machine could not make it. */
export const watchedReportValidator = v.object({
  id: v.id("watched_pull_requests"),
  // How long ago the machine looked, by its own clock (contracts/watchedPr lookTimeOf). A look older than the newest one taken changes nothing.
  read_ago_ms: v.number(),
  read: v.optional(watchedReadValidator),
  notes: v.optional(v.array(watchedNoteValidator)),
  problem: v.optional(v.union(v.literal("signed_out"), v.literal("no_access"), v.literal("not_found"), v.literal("rate_limited"))),
});

/** Why polling stopped, as the chip says it. */
export const watchProblemValidator = v.union(v.literal("signed_out"), v.literal("no_access"), v.literal("not_found"), v.literal("rate_limited"));

/** The shepherd's own fields, under the names pull_requests uses, so the one set of wake rules reads either table. */
export const watchedShepherdFields = {
  shepherd_conversation_id: v.optional(v.id("conversations")),
  shepherd_enabled: v.optional(v.boolean()),
  shepherd_task_id: v.optional(v.id("agent_tasks")),
  shepherd_state: v.optional(v.string()),
  shepherd_state_at: v.optional(v.number()),
  shepherd_last_wake_at: v.optional(v.number()),
  shepherd_unheard_at: v.optional(v.number()),
  shepherd_last_wake_reason: v.optional(v.string()),
  shepherd_last_wake_reasons: v.optional(v.array(v.string())),
  shepherd_wake_count: v.optional(v.number()),
  shepherd_pending_reasons: v.optional(v.array(v.string())),
  shepherd_wake_chain_until: v.optional(v.number()),
  shepherd_wakes: v.optional(v.union(v.literal("work"), v.literal("everything"))),
  shepherd_wake_task_id: v.optional(v.id("agent_tasks")),
  shepherd_noise_wakes: v.optional(v.array(v.number())),
};

/** What a session's card keeps of a watched pull request: when its machine last looked, and why it cannot. */
export const watchCardValidator = v.object({
  looked_at: v.number(),
  problem: v.optional(watchProblemValidator),
  // The machine that says so, when it is one that can be asked to sign gh in.
  device_id: v.optional(v.string()),
  // When that machine last said it: written again once every LOOK_REFRESH_MS while the problem lasts.
  problem_at: v.optional(v.number()),
});

/** What a machine says of its gh (devices.gh_watch): owner-only, it may name a private repository. */
export const ghWatchValidator = v.object({
  problem: v.union(v.literal("signed_out"), v.literal("no_access")),
  repos: v.optional(v.array(v.string())),
  at: v.number(),
});

/**
 * A pull request one person's own machine reads through their gh login, in a repository the App does not serve.
 * Theirs alone: workspace is user:<id>, there is no team_id, and no merge, landing, approval or task wait reads it.
 * The shepherd fields are pull_requests' own names, so one set of wake rules reads either table (lib/shepherdRows.ts).
 * docs/architecture/pull-requests.md S7.
 */
export const watchedPullRequestFields = {
  user_id: v.id("users"),
  workspace: v.string(),
  repository: v.string(),
  number: v.number(),
  title: v.string(),
  state: v.union(v.literal("open"), v.literal("closed"), v.literal("merged")),
  author_github_username: v.string(),
  author_github_id: v.optional(v.string()),
  head_ref: v.optional(v.string()),
  base_ref: v.optional(v.string()),
  head_sha: v.optional(v.string()),
  draft: v.optional(v.boolean()),
  mergeable: v.optional(v.union(v.boolean(), v.null())),
  mergeable_state: v.optional(v.string()),
  review_decision: v.optional(v.string()),
  checks: v.optional(v.array(prCheckValidator)),
  checks_state: v.optional(v.string()),
  created_at: v.number(),
  updated_at: v.number(),
  // What was said, newest last and capped, for the briefing; `seen` is every thing already counted as "kind:id@time".
  notes: v.optional(v.array(watchedNoteValidator)),
  seen: v.optional(v.array(v.string())),
  // The machine's time of the newest look taken in, and the server's time of the last write that said it looked.
  read_at: v.number(),
  looked_at: v.number(),
  problem: v.optional(watchProblemValidator),
  // Which machine's problem it is, and the last look of each machine that reported (lib/watchedMachines).
  problem_device: v.optional(v.string()),
  problem_at: v.optional(v.number()),
  machines: v.optional(v.array(v.object({ device_id: v.string(), at: v.number(), problem: v.optional(watchProblemValidator) }))),
  readers: v.optional(watchedReadersValidator),
  ...watchedShepherdFields,
};

/** Spread into the schema, which keeps its line cap. */
export const watchedPullRequestTables = {
  watched_pull_requests: defineTable(watchedPullRequestFields)
    .index("by_user_repository_number", ["user_id", "repository", "number"])
    .index("by_repository_number", ["repository", "number"])
    .index("by_shepherd_conversation", ["shepherd_conversation_id"]),
};
