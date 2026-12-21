// The Send bot review's "Bots left today" agrees with the server's cap even
// when the newest bots failed: the feed's window holds the day's counted bots
// behind them.
import { describe, expect, test } from "bun:test";
import { MEETING_BOTS_FEED_LIMIT, MEETING_BOTS_PER_USER_PER_DAY, botsCountedToday } from "@codecast/shared/contracts/meetingLinks";
import { meetingBotLedger } from "../meetingBotLedger";

const now = Date.UTC(2026, 11, 16, 12);
const bot = (minsAgo: number, status: string) => ({ status, created_at: now - minsAgo * 60_000 });

/** What listMine hands the store: the viewer's newest rows, up to the feed's limit. */
const feedWindow = (rows: ReturnType<typeof bot>[]) =>
  [...rows].sort((a, b) => b.created_at - a.created_at).slice(0, MEETING_BOTS_FEED_LIMIT);

describe("bots left today", () => {
  test("a day's full cap behind newer failed bots still reads as none left", () => {
    const rows = [
      ...Array.from({ length: MEETING_BOTS_PER_USER_PER_DAY }, (_, i) => bot(600 + i, "ended")),
      ...Array.from({ length: 5 }, (_, i) => bot(10 + i, "failed")),
    ];
    const sent = botsCountedToday(feedWindow(rows), now);
    expect(sent).toBe(MEETING_BOTS_PER_USER_PER_DAY);
    expect(meetingBotLedger({ url: "meet.google.com/abc-defg-hij", sentToday: sent }).blocked).toMatch(/the most a day/);
  });

  test("yesterday's bots and failed ones do not count", () => {
    expect(botsCountedToday([bot(5, "recording"), bot(30, "failed"), bot(25 * 60, "ended")], now)).toBe(1);
  });
});
