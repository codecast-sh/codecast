// Slack's message for a huddle, read into what the recorder needs: which
// thread to post the recording notice in, and who has been in the huddle.
//
// Slack posts one message per huddle in the channel it started in (subtype
// `huddle_thread`) and edits it as people join and leave and when it ends, so
// the same huddle arrives first as a message and then as `message_changed`
// events carrying the edited message. Its `room` object holds the huddle: its
// id, when it started and ended, who is in it now (`participants`) and who
// was ever in it (`participant_history`).
//
// The field names are Slack's and undocumented for the Events API, so every
// read here is defensive, and the row keeps the room's field names
// (`room_fields`) so a real huddle shows what Slack actually sent.
import { isTeamMember } from "../privacy";

export type HuddleMessage = {
  room_id: string;
  /** The huddle message's ts: the thread the notice goes in. */
  thread_ts: string;
  participants: string[];
  /** Everyone who was ever in the huddle (falls back to `participants`). */
  participant_history: string[];
  started_at: number | null;
  ended_at: number | null;
  room_fields: string[];
};

const ids = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && /^[UW][A-Z0-9]+$/.test(x)))] : [];

const secondsToMs = (v: unknown): number | null => (typeof v === "number" && v > 0 ? Math.round(v * 1000) : null);

/** The huddle message in a Slack message event (new or edited), or null. */
export function huddleMessageOf(event: any): HuddleMessage | null {
  const msg = event?.subtype === "message_changed" ? event.message : event;
  if (!msg || msg.subtype !== "huddle_thread") return null;
  const room = msg.room;
  if (!room || typeof room !== "object" || typeof room.id !== "string") return null;
  const thread_ts = typeof msg.ts === "string" ? msg.ts : null;
  if (!thread_ts) return null;
  const participants = ids(room.participants);
  const history = ids(room.participant_history);
  const ended = room.has_ended === true || (typeof room.date_end === "number" && room.date_end > 0);
  return {
    room_id: room.id,
    thread_ts,
    participants,
    participant_history: [...new Set([...history, ...participants])],
    started_at: secondsToMs(room.date_start),
    ended_at: ended ? secondsToMs(room.date_end) ?? Date.now() : null,
    room_fields: Object.keys(room).sort().slice(0, 60),
  };
}

/** The notice posted in a huddle's thread when someone records it. */
export function huddleNoticeText(name: string): string {
  return `Codecast is recording this huddle for ${name}.`;
}

/**
 * Keep one row per huddle from Slack's message and its edits, in the
 * connected channel the event arrived through. Called from the Slack event
 * intake (slackSync.ingestEvent) before any mirroring rule, because a huddle
 * is not a line to mirror. Returns whether the event was a huddle.
 */
export async function recordHuddleMessage(
  ctx: { db: any },
  link: { _id: any; team_id: any; workspace_id: string; slack_channel_id: string },
  event: any,
): Promise<boolean> {
  const h = huddleMessageOf(event);
  if (!h) return false;
  const now = Date.now();
  const existing = await ctx.db
    .query("slack_huddles")
    .withIndex("by_workspace_room", (q: any) => q.eq("workspace_id", link.workspace_id).eq("room_id", h.room_id))
    .first();
  // Once Slack has said the huddle ended, it stays ended: an older edit
  // arriving late must not bring it back to life (and announce the person's
  // next huddle in this thread).
  if (existing?.ended_at && !h.ended_at) {
    const history = [...new Set([...existing.participant_history, ...h.participant_history])];
    await ctx.db.patch(existing._id, { participant_history: history, updated_at: now });
    return true;
  }
  const fields = {
    link_id: link._id,
    team_id: link.team_id,
    slack_channel_id: link.slack_channel_id,
    thread_ts: h.thread_ts,
    participants: h.participants,
    participant_history: [...new Set([...(existing?.participant_history ?? []), ...h.participant_history])],
    started_at: h.started_at ?? existing?.started_at ?? now,
    ended_at: h.ended_at ?? undefined,
    room_fields: h.room_fields,
    updated_at: now,
  };
  if (existing) {
    await ctx.db.patch(existing._id, fields);
    for (const id of existing.recordings ?? []) await shareWithHuddle(ctx, id, link.workspace_id, h.participants);
  } else {
    await ctx.db.insert("slack_huddles", { workspace_id: link.workspace_id, room_id: h.room_id, seen_at: now, ...fields });
  }
  return true;
}

/**
 * Let the teammates in a huddle read the recording of it (sd-7532): the
 * Slack people in it now, mapped to codecast accounts (slack_users) and kept
 * only when they are on the recording's team, join its `recorded_people`,
 * the door callRooms.canReadRoomlessCall opens. Only while the recording is
 * live, so someone who joins the huddle after it stopped reads nothing.
 * Nobody outside the team is added: a Slack person with no teammate account
 * has no codecast user to add.
 */
export async function shareWithHuddle(ctx: { db: any }, transcriptId: any, workspaceId: string, slackIds: string[]): Promise<void> {
  const t = await ctx.db.get(transcriptId);
  // rec_shared false is the recorder's own "Only you" (transcripts.setRecordingScope).
  if (!t || t.status !== "live" || t.rec_shared === false || !slackIds.length) return;
  const have = new Set<string>([String(t.started_by), ...(t.recorded_people ?? []).map(String)]);
  const add: any[] = [];
  for (const userId of await slackPeople(ctx, workspaceId, slackIds)) {
    if (have.has(String(userId)) || !(await isTeamMember(ctx, userId, t.team_id))) continue;
    have.add(String(userId));
    add.push(userId);
  }
  if (add.length) await ctx.db.patch(t._id, { recorded_people: [...(t.recorded_people ?? []), ...add] });
}

/** The codecast accounts behind Slack people in a workspace (slack_users). */
async function slackPeople(ctx: { db: any }, workspaceId: string, slackIds: string[]): Promise<any[]> {
  const out: any[] = [];
  for (const slackId of slackIds) {
    const person = await ctx.db
      .query("slack_users")
      .withIndex("by_workspace_user", (q: any) => q.eq("workspace_id", workspaceId).eq("slack_user_id", slackId))
      .first();
    if (person && !person.deleted && person.codecast_user_id) out.push(person.codecast_user_id);
  }
  return out;
}

/** Everyone ever in the Slack huddle a recording announced itself in, as
 *  codecast user ids. Empty for a recording tied to no huddle. */
export async function huddleMemberIds(ctx: { db: any }, t: { slack_huddle_id?: any }): Promise<Set<string>> {
  const huddle = t.slack_huddle_id ? await ctx.db.get(t.slack_huddle_id) : null;
  if (!huddle) return new Set();
  return new Set((await slackPeople(ctx, huddle.workspace_id, huddle.participant_history)).map(String));
}
