// Huddle room-key contract, shared by the Convex control plane (callRooms.ts
// authorizes these), the web client (builds keys for chips/huddle buttons),
// and anything else that needs to name a room. A room is a string key, never
// a row; the full semantics live with the authorizer in convex/callRooms.ts.
import { isPerson } from "../team/memberKind";

// Lease timings. The dock heartbeats every CALL_HEARTBEAT_MS while connected;
// readers ignore call_members rows older than CALL_MEMBER_STALE_MS (three
// missed beats plus slack); a ring neither answered nor cancelled within
// CALL_INVITE_TTL_MS reads as expired everywhere.
export const CALL_HEARTBEAT_MS = 15_000;
export const CALL_MEMBER_STALE_MS = 45_000;
export const CALL_INVITE_TTL_MS = 45_000;
// The scribe's own lease, apart from its seat. One user's seat can outlive the
// device that was transcribing (the call moved to their phone, which never
// scribes; every recognizer failed), and a live seat with no words froze the
// room's transcript for 19 minutes (cl-286). The transcribing client beats
// every SCRIBE_BEAT_MS while it has a recognizer open; a scribe silent past
// SCRIBE_LEASE_MS is an orphan any seated client may adopt.
export const SCRIBE_BEAT_MS = 10_000;
export const SCRIBE_LEASE_MS = 30_000;
// A knock at a locked room: the same 45s as a ring, and for the same reason —
// it is a live gesture, not a queued request. Whoever is inside sees it while
// the knocker is still standing there, or not at all.
export const CALL_KNOCK_TTL_MS = 45_000;

// A people room holds at most as many members as a chat group thread,
// because a group thread and the huddle of its members are the same room.
// Nine Convex ids of 32 characters plus separators is ~300 characters, hence
// the key length cap below.
import { MAX_DM_MEMBERS } from "../chat/dm";
export const MAX_ROOM_MEMBERS = MAX_DM_MEMBERS;

/** How many rooms one occupancy read answers for (calls.getRoomOccupancy).
 *  Keys past it are dropped, so a caller puts the rooms it must know first. */
export const MAX_OCCUPANCY_ROOMS = 50;
export const CHANNEL_HUDDLE_WARNING_SIZE = 7;

export function channelHuddleMemberIds(
  kind: string | undefined,
  memberIds: readonly string[] | undefined,
  teammates: readonly ({ _id: string; is_bot?: boolean } | null)[] | undefined,
): string[] | undefined {
  if (kind === "community") return [];
  if (!teammates?.length || ((kind === "private" || kind === "dm") && !memberIds)) return undefined;
  const allowed = kind === "private" || kind === "dm" ? new Set(memberIds) : null;
  return [...new Set(teammates.flatMap((m) => isPerson(m) && (!allowed || allowed.has(String(m._id))) ? [String(m._id)] : []))];
}

export type ChannelBuzz = { memberIds: string[]; wholeTeam: boolean };

/** Who a channel's buzz reaches, the same set calls.startHuddle rings;
 *  undefined until the roster (or a private channel's members) has loaded. */
export function channelBuzzOf(...args: Parameters<typeof channelHuddleMemberIds>): ChannelBuzz | undefined {
  const memberIds = channelHuddleMemberIds(...args);
  if (!memberIds) return undefined;
  const kind = args[0];
  return { memberIds, wholeTeam: kind !== "private" && kind !== "dm" && kind !== "community" };
}

/** The people a channel buzz rings, other than the caller. */
export function buzzRecipients(buzz: ChannelBuzz, viewerId: string | null | undefined): string[] {
  return buzz.memberIds.filter((id) => id !== viewerId);
}

const BUZZ_NAMES_SHOWN = 6;

/**
 * What a channel huddle's start says it reaches, by name. A public channel's
 * buzz rings the whole team, including people who never post there (or are
 * not in the Slack channel it mirrors), so the line says "the whole team" and
 * names them: otherwise their ringing faces read as strangers in the room.
 */
export function channelBuzzLine(buzz: ChannelBuzz, viewerId: string | null | undefined, nameOf: (id: string) => string): string {
  const names = buzzRecipients(buzz, viewerId).map(nameOf);
  if (names.length === 0) return "Nobody else to buzz yet";
  const shown = names.slice(0, BUZZ_NAMES_SHOWN);
  const rest = names.length - shown.length;
  const list = rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown[0];
  return buzz.wholeTeam ? `Buzzes the whole team: ${list}` : `Buzzes ${list}`;
}

