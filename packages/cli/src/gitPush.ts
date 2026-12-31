/**
 * The start of every git push codecast makes for itself (a landing, a run's branch, a snapshot). A person's
 * push.followTags would send their tags with it, and makes git look up every ref origin has first: in a checkout with
 * 18,000 of them on origin a push that takes 4 seconds never ended, and in a partial clone each ref it lacks is a
 * fetch of its own (ct-117143).
 */
export const GIT_PUSH = ["push", "--no-follow-tags"] as const;
