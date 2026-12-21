import { describe, expect, test } from "bun:test";
import {
  createFailureUsesUpKey,
  botsOfMeet,
  createKeyFor,
  createMayHaveMadeBot,
  createStillRunning,
  latestRecallEvent,
  lineFromTranscriptData,
  recallCallEndedAt,
  parseMeetingUrl,
  recallBotBody,
  recallSignature,
  statusFromRecallEvent,
  statusMovesForward,
  isOtherNotetaker,
  announcementText,
  recallSubCodeWords,
  BOT_MAX_RECORDING_S,
  verifyRecallRequest,
} from "./recall";
import { calendarMeetingWanted } from "@codecast/shared/contracts/meetingLinks";

// A workspace secret shaped like Recall's: "whsec_" + base64 key bytes.
const SECRET = "whsec_" + btoa("test-key-0123456789abcdef-0123456789");

async function signed(body: string, opts: { id?: string; ts?: number; secret?: string; prefix?: "webhook" | "svix" } = {}) {
  const id = opts.id ?? "msg_1";
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const sig = await recallSignature(opts.secret ?? SECRET, id, ts, body);
  const p = opts.prefix ?? "webhook";
  return new Headers({ [`${p}-id`]: id, [`${p}-timestamp`]: ts, [`${p}-signature`]: `v1,${sig}` });
}

describe("parseMeetingUrl", () => {
  test("names each platform a bot can join", () => {
    const cases: Array<[string, string]> = [
      ["https://us02web.zoom.us/j/8123456789?pwd=abc", "zoom"],
      ["meet.google.com/abc-defg-hij", "google_meet"],
      ["https://teams.microsoft.com/l/meetup-join/19%3ameeting_x", "microsoft_teams"],
      ["https://teams.live.com/meet/9381234", "microsoft_teams"],
      ["https://acme.webex.com/meet/ann", "webex"],
      ["https://meet.goto.com/123456789", "goto_meeting"],
    ];
    for (const [url, platform] of cases) {
      const r = parseMeetingUrl(url);
      expect(r.ok && r.platform).toBe(platform as any);
    }
  });

  test("refuses what no bot can join, saying which platforms work", () => {
    const r = parseMeetingUrl("https://example.com/call/1");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain("Zoom");
    expect(parseMeetingUrl("https://meet.google.com/").ok).toBe(false);
    expect(parseMeetingUrl("not a url at all").ok).toBe(false);
    expect(parseMeetingUrl("javascript:alert(1)").ok).toBe(false);
  });

  test("a zoom-looking host that is not zoom is refused", () => {
    expect(parseMeetingUrl("https://zoom.us.evil.com/j/1").ok).toBe(false);
  });
});

describe("verifyRecallRequest", () => {
  const body = JSON.stringify({ event: "bot.done" });

  test("accepts Recall's signature under either header set", async () => {
    expect(await verifyRecallRequest({ secret: SECRET, headers: await signed(body), body })).toEqual({ ok: true, id: "msg_1" });
    expect((await verifyRecallRequest({ secret: SECRET, headers: await signed(body, { prefix: "svix" }), body })).ok).toBe(true);
  });

  test("refuses a changed body, another secret, no signature and no secret", async () => {
    const headers = await signed(body);
    expect(await verifyRecallRequest({ secret: SECRET, headers, body: body + " " })).toEqual({ ok: false, reason: "bad signature" });
    const other = "whsec_" + btoa("another-key-entirely-0123456789");
    expect((await verifyRecallRequest({ secret: SECRET, headers: await signed(body, { secret: other }), body })).ok).toBe(false);
    expect(await verifyRecallRequest({ secret: SECRET, headers: new Headers(), body })).toEqual({ ok: false, reason: "unsigned request" });
    expect((await verifyRecallRequest({ secret: undefined, headers, body })).ok).toBe(false);
  });

  test("refuses a signature replayed outside the window", async () => {
    const old = Math.floor(Date.now() / 1000) - 10 * 60;
    expect(await verifyRecallRequest({ secret: SECRET, headers: await signed(body, { ts: old }), body })).toEqual({
      ok: false,
      reason: "stale signature",
    });
  });

  test("any one of several space-separated signatures may match", async () => {
    const h = await signed(body);
    h.set("webhook-signature", `v1,AAAA ${h.get("webhook-signature")}`);
    expect((await verifyRecallRequest({ secret: SECRET, headers: h, body })).ok).toBe(true);
  });
});