const MAX_ROOM_KEY_LENGTH = 400;

export type ParsedRoomKey =
  // A member set: sorted, unique user ids, one or more. `dm:` is the historic
  // prefix — a 1:1 and a group of five are the same shape with different
  // counts, so nothing else in the system needs a second "group" kind. A set
  // of one is a huddle with yourself: its room admits only you.
  | { kind: "dm"; users: string[] }
  | { kind: "channel"; channelId: string }
  | { kind: "session"; conversationId: string }
  // A recording: one person's microphone, not a room anybody can walk into.
  // The key names a uuid the recorder minted and nothing else — it carries no
  // owner, so who may reach it is answered by the transcript row it started
  // (callRooms authorizeRoomMembership). It is a room key only because the
  // whole transcription pipeline — the ASR mint, segments, flush beats,
  // summaries, the calls page — is keyed by one, and reusing that is the
  // entire design.
  | { kind: "rec"; recId: string }
  // A meeting on another platform (Zoom, Google Meet, Teams, Webex, GoTo)
  // that a Recall.ai bot attends for codecast. Like a recording it is not a
  // room anybody walks into: there are no seats, no LiveKit room and no
  // door. Unlike a recording it hears every speaker apart, by name, so its
  // record names voices and its summary attributes them. The id is the
  // meeting_bots row's own uuid; who owns the call is answered by the
  // transcript it started (transcripts.canReadCall).
  | { kind: "meet"; meetId: string };

// A recording id is a uuid this client generated. The parser bounds the shape
// so a key cannot smuggle separators or arbitrary length past it; who owns the
// recording is the server's question, never the key's.
const REC_ID = /^[A-Za-z0-9-]{8,64}$/;

// Ids are opaque strings; the parser enforces shape only — existence and
// authorization are the server's job.
export function parseRoomKey(roomKey: string): ParsedRoomKey | null {
  if (typeof roomKey !== "string" || roomKey.length > MAX_ROOM_KEY_LENGTH) return null;
  const parts = roomKey.split(":");
  if (parts[0] === "dm" && parts.length >= 2 && parts.length <= MAX_ROOM_MEMBERS + 1) {
    const users = parts.slice(1);
    // Canonical order is part of the key's identity: a swapped or repeated
    // form is invalid, not an alias — otherwise one set of people could
    // occupy two rooms.
    for (let i = 0; i < users.length; i++) {
      if (!users[i]) return null;
      if (i > 0 && !(users[i - 1] < users[i])) return null;
    }
    return { kind: "dm", users };
  }
  if (parts[0] === "channel" && parts.length === 2 && parts[1]) {
    return { kind: "channel", channelId: parts[1] };
  }
  if (parts[0] === "session" && parts.length === 2 && parts[1]) {
    return { kind: "session", conversationId: parts[1] };
  }
  if (parts[0] === "rec" && parts.length === 2 && REC_ID.test(parts[1])) {
    return { kind: "rec", recId: parts[1] };
  }
  if (parts[0] === "meet" && parts.length === 2 && REC_ID.test(parts[1])) {
    return { kind: "meet", meetId: parts[1] };
  }
  return null;
}

// The room of a set of people. Order and duplicates do not matter to the
// caller — the key is canonical (sorted, unique) so every side derives the
// identical key without coordination. Two arguments is the 1:1 form.
export function dmRoomKey(...ids: Array<string | string[]>): string {
  return `dm:${roomMemberIds(ids.flat()).join(":")}`;
}

// Sorted unique ids for a people room; the same normalization the parser
// enforces, exposed so a caller can compare member sets without a key.
export function roomMemberIds(ids: string[]): string[] {
  return Array.from(new Set(ids.map(String))).sort();
}

export function channelRoomKey(channelId: string): string {
  return `channel:${channelId}`;
}

export function sessionRoomKey(conversationId: string): string {
  return `session:${conversationId}`;
}

/** The key a recording runs under. The caller mints the id (crypto.randomUUID)
 *  and starts a transcript on it; that transcript is what makes the key theirs. */
export function recRoomKey(recId: string): string {
  return `rec:${recId}`;
}

/** The key a meeting bot's call runs under (meeting_bots.meet_id). */
export function meetRoomKey(meetId: string): string {
  return `meet:${meetId}`;
}

/** The session a room BELONGS to, when it is a session's own room.
 *
 *  This is the one room with a listener who never takes a seat: its agent.
 *  That makes it the exception to two rules written for rooms full of people
 *  — the transcript feeds it live by default (transcripts.withDefaultRoutes),
 *  and one person in it is a conversation rather than someone waiting for an
 *  answer (autoScribe). Both sides ask here so they cannot disagree about
 *  which rooms those exceptions cover. */
