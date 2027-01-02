import { v } from "convex/values";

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
 * What decides who reads a pull request's line on the session's card (lib/access prStatusFor): the line's own team,
 * and the other open pull requests the session shepherds, newest first, at most 20 (lib/prCardStatus), each with its
 * own team.
 */
export const prStatusReadFields = {
  team_id: v.optional(v.id("teams")),
  others: v.optional(v.array(v.object({
    pr_id: v.id("pull_requests"),
    repository: v.string(),
    number: v.number(),
    title: v.optional(v.string()),
    state: v.string(),
    team_id: v.optional(v.id("teams")),
  }))),
};
