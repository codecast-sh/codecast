import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";

/**
 * The standing triggers armed on one event name, in one status. A firing reads
 * only these (agentTasks.matchTaskTriggers), and a producer asks the same
 * question before it schedules one.
 */
export function armedTriggers(ctx: { db: any }, status: "scheduled" | "running", eventType: string) {
  return ctx.db
    .query("agent_tasks")
    .withIndex("by_status_event_type", (q: any) => q.eq("status", status).eq("event_filter.event_type", eventType));
}

/** The standing triggers watching one chat channel, in one status. A chat
 *  line reads only these, so a channel nobody watches costs one empty range. */
export function channelTriggers(ctx: { db: any }, status: "scheduled" | "running", channelId: string) {
  return ctx.db
    .query("agent_tasks")
    .withIndex("by_channel_status", (q: any) => q.eq("event_filter.channel_id", channelId).eq("status", status));
}

/** The standing triggers watching one published page, in one status. */
export function pageTriggers(ctx: { db: any }, status: "scheduled" | "running", pageId: string) {
  return ctx.db
    .query("agent_tasks")
    .withIndex("by_page_status", (q: any) => q.eq("event_filter.page_id", pageId).eq("status", status));
}

/** One person's standing triggers armed on one event name: a personal event
 *  (their own mail) reads only these. */
export function ownerTriggers(ctx: { db: any }, status: "scheduled" | "running", userId: Id<"users">, eventType: string) {
  return ctx.db
    .query("agent_tasks")
    .withIndex("by_user_status", (q: any) => q.eq("user_id", userId).eq("status", status))
    .filter((q: any) => q.eq(q.field("event_filter.event_type"), eventType));
}

export type TriggerMatchArgs = {
  event_type: string;
  action?: string;
  repository?: string;
  pr_number?: number;
  team_id?: Id<"teams">;
  source?: string;
  workspace?: string;
  call_id?: Id<"transcripts">;
  channel_id?: Id<"chat_channels">;
  page_id?: Id<"artifacts">;
  collection?: string;
  origin_conversation_id?: string;
  owner_id?: Id<"users">;
  redacted_event_ref?: { title: string };
  mail?: { from_email: string; from_name?: string; thread_id: string; lane?: string };
  imessage?: { from_handle: string; chat_guid: string };
  event_ref?: {
    external_event_id?: Id<"external_events">;
    group_short_id?: string;
    title: string;
    url?: string;
    read?: string;
  };
};

/**
 * Schedule a trigger match for an event, only when some trigger is armed on its
 * name. Every GitHub delivery fires one (check_run alone is thousands an hour)
 * and almost none have a trigger waiting, so an unconditional job per event
 * spent a scheduler slot to read an empty index range. A running trigger counts
 * only for an event that carries a ref, matching what the firing reads. A
 * chat line asks by its channel, so a busy team whose one channel has a source
 * schedules nothing for lines in its other channels. A page-state write asks
 * by its page the same way, so a busy poll nobody watches schedules nothing.
 */
export async function scheduleTriggerMatch(
  ctx: { db: any; scheduler: { runAfter: (ms: number, fn: any, args: any) => Promise<any> } },
  args: TriggerMatchArgs,
): Promise<void> {
  const range = (status: "scheduled" | "running") =>
    args.owner_id
      ? ownerTriggers(ctx, status, args.owner_id, args.event_type)
      : args.channel_id
      ? channelTriggers(ctx, status, String(args.channel_id))
      : args.page_id
        ? pageTriggers(ctx, status, String(args.page_id))
        : armedTriggers(ctx, status, args.event_type);
  const armed =
    (await range("scheduled").first()) ??
    (args.event_ref ? await range("running").first() : null);
  if (!armed) return;
  await ctx.scheduler.runAfter(0, internal.agentTasks.matchTaskTriggers, args);
}
