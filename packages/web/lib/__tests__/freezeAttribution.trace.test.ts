// ct-104771: a freeze recorded in a replay must name the code that caused it.
// In rp-34270 a 9-second freeze printed as `"by":"FrameRequestCallback","fn":"…`:
// the mark cut the function name to 40 characters and `cast replay show`
// cut the mark's JSON again, so the callback could not be traced.
import { describe, expect, test } from "bun:test";
import { parseReplayEvents, renderTimeline } from "@codecast/shared/replay";
import { summarizeLongFrame, type LongFrameEntry } from "../freezeAttribution";

const FN = "useConversationMessages.applyIncomingWindowToStoreAfterHydration";

const freeze: LongFrameEntry = {
  startTime: 40_000,
  duration: 9_120,
  blockingDuration: 9_070,
  renderStart: 40_100,
  styleAndLayoutStart: 49_000,
  scripts: [
    {
      duration: 8_850,
      forcedStyleAndLayoutDuration: 120,
      invoker: "FrameRequestCallback",
      invokerType: "user-callback",
      sourceURL: "https://codecast.sh/assets/ConversationView-B7d1xQ9a.js",
      sourceFunctionName: FN,
      sourceCharPosition: 183_442,
    },
  ],
};

describe("a long frame names the code that froze the page", () => {
  test("the mark keeps the whole function name", () => {
    expect(summarizeLongFrame(freeze)!.scripts[0].fn).toBe(FN);
  });

  test("the replay timeline prints the function, caller, file and position", () => {
    const mark = summarizeLongFrame(freeze)!;
    const events = parseReplayEvents([
      { type: "nav", t: 0, url: "https://codecast.sh/inbox" },
      { type: "mark", t: 40_000, name: "long_frame", data: mark },
    ]);
    const line = renderTimeline(events).split("\n").find((l) => l.includes("mark long_frame"))!;
    expect(line).toBeDefined();
    expect(line).toContain(FN);
    expect(line).toContain("FrameRequestCallback");
    expect(line).toContain("ConversationView-B7d1xQ9a.js");
    expect(line).toContain("183442");
    expect(line).not.toContain("…");
  });
});
