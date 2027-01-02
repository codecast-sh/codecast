import { v } from "convex/values";
import { watchCardValidator } from "./watchedPrValidators";

/** What the shepherd's wakes keep on a pull request, apart from the schema's own size (the choice, lib/prWakePlan; the carrier and the noise limit, lib/prWakeBatch). */
export const pullRequestShepherdWakeFields = {
  // What wakes the shepherd: absent or "work" is what needs work, "everything" adds checks going green, an approval without text, bots and edits (lib/prWakePlan).
  shepherd_wakes: v.optional(v.union(v.literal("work"), v.literal("everything"))),
  // The trigger that carried this pull request's last wake: one message for several pull requests runs on the lead's (lib/prWakeBatch).
  shepherd_wake_task_id: v.optional(v.id("agent_tasks")),
  // When a wake that reached nobody was handed over: the comments it stamped (shepherd_listed_at) were never listed to the session. The next wake clears it.
  shepherd_unheard_at: v.optional(v.number()),
  // When the wakes that were only noise went out in the last hour (at most six): the session's hourly limit adds these up.
  shepherd_noise_wakes: v.optional(v.array(v.number())),
  // Every reason the last wake was built from. Rows written before it have only the headline (shepherd_last_wake_reason).
  shepherd_last_wake_reasons: v.optional(v.array(v.string())),
};

/**
 * The card's pull request line (conversations.pr_status): the primary (lib/prCardStatus), the line's own team, which
 * decides who reads it (lib/access prStatusFor), and the other open pull requests the session shepherds, newest first,
 * at most 20, each with its own team.
 */
export const prStatusValidator = v.object({
  pr_id: v.union(v.id("pull_requests"), v.id("watched_pull_requests")),
  repository: v.string(),
  number: v.number(),
  title: v.optional(v.string()),
  state: v.string(),
  at: v.number(),
  team_id: v.optional(v.id("teams")),
  // A pull request read through its owner's own machine, not by the App (watched_pull_requests), has no team: only the
  // session's own person reads its line. `watch` says when that machine last looked and why it cannot.
  watch: v.optional(watchCardValidator),
  others: v.optional(v.array(v.object({
    pr_id: v.union(v.id("pull_requests"), v.id("watched_pull_requests")),
    repository: v.string(),
    number: v.number(),
    title: v.optional(v.string()),
    state: v.string(),
    team_id: v.optional(v.id("teams")),
    watch: v.optional(watchCardValidator),
  }))),
});