export function sessionRoomConversationId(roomKey: string | null | undefined): string | null {
  if (!roomKey) return null;
  const parsed = parseRoomKey(roomKey);
  return parsed?.kind === "session" ? parsed.conversationId : null;
}

/** Is this key a recording rather than a room? Asked on both sides — the server
 *  to shut every live-call door on it, the client to draw a microphone instead
 *  of a telephone. */
export function isRecRoomKey(roomKey: string | null | undefined): boolean {
  return !!roomKey && parseRoomKey(roomKey)?.kind === "rec";
}

/** Is this a meeting a bot attends on another platform? */
export function isMeetRoomKey(roomKey: string | null | undefined): boolean {
  return !!roomKey && parseRoomKey(roomKey)?.kind === "meet";
}

/** A call with no room behind it: a recording or a meeting bot's call. No
 *  seats, no LiveKit room, no open door, no invite or knock, no room chat
 *  claimed from before it began; its owner is the transcript's creator and
 *  its liveness is its own lease (a recording's beat, a bot's status). The
 *  question every "is there a room here" check asks; `isRecRoomKey` stays
 *  the question "is this one microphone that names no voices". */
export function isRoomlessKey(roomKey: string | null | undefined): boolean {
  const kind = roomKey ? parseRoomKey(roomKey)?.kind : undefined;
  return kind === "rec" || kind === "meet";
}

/** The names a call's room points at, as far as the reader is allowed to
 *  know them. Each surface resolves these its own way (the web from its
 *  store, the CLI from the server) and hands them here, so the title rule
 *  itself lives once. */
export type CallPlaceNames = {
  /** The session a session room belongs to. */
  sessionTitle?: string | null;
  /** The people of a people room besides the reader ("Ann, Bo"). */
  peerName?: string | null;
  /** A channel room's name, without the "#". */
  channelName?: string | null;
  /** What a call with no title and no known place is called, when the
   *  surface has a truer word than "Untitled huddle" for it. */
  untitled?: string;
  /** The reader, left out of the people a call is named after: "Huddle
   *  with Cam" to Ann, never "Huddle with Ann, Cam". */
  viewerId?: string | null;
};

/** How many people a call's fallback name lists before it counts the rest. */
const TITLE_PEOPLE_SHOWN = 3;

/** "Huddle with Cam, Bo" from the people who spoke in a call, besides the
 *  reader. A team room's huddle has no place name that tells two of them
 *  apart, and its people do: a column of "Untitled huddle" beside "Call with
 *  Cam" read as though only the DM had anyone in it. First names, as the
 *  history row under the title prints them, and the rest counted. */
function peopleTitle(
  participants: ReadonlyArray<{ id: string; name: string }> | undefined,
  viewerId: string | null | undefined,
  word = "Huddle",
): string | null {
  const names = (participants ?? [])
    .filter((p) => !viewerId || String(p.id) !== String(viewerId))
    .map((p) => (p.name ?? "").split("@")[0].trim().split(/\s+/)[0])
    .filter(Boolean);
  if (!names.length) return null;
  const shown = names.slice(0, TITLE_PEOPLE_SHOWN).join(", ");
  const more = names.length - TITLE_PEOPLE_SHOWN;
  return `${word} with ${shown}${more > 0 ? ` and ${more} more` : ""}`;
}

/** What every surface reads of a call to say whether it is on and how long it ran. */
export type CallClock = { status?: string; started_at: number; ended_at?: number | null; idle_since?: number | null };

/** Is anybody in this call now? A huddle's record stays live for a short
 *  grace after the room empties (convex lib/huddleGrace HUDDLE_GRACE_MS) so a
 *  rejoin carries on the same call; inside it the room is empty and the call
 *  reads as over from the moment the last person hung up. */
export function isCallLive(c: CallClock): boolean {
  return c.status === "live" && !c.ended_at && !c.idle_since;
}

/** How long a call ran, on every surface that lists it (the web's history
 *  and call page, the phone, `cast calls`): `31s` under a minute, `12m`,
 *  `1h 14m`, or `live` while somebody is in it. A call waiting out its grace
 *  ran until its room emptied. One rule, so a call has one length. */
