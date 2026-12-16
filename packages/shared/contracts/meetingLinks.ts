// Meeting links a codecast bot can join (Zoom, Google Meet, Microsoft Teams,
// Webex, GoTo). One rule for the server, which refuses a link before a bot is
// paid for (convex meetingBots.ts), and the app, which offers a bot when a
// person pastes one (the Start huddle picker, the Calls page).

export type MeetingPlatform = "zoom" | "google_meet" | "microsoft_teams" | "webex" | "goto_meeting";

// The links a bot can join, by host. A link we cannot name is refused before
// a bot is paid for, with words that say which platforms work.
const PLATFORM_HOSTS: Array<[MeetingPlatform, RegExp]> = [
  ["zoom", /(^|\.)zoom\.(us|com)$|(^|\.)zoomgov\.com$/],
  ["google_meet", /^meet\.google\.com$/],
  ["microsoft_teams", /^teams\.(microsoft|live)\.com$|^teams\.cloud\.microsoft$/],
  ["webex", /(^|\.)webex\.com$/],
  ["goto_meeting", /(^|\.)(gotomeeting|gotomeet)\.(com|me)$|^meet\.goto\.com$|^app\.goto\.com$/],
];

// What a bot costs bounds how many may be sent. Recall bills by the second
// the bot is in a meeting, waiting room included: $0.50 an hour plus $0.15
// for its transcript (pay-as-you-go, March 2026), so a one-hour meeting is
// about $0.65. Counted over the last 24 hours, every bot sent except one that
// failed; a teammate's bot attending for someone is not a new bot.

/** About what an hour of bot costs, in US dollars, transcript included. */
export const MEETING_BOT_COST_PER_HOUR_USD = 0.65;

// Recall's join and leave defaults are hostile to real meetings. Union's
// production bots measured these (outreach backend spawnRecallBot.ts): the
// 2s everyone_left default drops the bot for good when the only other person
// blips out, and a bot sent early to an empty room must outlast a late start.
// They are also the most a bot is paid for without anyone talking to it.
export const BOT_EVERYONE_LEFT_TIMEOUT_S = 600;
export const BOT_NOONE_JOINED_TIMEOUT_S = 1800;
/** The longest a bot records one meeting, whatever happens in it: a bot
 *  that never hears everyone leave (a room left open, another bot keeping it
 *  company) stops billing here, at about $2.60. Four hours outlasts a
 *  workshop; a meeting longer than that loses its tail. */
export const BOT_MAX_RECORDING_S = 4 * 60 * 60;

/** How long one chat message a bot sends may be, on each platform that
 *  gives bots a chat. Webex and GoTo give them none, so a bot there cannot
 *  post its recording notice (convex meetingBotsPresence.announce). */
export const MEETING_CHAT_LIMIT: Partial<Record<MeetingPlatform, number>> = {
  zoom: 4096,
  google_meet: 500,
  microsoft_teams: 4096,
};

/** Whether a bot on this platform can tell the meeting's chat it records. */
export const botHasChat = (platform: string): boolean => !!MEETING_CHAT_LIMIT[platform as MeetingPlatform];

/** Whether Join all sends a bot to a meeting on this platform. Only where
 *  the bot can post its recording notice: elsewhere outside attendees would
 *  hear of it from nothing but its name, so the person switches those on by
 *  hand. */
export const joinAllCovers = (platform: string): boolean => botHasChat(platform);

/** Whether a calendar meeting gets a bot: the person's own switch, else Join
 *  all where it covers the meeting's platform. One rule for the server
 *  (meetingCalendarCore.reconcileUser) and the app's Meetings list. */
export const calendarMeetingWanted = (m: { choice?: "on" | "off" | null; platform: string }, joinAll: boolean): boolean =>
  m.choice === "on" || (m.choice !== "off" && joinAll && joinAllCovers(m.platform));

/** A busy person has ten or twelve meetings in a day; twenty leaves room for
 *  a resend or a bot that was turned away, and keeps one person's runaway
 *  script or calendar to about $13 a day. */
export const MEETING_BOTS_PER_USER_PER_DAY = 20;
/** Five people's full days. A team past this is almost surely a loop, and it
 *  caps what one team can spend in a day at about $65. */
export const MEETING_BOTS_PER_TEAM_PER_DAY = 100;
/** How far ahead a bot may be scheduled. The calendar schedules a day ahead;
 *  three days covers a person sending one for Monday on Friday, and nothing
 *  further out is paid for before anyone knows the meeting still stands. */
export const MEETING_BOT_MAX_JOIN_AHEAD_MS = 3 * 24 * 60 * 60_000;
export const MEETING_BOT_DAY_MS = 24 * 60 * 60_000;

/** Whether a bot counts against the day's caps. */
export const countsTowardBotCap = (b: { status: string; created_at: number }, now: number): boolean =>
  b.status !== "failed" && b.created_at > now - MEETING_BOT_DAY_MS;

/** How many of these bots count against the day's caps. */
export const botsCountedToday = (rows: ReadonlyArray<{ status: string; created_at: number }>, now: number): number =>
  rows.filter((b) => countsTowardBotCap(b, now)).length;

/** How many of a person's newest bots the app holds (meetingBots.listMine's
 *  most): the day's counted bots plus 80 that failed, so the app's count of
 *  bots left agrees with the server unless more than 80 failed in a day. */
export const MEETING_BOTS_FEED_LIMIT = 100;

export const MEETING_PLATFORM_NAMES: Record<MeetingPlatform, string> = {
  zoom: "Zoom",
  google_meet: "Google Meet",
  microsoft_teams: "Microsoft Teams",
  webex: "Webex",
  goto_meeting: "GoTo Meeting",
};

/** The platform a meeting link belongs to, and the link cleaned up, or why
 *  no bot can join it. */
export function parseMeetingUrl(raw: string): { ok: true; url: string; platform: MeetingPlatform } | { ok: false; reason: string } {
  const text = (raw ?? "").trim();
  let u: URL;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return { ok: false, reason: "That is not a meeting link." };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, reason: "That is not a meeting link." };
  const host = u.hostname.toLowerCase();
  const hit = PLATFORM_HOSTS.find(([, re]) => re.test(host));
  if (!hit) {
    return { ok: false, reason: `A bot can join ${Object.values(MEETING_PLATFORM_NAMES).join(", ")} meetings.` };
  }
  if (hit[0] === "google_meet" && !/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}/i.test(u.pathname)) {
    return { ok: false, reason: "That Google Meet link has no meeting code." };
  }
  u.protocol = "https:";
  return { ok: true, url: u.toString(), platform: hit[0] };
}

/** A link that names a meeting, not just a platform's home page: what the
 *  app offers a bot for as someone types or pastes (a bare "zoom.us" is
 *  still on its way to being a link). */
export function meetingLinkIn(text: string): { url: string; platform: MeetingPlatform; name: string } | null {
  const t = (text ?? "").trim();
  if (!t || /\s/.test(t)) return null;
  const parsed = parseMeetingUrl(t);
  if (!parsed.ok) return null;
  const path = new URL(parsed.url).pathname;
  return path.length > 1 ? { url: parsed.url, platform: parsed.platform, name: MEETING_PLATFORM_NAMES[parsed.platform] } : null;
}
