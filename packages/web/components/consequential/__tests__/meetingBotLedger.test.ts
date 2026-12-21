// The Send bot review says what a bot costs and how many of the day's bots
// are left, and refuses to confirm what the server would refuse.
import { describe, expect, test } from "bun:test";
import { MEETING_BOTS_PER_USER_PER_DAY } from "@codecast/shared/contracts/meetingLinks";
import { meetingBotLedger } from "../meetingBotLedger";

const MEET = "meet.google.com/abc-defg-hij";
const figure = (l: ReturnType<typeof meetingBotLedger>, label: string) => l.figures.find((f) => f.label === label);

describe("Send a bot review", () => {
  test("names the meeting, the hourly cost and the bots left today", () => {
    const l = meetingBotLedger({ url: MEET, sentToday: 2 });
    expect(l.subject).toBe("https://meet.google.com/abc-defg-hij");
    expect(l.rows.find((r) => r.k === "Joins")?.v).toBe("Google Meet, now");
    expect(figure(l, "An hour in the meeting")?.value).toBe("$0.65");
    expect(figure(l, "Bots left today")?.value).toBe(`${MEETING_BOTS_PER_USER_PER_DAY - 2} of ${MEETING_BOTS_PER_USER_PER_DAY}`);
    expect(l.blocked).toBeUndefined();
    expect(l.confirm).toBe("Send bot");
  });

  test("the day's last bots are flagged, and none left cannot be confirmed", () => {
    expect(figure(meetingBotLedger({ url: MEET, sentToday: MEETING_BOTS_PER_USER_PER_DAY - 1 }), "Bots left today")?.tone).toBe("warn");
    expect(meetingBotLedger({ url: MEET, sentToday: MEETING_BOTS_PER_USER_PER_DAY }).blocked).toMatch(/the most a day/);
  });

  test("a link no bot can join cannot be confirmed, and says which platforms work", () => {
    expect(meetingBotLedger({ url: "https://example.com/x", sentToday: 0 }).blocked).toMatch(/Zoom/);
  });
});
