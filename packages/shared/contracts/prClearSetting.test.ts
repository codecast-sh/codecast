import { describe, expect, test } from "bun:test";
import { clearOnPrModeFor, clearOnPrSwitches, clearsOnPrEnd, parseClearOnPrMode } from "./prClearSetting";

describe("clear sessions when their pull request ends", () => {
  test("off unless a known mode is stored", () => {
    for (const unset of [undefined, null, "", "closed", "merged ", 1]) {
      expect(parseClearOnPrMode(unset)).toBeNull();
      expect(clearsOnPrEnd(unset, true)).toBe(false);
      expect(clearsOnPrEnd(unset, false)).toBe(false);
    }
  });

  test("merged clears a merge only, merged_or_closed clears a close too", () => {
    expect(clearsOnPrEnd("merged", true)).toBe(true);
    expect(clearsOnPrEnd("merged", false)).toBe(false);
    expect(clearsOnPrEnd("merged_or_closed", true)).toBe(true);
    expect(clearsOnPrEnd("merged_or_closed", false)).toBe(true);
  });

  test("the two switches round-trip and the second never stands without the first", () => {
    expect(clearOnPrModeFor(false, true)).toBeNull();
    expect(clearOnPrModeFor(false, false)).toBeNull();
    expect(clearOnPrModeFor(true, false)).toBe("merged");
    expect(clearOnPrModeFor(true, true)).toBe("merged_or_closed");
    expect(clearOnPrSwitches(undefined)).toEqual({ onMerge: false, onClose: false });
    expect(clearOnPrSwitches("merged")).toEqual({ onMerge: true, onClose: false });
    expect(clearOnPrSwitches("merged_or_closed")).toEqual({ onMerge: true, onClose: true });
  });
});
