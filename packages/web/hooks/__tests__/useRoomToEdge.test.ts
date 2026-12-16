import { describe, expect, it } from "bun:test";
import { roomToEdge } from "../useRoomToEdge";

// A popover from the stage's control bar rose past the top of a short call
// window (cl-240:106); its height is now the room its anchor has.
describe("roomToEdge", () => {
  it("is the room above the anchor, less the popover's gap and a margin", () => {
    expect(roomToEdge({ top: 300, bottom: 340 }, 380, "above", 12)).toBe(280);
  });
  it("is the room below for a popover that hangs under its anchor", () => {
    expect(roomToEdge({ top: 20, bottom: 52 }, 400, "below", 8)).toBe(332);
  });
  it("is never negative", () => {
    expect(roomToEdge({ top: 4, bottom: 30 }, 380, "above", 12)).toBe(0);
  });
});
