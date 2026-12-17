// Recall.ai, the service whose bots attend meetings on other platforms for
// codecast (Zoom, Google Meet, Microsoft Teams, Webex, GoTo). Everything here
// is pure or a thin fetch, so the rules are testable without Recall: which
// links a bot can join, what we ask Recall for, how its webhooks are verified,
// and how its events read as codecast's call vocabulary. The table and the
// webhook handlers live in meetingBots.ts.
//
// Codecast's own Recall workspace is pay-as-you-go in us-west-2. Keys are
// region scoped: a key from another region fails exactly like a revoked one.

export const RECALL_API_BASE = "https://us-west-2.recall.ai";

export const RECALL_STATUS_PATH = "/api/webhooks/recall";
export const RECALL_REALTIME_PATH = "/api/webhooks/recall/realtime";

export { MEETING_PLATFORM_NAMES, parseMeetingUrl, type MeetingPlatform } from "@codecast/shared/contracts/meetingLinks";
import { MEETING_CHAT_LIMIT, parseMeetingUrl, type MeetingPlatform } from "@codecast/shared/contracts/meetingLinks";

// How long a bot waits for the meeting and stays after it (shared, since the
// app's Send bot review shows them).
export { BOT_EVERYONE_LEFT_TIMEOUT_S, BOT_MAX_RECORDING_S, BOT_NOONE_JOINED_TIMEOUT_S } from "@codecast/shared/contracts/meetingLinks";
import { BOT_EVERYONE_LEFT_TIMEOUT_S, BOT_MAX_RECORDING_S, BOT_NOONE_JOINED_TIMEOUT_S } from "@codecast/shared/contracts/meetingLinks";

export const BOT_NAME = "Codecast Notetaker";

/** Words in the names other vendors' notetaker bots join under (Otter.ai,
 *  Fireflies.ai Notetaker, Read.ai, Fathom Notetaker, tl;dv Recorder, Gong's
 *  recorder, ...), as Recall's bot detection matches them: case-insensitive
 *  substrings. A word that is also a surname or part of a room's name (Gong,
 *  Assembly Hall) makes a person read as a bot and the bot leave them
 *  unrecorded, so a vendor is named only by what its bot alone carries. */
export const NOTETAKER_NAME_MATCHES = [
  "notetaker",
  "note taker",
  "otter.ai",
  "fireflies",
  "read.ai",
  "fathom",
  "tl;dv",
  "tldv",
  "avoma",
  "sembly ai",
  "meetgeek",
  "bluedot",
  "tactiq",
  "recorder",
];

/** Whether a meeting participant is another vendor's notetaker: a name
 *  carrying one of the words above that is not a codecast bot. */
export function isOtherNotetaker(name: string | null | undefined): boolean {
  const n = (name ?? "").trim().toLowerCase();
  if (!n || n === BOT_NAME.toLowerCase()) return false;
  return NOTETAKER_NAME_MATCHES.some((m) => n.includes(m));
}

/** Bot creation body. `meetId` rides as metadata so every webhook names the
 *  meeting_bots row it belongs to without a lookup by Recall's id racing the
 *  create's own answer. */
export function recallBotBody(args: {
  meetId: string;
  meetingUrl: string;
  siteUrl: string;
  botName?: string;
  joinAt?: number;
}): Record<string, unknown> {
  return {
    meeting_url: args.meetingUrl,
    bot_name: (args.botName || BOT_NAME).slice(0, 100),
    ...(args.joinAt ? { join_at: new Date(args.joinAt).toISOString() } : {}),
    automatic_leave: {
      everyone_left_timeout: { timeout: BOT_EVERYONE_LEFT_TIMEOUT_S },
      noone_joined_timeout: BOT_NOONE_JOINED_TIMEOUT_S,
      // The hard limit: no meeting is recorded, or billed, past this.
      in_call_recording_timeout: BOT_MAX_RECORDING_S,
      // Everyone left but other notetakers, which keep each other company:
      // Recall's own check leaves once every participant still in is a bot
      // by name. Another notetaker already in when the bot arrives is
      // codecast's check (meetingBotsPresence.applyParticipantJoin), since Recall
      // leaves only when no person is left.
      bot_detection: {
        using_participant_names: {
          matches: NOTETAKER_NAME_MATCHES,
          activate_after: 120,
          timeout: BOT_EVERYONE_LEFT_TIMEOUT_S,
        },
      },
    },
    recording_config: {
      transcript: {
        provider: {
          // The default mode (prioritize_accuracy) holds lines back by
          // minutes; low latency lands each finished line in seconds at the
          // same price. English only.
          recallai_streaming: { language_code: "en", mode: "prioritize_low_latency" },
        },
        // One audio stream per speaker where the platform offers it, so who
        // said what is the platform's fact rather than a guess.
        diarization: { use_separate_streams_when_available: true },
      },
      realtime_endpoints: [
        {
          type: "webhook",
          url: `${args.siteUrl.replace(/\/$/, "")}${RECALL_REALTIME_PATH}`,
          events: ["transcript.data", "participant_events.join", "participant_events.chat_message"],
        },
      ],
    },
    metadata: { meet_id: args.meetId },
  };
}

