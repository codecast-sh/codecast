import { v, type Infer } from "convex/values";

// What an event trigger waits for. One validator, imported by the schema, the
// trigger revisions snapshot and every agentTasks mutation that writes one,
// because five hand-copied v.object literals had to grow a field in lockstep
// each time a filter learned a new narrowing.
//
// event_type is a trigger name (shared/contracts/triggerEvents.ts) or a raw
// webhook kind. repository and pr_number narrow the pull request events;
// source narrows the ingestion events to one event_sources name
// (docs/architecture/external-data.md X4); channel_id names the one team
// channel a chat_message trigger watches (an id once stored; a "#name" ref is
// resolved and access-checked at save by agentTasks.storedEventFilter);
// page_id names the one published page a page_state trigger watches.
export const eventFilterValidator = v.object({
  event_type: v.string(),
  action: v.optional(v.string()),
  repository: v.optional(v.string()),
  pr_number: v.optional(v.number()),
  source: v.optional(v.string()),
  channel_id: v.optional(v.string()),
  // The published page a page_state trigger watches (an artifact id once
  // stored; a slug or path is resolved and access-checked at save), and the
  // collections it narrows to: absent means every collection the owner reads.
  page_id: v.optional(v.string()),
  collections: v.optional(v.array(v.string())),
  // A mail trigger's narrowings (whiskEvents.ts): the sender (an address,
  // "@domain", or a word of the name or address), one thread, one Whisk lane.
  from: v.optional(v.string()),
  thread: v.optional(v.string()),
  lane: v.optional(v.string()),
  // An imessage trigger's chat (its guid, imsgEvents.ts); `from` is a handle there.
  chat: v.optional(v.string()),
});

export type EventFilter = Infer<typeof eventFilterValidator>;

/**
 * The event a firing carried, held on the trigger until a run claims it (X4).
 * Quoted to the run as data, never as instructions: its title is text a
 * product sent.
 */
export const pendingEventValidator = v.object({
  external_event_id: v.optional(v.id("external_events")),
  group_short_id: v.optional(v.string()),
  event_type: v.string(),
  title: v.string(),
  url: v.optional(v.string()),
  at: v.number(),
  /** Fired while a run held the trigger, so that run never saw it: completion re-arms for it. */
  after_claim: v.optional(v.boolean()),
  /** The session that wrote the line a chat event is about: a run resolved into that same session drops it. */
  origin_conversation_id: v.optional(v.string()),
  /** The command that reads what fired (a mail thread's `whisk read <id>`),
   *  built by codecast, so the frame shows it outside the quoted title. */
  read: v.optional(v.string()),
});

export type PendingEvent = Infer<typeof pendingEventValidator>;
