import { expect, test } from "bun:test";
import { channelBuzzLine, channelBuzzOf } from "./callRoomKeys";

// cl-278 (Dec 11): Samvit started a huddle in #core, a public channel that
// mirrors a Slack channel of four people. A public channel has no member list
// in codecast, so the buzz rang the whole team, and Alex and Cam sat on the
// stage as ringing faces of people he did not think were in the room. The
// start now names everyone the buzz reaches and says it is the whole team.
const team = [
  { _id: "samvit" }, { _id: "jason" }, { _id: "ashot" }, { _id: "armen" }, { _id: "alex" }, { _id: "cam" },
  { _id: "bot", is_bot: true },
];
const names: Record<string, string> = { samvit: "Samvit", jason: "Jason", ashot: "Ashot", armen: "Armen", alex: "Alex", cam: "Cam" };
const nameOf = (id: string) => names[id] ?? id;

test("a public channel's buzz names the whole team, the caller left out", () => {
  const buzz = channelBuzzOf(undefined, undefined, team)!;
  expect(buzz).toEqual({ memberIds: ["samvit", "jason", "ashot", "armen", "alex", "cam"], wholeTeam: true });
  expect(channelBuzzLine(buzz, "samvit", nameOf)).toBe("Buzzes the whole team: Jason, Ashot, Armen, Alex and Cam");
});

test("a private channel's buzz names only its members", () => {
  const buzz = channelBuzzOf("private", ["samvit", "jason"], team)!;
  expect(buzz.wholeTeam).toBe(false);
  expect(channelBuzzLine(buzz, "samvit", nameOf)).toBe("Buzzes Jason");
  expect(channelBuzzOf("private", undefined, team)).toBeUndefined();
});

test("a long buzz names six and counts the rest; an empty one says so", () => {
  const many = { memberIds: ["me", ...Array.from({ length: 9 }, (_, i) => `p${i}`)], wholeTeam: true };
  expect(channelBuzzLine(many, "me", (id) => id.toUpperCase())).toBe("Buzzes the whole team: P0, P1, P2, P3, P4, P5 and 3 more");
  expect(channelBuzzLine({ memberIds: ["me"], wholeTeam: false }, "me", nameOf)).toBe("Nobody else to buzz yet");
});