export type MeetingBotStatus =
  | "requested"
  | "scheduled"
  | "joining"
  | "waiting_room"
  | "in_call"
  | "recording"
  | "ended"
  | "failed"
  | "cancelled";

/** Statuses after which nothing more happens to a bot. */
export const MEETING_BOT_FINAL: ReadonlySet<MeetingBotStatus> = new Set(["ended", "failed", "cancelled"]);

/** Where each status sits in a bot's life. Recall's webhooks can arrive
 *  twice or out of order (a retried joining after in_call, a recording after
 *  the read-back sweep ended the bot), so a status only ever moves forward;
 *  the final ones share the last place, and the first to land stays. A host
 *  pausing the recording (in_call_not_recording after recording) is dropped
 *  with them: the row keeps saying recording, and the call stays open, since
 *  a webhook delivered late looks the same and must not undo the recording. */
const STATUS_ORDER: Record<MeetingBotStatus, number> = {
  requested: 0,
  scheduled: 1,
  joining: 2,
  waiting_room: 3,
  in_call: 4,
  recording: 5,
  ended: 6,
  failed: 6,
  cancelled: 6,
};

/** Whether a bot at `from` may move to `to`. */
export function statusMovesForward(from: string, to: MeetingBotStatus): boolean {
  const at = STATUS_ORDER[from as MeetingBotStatus];
  return at === undefined || STATUS_ORDER[to] > at;
}

/** A Recall status webhook event as our status, or null for events that do
 *  not change it (breakout rooms, permission granted). `bot.call_ended` is
 *  the end of the call; `bot.done` only says media is ready afterwards. */
export function statusFromRecallEvent(event: string): MeetingBotStatus | null {
  switch (event) {
    case "bot.joining_call":
      return "joining";
    case "bot.in_waiting_room":
      return "waiting_room";
    case "bot.in_call_not_recording":
      return "in_call";
    case "bot.in_call_recording":
      return "recording";
    case "bot.call_ended":
    case "bot.done":
      return "ended";
    case "bot.fatal":
    case "bot.recording_permission_denied":
      return "failed";
    default:
      return null;
  }
}

/** Recall's sub_code in words a person reads on the call row. Codes are not
 *  a closed set, so anything unknown is shown as Recall's own words. */
export function recallSubCodeWords(subCode: string | null | undefined): string | undefined {
  if (!subCode) return undefined;
  const known: Record<string, string> = {
    call_ended_by_host: "The host ended the meeting.",
    call_ended_by_platform_idle: "The meeting platform closed the idle meeting.",
    call_ended_by_platform_max_length: "The meeting hit the platform's length limit.",
    call_ended_by_platform_waiting_room_timeout: "Nobody let the bot in from the waiting room.",
    timeout_exceeded_waiting_room: "Nobody let the bot in from the waiting room.",
    timeout_exceeded_noone_joined: "Nobody joined the meeting.",
    timeout_exceeded_everyone_left: "Everyone left the meeting.",
    timeout_exceeded_silence_detected: "The meeting was silent for an hour.",
    timeout_exceeded_only_bots_detected_using_participant_events: "Only bots were left in the meeting.",
    timeout_exceeded_only_bots_detected_using_participant_names: "Only bots were left in the meeting.",
    timeout_exceeded_in_call_recording: "The bot reached its four-hour limit.",
    bot_kicked_from_call: "Someone removed the bot from the meeting.",
    bot_kicked_from_waiting_room: "The bot was turned away from the waiting room.",
    bot_received_leave_call: "The bot was told to leave.",
    meeting_not_found: "The meeting link did not lead to a meeting.",
    meeting_not_started: "The meeting had not started.",
    meeting_requires_sign_in: "The meeting only lets signed-in accounts join.",
    meeting_link_expired: "The meeting link has expired.",
    meeting_link_invalid: "The meeting link is not valid.",
    meeting_password_incorrect: "The meeting password in the link was wrong.",
    meeting_locked: "The meeting was locked.",
    meeting_full: "The meeting was full.",
    zoom_local_recording_request_denied_by_host: "The host refused to let the bot record.",
    zoom_local_recording_disabled: "Recording is turned off for this Zoom account.",
    recording_permission_denied: "The host refused to let the bot record.",
  };
  return known[subCode] ?? subCode.replace(/_/g, " ");
}