export function callLength(c: CallClock): string {
  const endedAt = c.ended_at ?? c.idle_since;
  if (!endedAt) return "live";
  const sec = Math.max(1, Math.round((endedAt - c.started_at) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ""}`;
}

/** What a call is called on every surface that lists it: its own title, else
 *  the place it happened, else the people in it, else a plain word. Never
 *  the room key: a key is an opaque id that tells a person nothing and costs
 *  an agent tokens. */
export function callDisplayTitle(
  call: { title?: string | null; room_key: string; participants?: ReadonlyArray<{ id: string; name: string }>; screen?: unknown },
  names: CallPlaceNames = {},
): string {
  const title = call.title?.trim();
  if (title) return title;
  const parsed = parseRoomKey(call.room_key);
  if (parsed?.kind === "rec") return call.screen ? "Screen recording" : "Untitled voice note";
  if (parsed?.kind === "meet") return names.untitled ?? peopleTitle(call.participants, names.viewerId, "Meeting") ?? "Untitled meeting";
  if (names.peerName) return `Call with ${names.peerName}`;
  if (parsed?.kind === "session" && names.sessionTitle) return `Huddle in ${names.sessionTitle}`;
  if (parsed?.kind === "channel" && names.channelName) return `Huddle in #${names.channelName}`;
  return names.untitled ?? peopleTitle(call.participants, names.viewerId) ?? "Untitled huddle";
}

// The room a chat channel huddles in. A DM or group thread's identity IS its
// member set, so its huddle is the member-set room — the same room the avatar
// bar's 1:1 ring and the "new huddle" picker reach for the same people. A
// public or private channel has its own standing room.
//
// The roster comes in either form and this function owns the merge — every
// client passes what it has and gets the same key: `memberIds` is the FULL
// roster (viewer included); `otherIds` + `viewerId` is the "everyone but me"
// shape the rails carry (dm_key derived). A DM row whose roster is not known
// yet falls back to the channel room so a chip never points at a wrong key.
//
// `teammateIds` (the caller's current team roster) makes the fallback
// roster-aware: a group thread whose member LEFT the team keeps a stale
// dm_key naming them, and the member-set room would be refused server-side
// ("no shared team") on every surface forever. Such a thread huddles in its
// channel room instead — still one convergent key, and one the remaining
// members are allowed to open.
export function chatRoomKey(channel: {
  id: string;
  kind?: string | null;
  memberIds?: string[] | null;
  otherIds?: string[] | null;
  viewerId?: string | null;
  teammateIds?: string[] | null;
}): string {
  if (channel.kind === "dm") {
    const roster =
      channel.memberIds && channel.memberIds.length >= 2
        ? channel.memberIds
        : channel.viewerId && channel.otherIds?.length
          ? [channel.viewerId, ...channel.otherIds]
          : null;
    if (roster) {
      if (channel.teammateIds) {
        const team = new Set(channel.teammateIds.map(String));
        team.add(String(channel.viewerId ?? ""));
        if (roster.some((id) => !team.has(String(id)))) {
          return channelRoomKey(channel.id);
        }
      }
      return dmRoomKey(roster);
    }
  }
  return channelRoomKey(channel.id);
}

// An agent in a call (convex/callFace.ts, infra/call-face-worker): its Tavus
// face joins the LiveKit room under this prefix and the agent's conversation
// id, and the worker hosting it joins under LiveKit's own `agent-<job>`, which
// carries the agent's voice when no face could be seated. People join under
// their user id, so a client tells either apart from a person by identity alone.
const AGENT_FACE_PREFIX = "agent:";
export function agentFaceIdentity(conversationId: string): string {
  return `${AGENT_FACE_PREFIX}${conversationId}`;
}
/** The conversation an agent's face speaks for; null for anyone else,
 *  the worker's own `agent-<job>` included. */
export function agentFaceConversationId(identity: string): string | null {
  return identity.startsWith(AGENT_FACE_PREFIX) ? identity.slice(AGENT_FACE_PREFIX.length) || null : null;
}
export function isAgentFaceIdentity(identity: string): boolean {
  return /^agent[:-]/.test(identity);
}

/**
 * Whether taking a seat in this room answers a ring into it. A channel or
 * session room is a call for every seat in it. A people room only for a seat
 * the person chose (a deliberate join, or stepping into a burst): a burst
 * seats its listener without asking, and a ring into that room is the
 * question of whether to make it a call.
 */
export function seatAnswersRing(roomKey: string, join: { deliberate?: boolean; walkieJoin?: boolean }): boolean {
  return parseRoomKey(roomKey)?.kind !== "dm" || !!join.deliberate || !!join.walkieJoin;
}
