import { internalMutation, query } from "./functions";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { canTeamMemberReadSummary, isTeamMember } from "./privacy";
import { nameColumn, personNamer } from "./lib/personNaming";

export const recordTeamActivity = internalMutation({
  args: {
    team_id: v.id("teams"),
    actor_user_id: v.id("users"),
    event_type: v.union(
      v.literal("session_started"),
      v.literal("session_completed"),
      v.literal("commit_pushed"),
      v.literal("member_joined"),
      v.literal("member_left"),
      v.literal("pr_created"),
      v.literal("pr_merged")
    ),
    title: v.string(),
    description: v.optional(v.string()),
    related_conversation_id: v.optional(v.id("conversations")),
    related_commit_sha: v.optional(v.string()),
    related_pr_id: v.optional(v.id("pull_requests")),
    metadata: v.optional(v.object({
      duration_ms: v.optional(v.number()),
      message_count: v.optional(v.number()),
      git_branch: v.optional(v.string()),
      files_changed: v.optional(v.number()),
      insertions: v.optional(v.number()),
      deletions: v.optional(v.number()),
    })),
  },
  handler: async (ctx, args) => {
    const activityId = await ctx.db.insert("team_activity_events", {
      team_id: args.team_id,
      actor_user_id: args.actor_user_id,
      event_type: args.event_type,
      title: args.title,
      description: args.description,
      timestamp: Date.now(),
      related_conversation_id: args.related_conversation_id,
      related_commit_sha: args.related_commit_sha,
      related_pr_id: args.related_pr_id,
      metadata: args.metadata,
    });

    return activityId;
  },
});

// Sessions one page of the feed may check (a read and a visibility check each).
const SESSION_CHECKS_PER_CALL = 300;

export const getTeamActivityFeed = query({
  args: {
    team_id: v.id("teams"),
    event_type_filter: v.optional(v.union(
      v.literal("session_started"),
      v.literal("session_completed"),
      v.literal("commit_pushed"),
      v.literal("member_joined"),
      v.literal("member_left"),
      v.literal("pr_created"),
      v.literal("pr_merged")
    )),
    actor_filter: v.optional(v.id("users")),
    limit: v.optional(v.number()),
    cursor: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const authUserId = await getAuthUserId(ctx);
    if (!authUserId) {
      throw new Error("Not authenticated");
    }

    if (!(await isTeamMember(ctx, authUserId, args.team_id))) {
      throw new Error("Not a member of this team");
    }

    const limit = Math.max(1, Math.min(args.limit ?? 50, 200));
    const targetSize = limit + 1;
    const batchSize = Math.max(100, targetSize * 2);
    const maxScans = 8;

    const events: Array<any> = [];
    // One read and one check per session, however many events it has.
    const readableByConversation = new Map<string, boolean>();
    let outOfBudget = false;
    let scanCursor = args.cursor;
    let exhausted = false;

    for (let i = 0; i < maxScans && events.length < targetSize && !exhausted; i++) {
      const batch = await ctx.db
        .query("team_activity_events")
        .withIndex("by_team_timestamp", (q) =>
          scanCursor !== undefined
            ? q.eq("team_id", args.team_id).lt("timestamp", scanCursor)
            : q.eq("team_id", args.team_id)
        )
        .order("desc")
        .take(batchSize);

      if (batch.length === 0) {
        exhausted = true;
        break;
      }

      for (const event of batch) {
        if (args.event_type_filter && event.event_type !== args.event_type_filter) continue;
        if (args.actor_filter && event.actor_user_id.toString() !== args.actor_filter.toString()) continue;
        // An event about a session carries its title, which the team may read
        // only while the session is shared with it. Recorded for every session
        // routed to the team, private ones included, so the read decides.
        if (event.related_conversation_id && event.actor_user_id.toString() !== authUserId.toString()) {
          const key = String(event.related_conversation_id);
          let readable = readableByConversation.get(key);
          if (readable === undefined) {
            // A read budget: past it the page ends here and the cursor resumes,
            // so many distinct private sessions cannot pass Convex's read limit.
            if (readableByConversation.size >= SESSION_CHECKS_PER_CALL) { outOfBudget = true; break; }
            const conv = await ctx.db.get(event.related_conversation_id);
            readable = !!conv && (await canTeamMemberReadSummary(ctx, authUserId, conv));
            readableByConversation.set(key, readable);
          }
          if (!readable) continue;
        }
        events.push(event);
        if (events.length >= targetSize) break;
      }

      if (outOfBudget) break;
      scanCursor = batch[batch.length - 1].timestamp;
      if (batch.length < batchSize) {
        exhausted = true;
      }
    }

    const hasMore = events.length > limit || (outOfBudget && events.length > 0);
    const paginatedEvents = hasMore ? events.slice(0, limit) : events;

    const namer = personNamer(ctx, authUserId);
    const eventsWithActors = await Promise.all(
      paginatedEvents.map(async (event) => {
        const actor = (await ctx.db.get(event.actor_user_id)) as any;
        return {
          ...event,
          actor: actor ? {
            _id: actor._id,
            name: await nameColumn(namer, actor),
            display_name: actor.name?.trim() ? undefined : await namer.name(actor),
            email: await namer.address(actor),
          } : null,
        };
      })
    );

    return {
      events: eventsWithActors,
      hasMore,
      nextCursor: hasMore && paginatedEvents.length > 0
        ? paginatedEvents[paginatedEvents.length - 1].timestamp
        : undefined,
    };
  },
});