/** An agent's reply as one chat message in the meeting: markdown reduced to
 *  the plain text a meeting chat shows, cut at a word near the platform's
 *  limit. Null where the platform gives bots no chat or nothing is left. */
export function meetingChatText(text: string, platform: string): string | null {
  const limit = MEETING_CHAT_LIMIT[platform as MeetingPlatform];
  if (!limit) return null;
  const plain = (text ?? "")
    .replace(/```[a-z]*\n?([\s\S]*?)```/gi, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!plain) return null;
  if (plain.length <= limit) return plain;
  const cut = plain.slice(0, limit - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > limit * 0.6 ? cut.slice(0, at) : cut).trimEnd()}…`;
}

/** What the bot says in the meeting's chat once it is in: everyone there,
 *  outside attendees included, is told the meeting is recorded and for whom,
 *  and how to stop it. */
export function announcementText(senderName: string | null | undefined): string {
  const who = (senderName ?? "").trim();
  return `${BOT_NAME} is recording and transcribing this meeting${who ? ` for ${who.slice(0, 80)}` : ""}. It leaves if removed.`;
}

/** Post lines in the meeting's chat as the bot, on platforms that give bots
 *  a chat. Whether every line went out. */
export async function sayAsBot(
  apiKey: string,
  bot: { bot_id?: string; platform: string; meet_id: string },
  texts: string[],
): Promise<boolean> {
  let ok = true;
  for (const raw of texts) {
    const message = meetingChatText(raw, bot.platform);
    if (!message || !bot.bot_id) continue;
    const res = await recallFetch(apiKey, `/api/v1/bot/${bot.bot_id}/send_chat_message/`, {
      method: "POST",
      body: { to: "everyone", message },
    });
    if (!res.ok) {
      ok = false;
      console.warn(`[meetingBots] chat to ${bot.meet_id} failed: ${res.status} ${res.error}`);
    }
  }
  return ok;
}

export type RecallParticipant = {
  id: number | string;
  name?: string | null;
  email?: string | null;
  is_host?: boolean | null;
};

/** The speaker id a Recall participant is filed under on the call record
 *  when no teammate matched them: stable per bot, so one person speaking
 *  twice is one entry in the roster. */
export function recallSpeakerId(botId: string, participant: RecallParticipant): string {
  return `recall:${botId}:${participant.id}`;
}

/** A transcript.data event's words as one call line, timed on the call's
 *  clock (ms since the transcript began). `offsetMs` is how far into Recall's
 *  recording the transcript began, since Recall times words from the start of
 *  its own recording. Null when there are no words. */
export function lineFromTranscriptData(
  data: { words?: Array<{ text?: string; start_timestamp?: { relative?: number } | null; end_timestamp?: { relative?: number } | null }> },
  offsetMs: number,
): { text: string; t0: number; t1: number } | null {
  const words = (data.words ?? []).filter((w) => (w.text ?? "").trim());
  if (!words.length) return null;
  const text = words.map((w) => w.text!.trim()).join(" ").replace(/\s+([,.!?;:])/g, "$1");
  const start = words[0].start_timestamp?.relative ?? 0;
  const last = words[words.length - 1];
  const end = last.end_timestamp?.relative ?? last.start_timestamp?.relative ?? start;
  const t0 = Math.max(0, Math.round(start * 1000) - offsetMs);
  return { text, t0, t1: Math.max(t0, Math.round(end * 1000) - offsetMs) };
}

// ── Request verification ───────────────────────────────────────────────────
//
// Recall signs every webhook, real-time webhook and websocket upgrade with
// the workspace verification secret, Standard Webhooks style: HMAC-SHA256 of
// `${webhook-id}.${webhook-timestamp}.${body}` keyed by the base64 part of a
// `whsec_` secret, sent as space-separated `v1,<base64>` signatures. Older
// Svix endpoints send the same scheme under svix-* headers.

export const RECALL_SIGNATURE_TOLERANCE_S = 5 * 60;

function header(headers: Headers, name: string): string | null {
  return headers.get(`webhook-${name}`) ?? headers.get(`svix-${name}`);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: ArrayBuffer): string {
  let bin = "";
  const view = new Uint8Array(bytes);
  for (let i = 0; i < view.length; i++) bin += String.fromCharCode(view[i]);
  return btoa(bin);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function recallSignature(secret: string, id: string, timestamp: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    base64ToBytes(secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return bytesToBase64(sig);
}

/** Whether a request really came from Recall: a valid signature over this
 *  body, made within the tolerance window (a captured request replayed later
 *  fails). Returns the message id, which a handler may use to dedupe. */
export async function verifyRecallRequest(args: {
  secret: string | undefined;
  headers: Headers;
  body: string;
  nowMs?: number;
}): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
  if (!args.secret || !args.secret.startsWith("whsec_")) return { ok: false, reason: "no verification secret configured" };
  const id = header(args.headers, "id");
  const timestamp = header(args.headers, "timestamp");
  const signatures = header(args.headers, "signature");
  if (!id || !timestamp || !signatures) return { ok: false, reason: "unsigned request" };
  const ts = Number(timestamp);
  const now = (args.nowMs ?? Date.now()) / 1000;
  if (!Number.isFinite(ts) || Math.abs(now - ts) > RECALL_SIGNATURE_TOLERANCE_S) return { ok: false, reason: "stale signature" };
  const expected = await recallSignature(args.secret, id, timestamp, args.body);
  const match = signatures
    .split(" ")
    .map((s) => s.split(",")[1] ?? "")
    .some((s) => constantTimeEqual(s, expected));
  return match ? { ok: true, id } : { ok: false, reason: "bad signature" };
}

// ── API calls ──────────────────────────────────────────────────────────────

export type RecallResult<T> =
  | { ok: true; data: T }
  // `retry`: the failure may pass (no warm bot free this minute, a 5xx, a rate
  // limit), so the same request is worth asking again shortly.
  | { ok: false; status: number; retry: boolean; error: string };

export async function recallFetch<T>(
  apiKey: string,
  path: string,
  init: { method?: string; body?: unknown; idempotencyKey?: string } = {},
): Promise<RecallResult<T>> {
  let res: Response;
  try {
    res = await fetch(`${RECALL_API_BASE}${path}`, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Token ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(init.idempotencyKey ? { "Idempotency-Key": init.idempotencyKey } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch (e) {
    return { ok: false, status: 0, retry: true, error: e instanceof Error ? e.message : String(e) };
  }
  const text = await res.text();
  if (res.ok) {
    try {
      return { ok: true, data: (text ? JSON.parse(text) : {}) as T };
    } catch {
      return { ok: true, data: {} as T };
    }
  }
  const retry = res.status === 507 || res.status === 429 || res.status >= 500;
  return { ok: false, status: res.status, retry, error: text.slice(0, 500) || res.statusText };
}

// ── Creating a bot once ────────────────────────────────────────────────────
//
// A create that fails may still have made a bot: Recall can answer 5xx, or
// the connection can drop, after the bot exists. Asking again would send a
// second bot into the meeting. Two guards, after Recall's idempotency rules
// (docs.recall.ai/reference/idempotency):
//   - every create carries an Idempotency-Key, the row's meet_id, so a
//     repeat Recall is still answering or already answered returns that
//     answer and its bot instead of making another (for an hour)
//   - after a failure that may have made a bot, the bots tagged with the
//     row's meet_id are listed, and one found is adopted rather than retried
// Recall keeps a 500 as the key's answer for an hour, so once the list shows
// no bot was made, the next attempt needs a key of its own.

/** The key a create attempt is sent with: the meet_id, then the meet_id and
 *  a generation number once a 500 used one up. */
export function createKeyFor(meetId: string, generation: number): string {
  return generation > 0 ? `${meetId}:${generation}` : meetId;
}

/** Whether a failed create may have made a bot anyway, so the bots tagged
 *  with its meet_id must be looked at before asking again. A 507 (no warm
 *  bot free), 429 or 4xx was refused before anything was made. */
export function createMayHaveMadeBot(status: number): boolean {
  return status === 0 || status === 409 || (status >= 500 && status !== 507);
}

/** Whether Recall stored this failure as the key's answer, so the same key
 *  would only repeat it. Gateway errors (502-504) come from in front of
 *  Recall's API and are not stored; 507 and 429 are documented as not
 *  stored; a 409 means the first request is still running. */
export function createFailureUsesUpKey(status: number): boolean {
  return status >= 500 && ![502, 503, 504, 507].includes(status);
}

type ListedBot = { id: string; metadata?: { meet_id?: string } | null };

/** The bots Recall has tagged with this meet_id. Each is checked against the
 *  meet_id itself as well as by Recall's filter: what is found may be taken
 *  back out of its meeting, so a filter Recall ever ignored must not reach
 *  another meeting's bot. */
export function botsOfMeet(listed: ListedBot[] | undefined, meetId: string): Array<{ id: string }> {
  return (listed ?? []).filter((b) => b?.id && b.metadata?.meet_id === meetId).map((b) => ({ id: b.id }));
}

export async function recallBotsForMeet(apiKey: string, meetId: string): Promise<RecallResult<Array<{ id: string }>>> {
  const res = await recallFetch<{ results?: ListedBot[] }>(
    apiKey,
    `/api/v1/bot/?metadata__meet_id=${encodeURIComponent(meetId)}`,
  );
  return res.ok ? { ok: true, data: botsOfMeet(res.data.results, meetId) } : res;
}

/** A 409 that says the key's first request is still running, which is worth
 *  asking again for its answer. Any other 409 is stored as the key's answer
 *  and would only repeat. */
export function createStillRunning(status: number, error: string): boolean {
  return status === 409 && /another request with this idempotency-key is being processed/i.test(error);
}

// ── Reading a bot back ─────────────────────────────────────────────────────

export type RecallBotEvent = { code?: string | null; sub_code?: string | null; created_at?: string | null };

/** A bot as GET /bot/{id} returns it: its status changes, oldest first, are
 *  the same events the status webhook delivers one at a time. */
export type RecallBotSnapshot = { id: string; status_changes?: RecallBotEvent[] | null };

/** The bot's latest status as the webhook event it would have been, for a
 *  bot whose webhooks were missed. Null when Recall lists no status yet. */
export function latestRecallEvent(bot: RecallBotSnapshot): { event: string; sub_code?: string; at?: number } | null {
  const changes = (bot.status_changes ?? []).filter((c) => c?.code);
  if (!changes.length) return null;
  // `done` follows `call_ended` and says nothing new about the call, but it
  // is what starts the video copy, so the latest change is the one applied.
  // Its reason is the newest one given: done carries none, and the reason the
  // call ended rides on call_ended (or fatal) before it.
  const last = changes[changes.length - 1];
  const at = Date.parse(last.created_at ?? "");
  const subCode = [...changes].reverse().find((c) => c.sub_code)?.sub_code;
  return {
    event: `bot.${last.code}`,
    ...(subCode ? { sub_code: subCode } : {}),
    ...(Number.isFinite(at) ? { at } : {}),
  };
}

/** When the call a bot attended ended, by Recall's record: its call_ended,
 *  else its last status change. */
export function recallCallEndedAt(bot: RecallBotSnapshot): number | undefined {
  const changes = bot.status_changes ?? [];
  const ended = changes.find((c) => c?.code === "call_ended") ?? changes[changes.length - 1];
  const at = Date.parse(ended?.created_at ?? "");
  return Number.isFinite(at) ? at : undefined;
}

// ── Calendar events ────────────────────────────────────────────────────────

/** A Google Calendar event as the events.list API returns it, the fields a
 *  bot needs. */
export type GoogleCalendarEvent = {
  id: string;
  status?: string;
  summary?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  hangoutLink?: string;
  conferenceData?: { entryPoints?: Array<{ entryPointType?: string; uri?: string }> };
  location?: string;
  description?: string;
  attendees?: Array<{ email?: string; self?: boolean; responseStatus?: string }>;
};

/** The meeting a bot can join for a calendar event, or null: an all-day
 *  event, a cancelled one, one the person declined, or one with no link to
 *  a platform a bot can join. The link is looked for where calendars put it:
 *  the Meet link, the conference entry points, then any URL in the location
 *  or description (Zoom, Teams and Webex invites paste theirs there). */
export function meetingOfEvent(e: GoogleCalendarEvent): { url: string; platform: MeetingPlatform; starts_at: number; ends_at: number; title: string } | null {
  if (e.status === "cancelled" || !e.start?.dateTime || !e.end?.dateTime) return null;
  if (e.attendees?.some((a) => a.self && a.responseStatus === "declined")) return null;
  const candidates = [
    e.hangoutLink,
    ...(e.conferenceData?.entryPoints ?? []).filter((p) => p.entryPointType === "video").map((p) => p.uri),
    // The description is often HTML: the pattern stops at quotes and angle
    // brackets, so a link inside an href is found as it stands.
    ...`${e.location ?? ""} ${e.description ?? ""}`.match(/https?:\/\/[^\s"'<>)]+/g) ?? [],
  ];
  for (const c of candidates) {
    if (!c) continue;
    const parsed = parseMeetingUrl(c);
    if (parsed.ok) {
      return {
        url: parsed.url,
        platform: parsed.platform,
        starts_at: Date.parse(e.start.dateTime),
        ends_at: Date.parse(e.end.dateTime),
        title: (e.summary ?? "").trim() || "Untitled meeting",
      };
    }
  }
  return null;
}
