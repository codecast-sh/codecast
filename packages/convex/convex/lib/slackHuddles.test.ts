import { describe, expect, test } from "bun:test";
import { huddleMessageOf, huddleNoticeText } from "./slackHuddles";

// The shape Slack's own clients render a huddle from. Unverified against the
// Events API until a real huddle lands (slack_huddles.room_fields records it).
const room = {
  id: "R07ABCDEF",
  name: "",
  date_start: 1766300000,
  date_end: 0,
  has_ended: false,
  participants: ["U01ANN", "U02BOB"],
  participant_history: ["U01ANN", "U02BOB", "U03CAT"],
  channels: ["C0CHAN"],
};

describe("huddleMessageOf", () => {
  test("a new huddle message: its thread, who is in it, who was", () => {
    const h = huddleMessageOf({ type: "message", subtype: "huddle_thread", ts: "1766300000.000100", channel: "C0CHAN", room });
    expect(h).toEqual({
      room_id: "R07ABCDEF",
      thread_ts: "1766300000.000100",
      participants: ["U01ANN", "U02BOB"],
      participant_history: ["U01ANN", "U02BOB", "U03CAT"],
      started_at: 1766300000000,
      ended_at: null,
      room_fields: ["channels", "date_end", "date_start", "has_ended", "id", "name", "participant_history", "participants"],
    });
  });

  test("Slack's edit when the huddle ends", () => {
    const h = huddleMessageOf({
      type: "message",
      subtype: "message_changed",
      channel: "C0CHAN",
      message: { subtype: "huddle_thread", ts: "1766300000.000100", room: { ...room, participants: [], has_ended: true, date_end: 1766303600 } },
    });
    expect(h?.ended_at).toBe(1766303600000);
    expect(h?.participants).toEqual([]);
    expect(h?.participant_history).toEqual(["U01ANN", "U02BOB", "U03CAT"]);
  });

  test("history falls back to who is in it now; junk ids are dropped", () => {
    const h = huddleMessageOf({ subtype: "huddle_thread", ts: "1.2", room: { id: "R1", participants: ["U01ANN", 7, "<script>", "U01ANN"] } });
    expect(h?.participant_history).toEqual(["U01ANN"]);
    expect(h?.started_at).toBeNull();
  });

  test("anything else is not a huddle", () => {
    expect(huddleMessageOf({ type: "message", text: "hi", ts: "1.2" })).toBeNull();
    expect(huddleMessageOf({ subtype: "huddle_thread", ts: "1.2" })).toBeNull();
    expect(huddleMessageOf({ subtype: "message_changed", message: { text: "edited" } })).toBeNull();
    expect(huddleMessageOf(null)).toBeNull();
  });

  test("the notice names the person recording", () => {
    expect(huddleNoticeText("Ann Lee")).toBe("Codecast is recording this huddle for Ann Lee.");
  });
});