describe("Recall events", () => {
  test("statuses map to the bot's life, and unknown events change nothing", () => {
    expect(statusFromRecallEvent("bot.in_waiting_room")).toBe("waiting_room");
    expect(statusFromRecallEvent("bot.in_call_recording")).toBe("recording");
    expect(statusFromRecallEvent("bot.call_ended")).toBe("ended");
    expect(statusFromRecallEvent("bot.fatal")).toBe("failed");
    expect(statusFromRecallEvent("bot.breakout_room_entered")).toBeNull();
  });

  test("a transcript event reads as one timed line", () => {
    const line = lineFromTranscriptData(
      {
        words: [
          { text: "Ship", start_timestamp: { relative: 12.5 }, end_timestamp: { relative: 12.8 } },
          { text: "it", start_timestamp: { relative: 12.9 }, end_timestamp: { relative: 13.0 } },
          { text: ".", start_timestamp: { relative: 13.0 }, end_timestamp: null },
        ],
      },
      0,
    );
    expect(line).toEqual({ text: "Ship it.", t0: 12500, t1: 13000 });
    expect(lineFromTranscriptData({ words: [{ text: "  " }] }, 0)).toBeNull();
  });

  test("the bot is asked for fast lines on our real-time endpoint, tagged with our id", () => {
    const body: any = recallBotBody({ meetId: "m-123456789", meetingUrl: "https://meet.google.com/abc-defg-hij", siteUrl: "https://x.convex.site/" });
    expect(body.metadata).toEqual({ meet_id: "m-123456789" });
    expect(body.recording_config.transcript.provider.recallai_streaming.mode).toBe("prioritize_low_latency");
    expect(body.recording_config.realtime_endpoints[0].url).toBe("https://x.convex.site/api/webhooks/recall/realtime");
    expect(body.join_at).toBeUndefined();
  });
});

describe("meetingChatText", () => {
  test("no chat where the platform gives bots none", async () => {
    const { meetingChatText } = await import("./recall");
    expect(meetingChatText("hi", "webex")).toBeNull();
    expect(meetingChatText("hi", "goto_meeting")).toBeNull();
    expect(meetingChatText("```ts\nconst a = 1\n```\n## Plan\n`x` done", "zoom")).toBe("const a = 1\n\nPlan\nx done");
    expect(meetingChatText("   ", "zoom")).toBeNull();
  });
});

describe("meetingOfEvent", () => {
  const base = { id: "e1", summary: "Standup", start: { dateTime: "2026-11-15T17:00:00Z" }, end: { dateTime: "2026-11-15T17:30:00Z" } };
  test("finds the link wherever the invite put it", async () => {
    const { meetingOfEvent } = await import("./recall");
    expect(meetingOfEvent({ ...base, hangoutLink: "https://meet.google.com/abc-defg-hij" })?.platform).toBe("google_meet");
    expect(meetingOfEvent({ ...base, conferenceData: { entryPoints: [{ entryPointType: "phone", uri: "tel:+1" }, { entryPointType: "video", uri: "https://us02web.zoom.us/j/81234" }] } })?.platform).toBe("zoom");
    expect(meetingOfEvent({ ...base, description: '<a href="https://teams.microsoft.com/l/meetup-join/19%3a">Join</a>' })?.platform).toBe("microsoft_teams");
    expect(meetingOfEvent({ ...base, hangoutLink: "https://meet.google.com/abc-defg-hij" })).toMatchObject({ starts_at: Date.parse("2026-11-15T17:00:00Z"), title: "Standup" });
  });
  test("no bot for all-day, cancelled, declined or linkless events", async () => {
    const { meetingOfEvent } = await import("./recall");
    const link = { hangoutLink: "https://meet.google.com/abc-defg-hij" };
    expect(meetingOfEvent({ ...base, ...link, start: { date: "2026-11-15" }, end: { date: "2026-11-16" } })).toBeNull();
    expect(meetingOfEvent({ ...base, ...link, status: "cancelled" })).toBeNull();
    expect(meetingOfEvent({ ...base, ...link, attendees: [{ self: true, responseStatus: "declined" }] })).toBeNull();
    expect(meetingOfEvent({ ...base, location: "Room 4" })).toBeNull();
  });
});

describe("creating a bot once", () => {
  test("the key is the meet_id, then gets a generation once a 500 used it up", () => {
    expect(createKeyFor("m1", 0)).toBe("m1");
    expect(createKeyFor("m1", 2)).toBe("m1:2");
  });

  test("only a failure that may have made a bot is looked for", () => {
    for (const s of [0, 409, 500, 502, 503, 504]) expect(createMayHaveMadeBot(s)).toBe(true);
    for (const s of [400, 401, 429, 507]) expect(createMayHaveMadeBot(s)).toBe(false);
  });

  test("Recall keeps a 500 as the key's answer, not a gateway error, a 507 or a rate limit", () => {
    expect(createFailureUsesUpKey(500)).toBe(true);
    for (const s of [0, 409, 429, 502, 503, 504, 507]) expect(createFailureUsesUpKey(s)).toBe(false);
  });
});

