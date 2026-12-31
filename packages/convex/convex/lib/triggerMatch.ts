import { v, type ObjectType } from "convex/values";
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

// What a trigger firing carries (agentTasks.matchTaskTriggers), as one validator: the mutation takes it, and the
// producers' TriggerMatchArgs below comes from it, so the two never drift.
export const triggerMatchArgs = {
  event_type: v.string(),
  action: v.optional(v.string()),
  repository: v.optional(v.string()),
  // Set by the derived PR events (pr_check_failed, pr_approved and the rest),
  // which are always about one pull request. A trigger that names a pr_number
  // fires only for that PR; one that does not still fires for every PR in the
  // repository, which is what the raw GitHub event shorthands rely on.
  pr_number: v.optional(v.number()),
  // The team the event belongs to. An event filter is matched on strings a
  // user chose, and "pr_approved" is a string every team writes, so without
  // this one team's PR activity fires another team's triggers. When it is set
  // only members of that team can be woken. It is omitted only when the
  // webhook could not resolve a team, and then the old behaviour stands.
  team_id: v.optional(v.id("teams")),
  // The source name an ingestion event came from (external-data.md X4). A
  // trigger that names a source fires only for it; one that does not fires
  // for every source its owner can see, like a repository filter.
  source: v.optional(v.string()),
  // The access key of the event's rows. Ingestion events can belong to a
  // personal workspace, which has no team to scope by, so when this is set
  // only an owner the key admits can be woken.
  workspace: v.optional(v.string()),
  // The call a call event is about. A call is readable by its own rule
  // (canReadCall: a recording is its creator's and the teammates' it
  // identified, a private huddle its people's), so only an owner that rule admits can be woken.
  call_id: v.optional(v.id("transcripts")),
  // The channel a chat event landed in: only a trigger watching it fires,
  // and only for an owner who can still read it (canAccessChannel).
  channel_id: v.optional(v.id("chat_channels")),
  // The published page a page_state event is about, and the collection the
  // write landed in: only a trigger watching that page (and, when it names
  // collections, that one) fires, for an owner who may read it there.
  page_id: v.optional(v.id("artifacts")),
  collection: v.optional(v.string()),
  // The session that wrote the line, when one did: it never wakes itself.
  origin_conversation_id: v.optional(v.string()),
  // The one person whose own data the event is about (their mail): only
  // their triggers fire, and only a run whose session is private to them
  // is told event_ref; any other gets redacted_event_ref (sd-5121,
  // lib/personalTriggerRun.ts).
  owner_id: v.optional(v.id("users")),
  redacted_event_ref: v.optional(v.object({ title: v.string() })),
  // A mail event's sender, thread and lane, matched against a trigger's
  // from/thread/lane narrowings (lib/whiskEvents.ts mailFilterAdmits).
  mail: v.optional(v.object({
    from_email: v.string(),
    from_name: v.optional(v.string()),
    thread_id: v.string(),
    lane: v.optional(v.string()),
  })),
  // A text's sender handle and chat guid, matched against a trigger's
  // from/chat narrowings (imessageFilterAdmits).
  imessage: v.optional(v.object({ from_handle: v.string(), chat_guid: v.string() })),
  // What fired, appended to each matched trigger's pending_events so the
  // run knows what woke it. Omitted by the git events, which carry their
  // context in the session they wake.
  event_ref: v.optional(v.object({
    external_event_id: v.optional(v.id("external_events")),
    group_short_id: v.optional(v.string()),
    title: v.string(),
    url: v.optional(v.string()),
    read: v.optional(v.string()),
  })),
};

export type TriggerMatchArgs = ObjectType<typeof triggerMatchArgs>;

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
/** Whether any trigger is armed for this event: the cheap check before any
 *  work a match needs, such as a dedupe receipt or a scheduled match. */
export async function hasArmedTrigger(ctx: { db: any }, args: TriggerMatchArgs): Promise<boolean> {
  const range = (status: "scheduled" | "running") =>
    args.owner_id
      ? ownerTriggers(ctx, status, args.owner_id, args.event_type)
      : args.channel_id
      ? channelTriggers(ctx, status, String(args.channel_id))
      : args.page_id
        ? pageTriggers(ctx, status, String(args.page_id))
        : armedTriggers(ctx, status, args.event_type);
  return Boolean(
    (await range("scheduled").first()) ??
    (args.event_ref ? await range("running").first() : null)
  );
}

export async function scheduleTriggerMatch(
  ctx: { db: any; scheduler: { runAfter: (ms: number, fn: any, args: any) => Promise<any> } },
  args: TriggerMatchArgs,
): Promise<void> {
  if (!(await hasArmedTrigger(ctx, args))) return;
  await ctx.scheduler.runAfter(0, internal.agentTasks.matchTaskTriggers, args);
}
