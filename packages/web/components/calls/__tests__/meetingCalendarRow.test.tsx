import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { mockInboxStore } from "../../__tests__/mockInboxStore";

// Join all sends no bot to a Webex or GoTo meeting: the bot has no chat there
// to tell outside attendees they are recorded. The row says so, and its
// switch still sends one by hand.
mockInboxStore(() => ({ setCalendarMeetingChoice: () => {} }));
const { MeetingRow } = await import("../MeetingCalendarList");
const { choiceAfterToggle } = await import("../../../store/meetingBotsSlice");

const meeting = (platform: string, choice: "on" | "off" | null = null) => ({
  _id: "m1", event_id: "e1", title: "Sync", starts_at: Date.now() + 3_600_000, ends_at: Date.now() + 7_200_000,
  meeting_url: "https://x.test", platform, choice, meet_id: null, updated_at: 0,
}) as any;

test("under Join all a Webex meeting is off and says why; a Zoom one is on", () => {
  const webex = renderToStaticMarkup(<MeetingRow meeting={meeting("webex")} joinAll bot={null} />);
  expect(webex).toContain('data-calendar-meeting="off"');
  expect(webex).toContain("Off under Join all: no chat notice");
  const zoom = renderToStaticMarkup(<MeetingRow meeting={meeting("zoom")} joinAll bot={null} />);
  expect(zoom).toContain('data-calendar-meeting="on"');
  expect(zoom).not.toContain("no chat notice");
  // Switched on by hand, or Join all off: no note.
  expect(renderToStaticMarkup(<MeetingRow meeting={meeting("webex", "on")} joinAll bot={null} />)).toContain('data-calendar-meeting="on"');
  expect(renderToStaticMarkup(<MeetingRow meeting={meeting("webex")} joinAll={false} bot={null} />)).not.toContain("no chat notice");
});

test("switching a Webex meeting on under Join all holds as its own choice", () => {
  expect(choiceAfterToggle(true, meeting("webex"), true)).toBe("on");
  expect(choiceAfterToggle(false, meeting("webex"), true)).toBeNull();
  expect(choiceAfterToggle(false, meeting("zoom"), true)).toBe("off");
  expect(choiceAfterToggle(true, meeting("zoom"), true)).toBeNull();
});