describe("what a failed create found", () => {
  test("only bots that carry this meet_id are this row's, whatever the list returned", () => {
    expect(botsOfMeet([
      { id: "a", metadata: { meet_id: "m1" } },
      { id: "b", metadata: { meet_id: "m2" } },
      { id: "c", metadata: null },
    ], "m1")).toEqual([{ id: "a" }]);
    expect(botsOfMeet(undefined, "m1")).toEqual([]);
  });

  test("only the 409 for a first request still running is asked again", () => {
    expect(createStillRunning(409, "Another request with this Idempotency-Key is being processed.")).toBe(true);
    expect(createStillRunning(409, "conflict")).toBe(false);
    expect(createStillRunning(500, "Another request with this Idempotency-Key is being processed.")).toBe(false);
  });
});

describe("reading a bot back", () => {
  const at = (iso: string) => Date.parse(iso);
  const bot = {
    id: "b",
    status_changes: [
      { code: "joining_call", sub_code: null, created_at: "2026-11-14T10:00:00Z" },
      { code: "in_call_recording", sub_code: null, created_at: "2026-11-14T10:01:00Z" },
      { code: "call_ended", sub_code: "call_ended_by_host", created_at: "2026-11-14T11:00:00Z" },
      { code: "done", sub_code: null, created_at: "2026-11-14T11:02:00Z" },
    ],
  };

  test("the latest change is the event, with the reason the call ended", () => {
    expect(latestRecallEvent(bot)).toEqual({ event: "bot.done", sub_code: "call_ended_by_host", at: at("2026-11-14T11:02:00Z") });
    expect(latestRecallEvent({ id: "b", status_changes: [] })).toBeNull();
  });

  test("the call ended when Recall says it did, not when media was ready", () => {
    expect(recallCallEndedAt(bot)).toBe(at("2026-11-14T11:00:00Z"));
    expect(recallCallEndedAt({ id: "b", status_changes: bot.status_changes.slice(0, 2) })).toBe(at("2026-11-14T10:01:00Z"));
  });
});

describe("guards on a bot's life", () => {
  test("every bot has a hard limit and leaves when only other notetakers remain", () => {
    const body: any = recallBotBody({ meetId: "m-1", meetingUrl: "https://meet.google.com/abc-defg-hij", siteUrl: "https://x.convex.site" });
    expect(body.automatic_leave.in_call_recording_timeout).toBe(BOT_MAX_RECORDING_S);
    expect(BOT_MAX_RECORDING_S).toBe(4 * 60 * 60);
    expect(body.automatic_leave.bot_detection.using_participant_names.matches).toContain("fireflies");
    expect(body.recording_config.realtime_endpoints[0].events).toContain("participant_events.join");
  });

  test("a status moves only forward, and the finals share the last place", () => {
    expect(statusMovesForward("joining", "recording")).toBe(true);
    expect(statusMovesForward("recording", "joining")).toBe(false);
    expect(statusMovesForward("recording", "recording")).toBe(false);
    expect(statusMovesForward("recording", "ended")).toBe(true);
    expect(statusMovesForward("ended", "failed")).toBe(false);
    expect(statusMovesForward("cancelled", "ended")).toBe(false);
  });

  test("other vendors' notetakers are named; people and codecast's own bot are not", () => {
    for (const n of ["Otter.ai", "Fireflies.ai Notetaker", "Read.ai meeting notes", "Fathom Notetaker", "tl;dv Recorder", "Ana's Gong Recorder"]) {
      expect(isOtherNotetaker(n)).toBe(true);
    }
    for (const n of ["Sembly AI", "Krisp AI Notetaker"]) expect(isOtherNotetaker(n)).toBe(true);
    for (const n of ["Codecast Notetaker", "Dana Potter", "Jamie Lee", "Wei Gong", "Gong Li", "Assembly Hall", "Main Assembly Room", "", null]) {
      expect(isOtherNotetaker(n)).toBe(false);
    }
  });

  test("the limit's and the detection's ends read as words", () => {
    expect(recallSubCodeWords("timeout_exceeded_in_call_recording")).toBe("The bot reached its four-hour limit.");
    expect(recallSubCodeWords("timeout_exceeded_only_bots_detected_using_participant_names")).toBe("Only bots were left in the meeting.");
  });
});

test("the recording notice names who the bot records for, and stands without a name", () => {
  expect(announcementText("Ana Petrova")).toBe("Codecast Notetaker is recording and transcribing this meeting for Ana Petrova. It leaves if removed.");
  expect(announcementText("  ")).toBe("Codecast Notetaker is recording and transcribing this meeting. It leaves if removed.");
});

test("join-all covers only platforms where the bot can post its notice; a hand switch covers any", () => {
  expect(calendarMeetingWanted({ choice: null, platform: "zoom" }, true)).toBe(true);
  expect(calendarMeetingWanted({ choice: null, platform: "webex" }, true)).toBe(false);
  expect(calendarMeetingWanted({ choice: null, platform: "goto_meeting" }, true)).toBe(false);
  expect(calendarMeetingWanted({ choice: "on", platform: "webex" }, false)).toBe(true);
  expect(calendarMeetingWanted({ choice: "off", platform: "zoom" }, true)).toBe(false);
});
