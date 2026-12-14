import { describe, expect, test } from "bun:test";
import {
  CHANGED_SHARE,
  FRAMES_PER_DELIVERY,
  SHARE_FRAME_MIN_GAP_MS,
  SHARE_FRAMES_PER_MIN,
  SHARE_MOVING_KEEP_MS,
  THUMB_H,
  THUMB_W,
  callMomentRef,
  chunkWithScreen,
  frameChange,
  frameVerdict,
  sharerNames,
  thumbnail,
  type ShareEvent,
} from "./shareFrames";

/** An RGB picture, gray `level` everywhere, with an optional bright box. */
function picture(w: number, h: number, level: number, box?: { x: number; y: number; w: number; h: number }): Uint8Array {
  const px = new Uint8Array(w * h * 3).fill(level);
  if (box) {
    for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) px.fill(255, (y * w + x) * 3, (y * w + x) * 3 + 3);
  }
  return px;
}
const thumb = (level: number, box?: { x: number; y: number; w: number; h: number }) => thumbnail(picture(640, 360, level, box), 640, 360, 3);

describe("the change test", () => {
  test("the thumbnail is the grid of mean luma", () => {
    const t = thumb(100);
    expect(t.length).toBe(THUMB_W * THUMB_H);
    expect([...new Set(t)]).toEqual([100]);
  });

  test("a caret or a cursor is not a change; a new page is", () => {
    const base = thumb(40);
    // A 10x10 cursor on a 640x360 screen touches one or two cells.
    expect(frameChange(base, thumb(40, { x: 300, y: 100, w: 10, h: 10 }))).toBeLessThan(CHANGED_SHARE);
    // A panel the size of a quarter of the screen.
    expect(frameChange(base, thumb(40, { x: 0, y: 0, w: 320, h: 180 }))).toBeGreaterThan(0.2);
    // A whole new page.
    expect(frameChange(base, thumb(200))).toBe(1);
  });

  test("a missing picture counts as all changed", () => {
    expect(frameChange(null, thumb(1))).toBe(1);
    expect(frameChange(thumb(1), new Uint8Array(3))).toBe(1);
  });
});

describe("which looks become frames", () => {
  const a = thumb(40);
  const b = thumb(200);
  const now = 1_000_000;

  test("a share's start is kept at once, gap or not", () => {
    expect(frameVerdict({ now, thumb: a, lastKept: null, lastLook: null, keptAt: [], startPending: false })).toEqual({ keep: true, why: "start" });
    expect(frameVerdict({ now, thumb: a, lastKept: a, lastLook: a, keptAt: [now - 1_000], startPending: true })).toEqual({ keep: true, why: "start" });
  });

  test("an unchanged screen is never sent again", () => {
    expect(frameVerdict({ now, thumb: a, lastKept: a, lastLook: a, keptAt: [now - 120_000], startPending: false })).toEqual({ keep: false, why: "same" });
  });

  test("a changed screen is kept once it settles, and not inside the gap", () => {
    expect(frameVerdict({ now, thumb: b, lastKept: a, lastLook: b, keptAt: [now - SHARE_FRAME_MIN_GAP_MS], startPending: false })).toEqual({ keep: true, why: "changed" });
    expect(frameVerdict({ now, thumb: b, lastKept: a, lastLook: b, keptAt: [now - SHARE_FRAME_MIN_GAP_MS + 1], startPending: false })).toEqual({ keep: false, why: "capped" });
    // Still moving (the look before differs): wait for it to stop.
    expect(frameVerdict({ now, thumb: b, lastKept: a, lastLook: a, keptAt: [now - 12_000], startPending: false })).toEqual({ keep: false, why: "settling" });
  });

  test("a screen that never settles is still kept every so often", () => {
    expect(frameVerdict({ now, thumb: b, lastKept: a, lastLook: a, keptAt: [now - SHARE_MOVING_KEEP_MS], startPending: false })).toEqual({ keep: true, why: "moving" });
  });

  test("no more than the minute's cap, a share start included", () => {
    const full = Array.from({ length: SHARE_FRAMES_PER_MIN }, (_, i) => now - 55_000 + i * 12_000);
    expect(frameVerdict({ now, thumb: b, lastKept: a, lastLook: b, keptAt: full, startPending: true })).toEqual({ keep: false, why: "capped" });
    // A minute later the oldest no longer counts.
    expect(frameVerdict({ now: now + 6_000, thumb: b, lastKept: a, lastLook: b, keptAt: full, startPending: false }).keep).toBe(true);
  });
});

describe("where the screen sits among the words", () => {
  const call = { short_id: "cl-42", started_at: 1_000_000 };
  const seg = (name: string, text: string, endedAt: number) => ({ speaker_name: name, text, ended_at: endedAt });

  test("each event goes between the lines said before and after it, frames numbered in image order", () => {
    const segments = [seg("Cam", "here is the broker desk", 1_010_000), seg("Cam", "and this is the fee split", 1_030_000), seg("Ana", "what is the 3%?", 1_040_000)];
    const events: ShareEvent[] = [
      { at: 1_005_000, kind: "start", names: "Cam" },
      { at: 1_008_000, kind: "frame", names: "Cam", storage_id: "img1" },
      { at: 1_025_000, kind: "frame", names: "Cam", storage_id: "img2" },
      { at: 1_050_000, kind: "stop", names: "Cam", reason: "ended" },
    ];
    const out = chunkWithScreen(segments, events, call);
    expect(out.images).toEqual(["img1", "img2"]);
    expect(out.text.split("\n")).toEqual([
      "[Screen] Cam is sharing a screen.",
      "[Screen] Cam's screen at cl-42@0:08: image 1 attached below.",
      "**Cam**: here is the broker desk",
      "[Screen] Cam's screen at cl-42@0:25: image 2 attached below.",
      "**Cam**: and this is the fee split",
      "**Ana**: what is the 3%?",
      "[Screen] Cam stopped sharing.",
    ]);
  });

  test("no events: exactly the plain chunk", () => {
    const out = chunkWithScreen([seg("Cam", "a", 1), seg("Cam", "b", 2)], [], call);
    expect(out).toEqual({ text: "**Cam**: a b", images: [] });
  });

  test("a frame with no words around it still arrives, and a delivery carries only the newest few", () => {
    const frames: ShareEvent[] = Array.from({ length: FRAMES_PER_DELIVERY + 2 }, (_, i) => ({ at: 1_000_000 + i * 10_000, kind: "frame", names: "Cam", storage_id: `img${i}` }));
    const out = chunkWithScreen([], frames, call);
    expect(out.images).toEqual(frames.slice(-FRAMES_PER_DELIVERY).map((f) => f.storage_id!));
    expect(out.text.split("\n")).toHaveLength(FRAMES_PER_DELIVERY);
  });

  test("a stop because the recording ended says the pictures stop", () => {
    const out = chunkWithScreen([], [{ at: 1, kind: "stop", names: "Cam", reason: "unfilmed" }], call);
    expect(out.text).toBe("[Screen] The recording stopped, so pictures of Cam's screen stop too.");
  });

  test("moments cite the way cast call snap reads them", () => {
    expect(callMomentRef("cl-42", 754_000)).toBe("cl-42@12:34");
    expect(callMomentRef("cl-42", 3_723_000)).toBe("cl-42@1:02:03");
    expect(callMomentRef(null, 1)).toBeNull();
    expect(sharerNames(["Cam"])).toBe("Cam");
    expect(sharerNames(["Cam", "Ana", "Bo"])).toBe("Ana, Bo and Cam");
  });
});
