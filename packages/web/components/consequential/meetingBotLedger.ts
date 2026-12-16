// The review before a bot is sent to a meeting (convex meetingBots.requestBot).
// A bot is billed by Recall for every minute it is in the meeting, so Send bot
// is never one bare press: the review shows what joins, what it costs, how
// long it can be paid for with nobody there, and how many of the day's bots
// are left.
import {
  BOT_EVERYONE_LEFT_TIMEOUT_S,
  BOT_MAX_RECORDING_S,
  BOT_NOONE_JOINED_TIMEOUT_S,
  MEETING_BOTS_PER_USER_PER_DAY,
  MEETING_BOT_COST_PER_HOUR_USD,
  MEETING_PLATFORM_NAMES,
  parseMeetingUrl,
} from "@codecast/shared/contracts/meetingLinks";
import type { SwitchLedger } from "./ConsequentialSwitch";

export function meetingBotLedger({ url, sentToday }: { url: string; sentToday: number }): SwitchLedger {
  const parsed = parseMeetingUrl(url);
  const left = Math.max(0, MEETING_BOTS_PER_USER_PER_DAY - sentToday);
  return {
    name: "Send a bot",
    subject: parsed.ok ? parsed.url : url,
    shift: null,
    figures: [
      { value: `$${MEETING_BOT_COST_PER_HOUR_USD.toFixed(2)}`, label: "An hour in the meeting" },
      { value: `${left} of ${MEETING_BOTS_PER_USER_PER_DAY}`, label: "Bots left today", ...(left <= 3 ? { tone: "warn" as const } : {}) },
    ],
    rows: [
      { k: "Joins", v: parsed.ok ? `${MEETING_PLATFORM_NAMES[parsed.platform]}, now` : "Now" },
      { k: "Records", v: "Audio, video and transcript" },
      { k: "Becomes", v: "A call on this page" },
      { k: "Waits", v: `Up to ${BOT_NOONE_JOINED_TIMEOUT_S / 60} min for someone`, tone: "warn" },
      { k: "Leaves", v: `${BOT_EVERYONE_LEFT_TIMEOUT_S / 60} min after everyone, ${BOT_MAX_RECORDING_S / 3600} h at most` },
    ],
    stop: "Remove it from its row",
    confirm: "Send bot",
    keep: "Not now",
    ...(!parsed.ok ? { blocked: parsed.reason } : left === 0 ? { blocked: `${MEETING_BOTS_PER_USER_PER_DAY} sent today, the most a day` } : {}),
  };
}
