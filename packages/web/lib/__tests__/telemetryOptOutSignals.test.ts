import { afterEach, describe, expect, test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
import { browserPrivacySignal } from "../telemetryOptOut";

// browserPrivacySignal reads Do Not Track in each spelling the web runtime reads for PostHog
// (navigator.doNotTrack, navigator.msDoNotTrack, window.doNotTrack) and Global Privacy Control.
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

function browser(nav: Record<string, unknown>, win: Record<string, unknown> = {}) {
  restore?.();
  restore = replaceGlobals({ navigator: nav, window: win });
}

describe("browserPrivacySignal", () => {
  test("is off for a browser that sends nothing, or sends the signals off", () => {
    browser({});
    expect(browserPrivacySignal()).toBe(false);
    browser({ doNotTrack: "0", msDoNotTrack: "0", globalPrivacyControl: false }, { doNotTrack: "0" });
    expect(browserPrivacySignal()).toBe(false);
  });

  test.each([
    ["navigator.doNotTrack", { doNotTrack: "1" }, {}],
    ["navigator.msDoNotTrack", { msDoNotTrack: "1" }, {}],
    ["window.doNotTrack", {}, { doNotTrack: "1" }],
    ["navigator.globalPrivacyControl", { globalPrivacyControl: true }, {}],
  ])("is on for %s", (_name, nav, win) => {
    browser(nav, win);
    expect(browserPrivacySignal()).toBe(true);
  });
});
