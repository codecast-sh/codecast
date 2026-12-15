import { describe, expect, test } from "bun:test";
import { callIsLive, createOtaApplier } from "./otaApply";

function rig() {
  let state = "active";
  let live = false;
  let reloads = 0;
  const ota = createOtaApplier({ reload: () => { reloads++; }, appState: () => state, inCall: () => live });
  return {
    ota,
    get reloads() { return reloads; },
    set state(s: string) { state = s; ota.appStateChanged(s); },
    set live(v: boolean) { live = v; ota.callChanged(); },
  };
}

describe("createOtaApplier", () => {
  test("applies a downloaded update when the app goes to the background", () => {
    const r = rig();
    r.ota.updateReady();
    expect(r.reloads).toBe(0);
    r.state = "background";
    expect(r.reloads).toBe(1);
    r.state = "active";
    r.state = "background";
    expect(r.reloads).toBe(1);
  });

  test("holds through a call in the background, then applies when the call ends", () => {
    const r = rig();
    r.live = true;
    r.ota.updateReady();
    // Switching to another app mid-huddle: the call keeps running out of sight.
    r.state = "background";
    expect(r.reloads).toBe(0);
    r.state = "inactive";
    expect(r.reloads).toBe(0);
    r.live = false;
    expect(r.reloads).toBe(1);
  });

  test("a call that ends while the app is in front waits for the next background", () => {
    const r = rig();
    r.live = true;
    r.ota.updateReady();
    r.live = false;
    expect(r.reloads).toBe(0);
    r.state = "background";
    expect(r.reloads).toBe(1);
  });

  test("nothing to apply, nothing reloads", () => {
    const r = rig();
    r.state = "background";
    r.live = false;
    expect(r.reloads).toBe(0);
  });
});

test("callIsLive", () => {
  expect(callIsLive("connected")).toBe(true);
  expect(callIsLive("connecting")).toBe(true);
  expect(callIsLive("idle")).toBe(false);
  expect(callIsLive("error")).toBe(false);
});
