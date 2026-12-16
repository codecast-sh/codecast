import { afterEach, describe, expect, test } from "bun:test";
import { createReloadWhenAway, serviceWorkerHooks } from "@platform/update-prompt";
import { holdReloadsWhile, liveCallChanged, liveCallHere, resetLiveCallForTests, subscribeLiveCall, whenNoLiveCall } from "../liveCall";
import { armFloorRestart } from "../../desktopFloor";

afterEach(() => resetLiveCallForTests());

function manualTimers() {
  const queue: Array<{ fn: () => void; ms: number }> = [];
  return {
    after: (fn: () => void, ms: number) => { queue.push({ fn, ms }); return queue.length; },
    runNext() { queue.shift()?.fn(); },
    get pending() { return queue.length; },
  };
}

describe("liveCallHere", () => {
  test("any registered source that is live holds reloads", () => {
    let huddle = false;
    let recording = false;
    holdReloadsWhile(() => huddle);
    const unregister = holdReloadsWhile(() => recording);
    expect(liveCallHere()).toBe(false);
    recording = true;
    expect(liveCallHere()).toBe(true);
    unregister();
    expect(liveCallHere()).toBe(false);
    huddle = true;
    expect(liveCallHere()).toBe(true);
  });

  test("a source that throws does not hide the others", () => {
    holdReloadsWhile(() => { throw new Error("torn down"); });
    expect(liveCallHere()).toBe(false);
    holdReloadsWhile(() => true);
    expect(liveCallHere()).toBe(true);
  });

  test("watchers hear a change", () => {
    let heard = 0;
    const off = subscribeLiveCall(() => { heard++; });
    liveCallChanged();
    off();
    liveCallChanged();
    expect(heard).toBe(1);
  });
});

describe("whenNoLiveCall", () => {
  test("runs at once with no call, after the call otherwise, and not at all when cancelled", () => {
    let live = false;
    let runs = 0;
    const t = manualTimers();
    whenNoLiveCall(() => { runs++; }, { isLive: () => live, after: t.after });
    expect(runs).toBe(1);

    live = true;
    whenNoLiveCall(() => { runs++; }, { isLive: () => live, after: t.after });
    t.runNext();
    expect(runs).toBe(1);
    live = false;
    t.runNext();
    expect(runs).toBe(2);

    live = true;
    const cancel = whenNoLiveCall(() => { runs++; }, { isLive: () => live, after: t.after, clear: () => {} });
    cancel();
    live = false;
    t.runNext();
    expect(runs).toBe(2);
  });
});

// The path boot.tsx wires: a new web build activates the service worker, which
// asks the window to reload; the window holds it while liveCallHere() says so.
describe("a new web version during a call", () => {
  function windowRig() {
    const listeners = new Map<string, () => void>();
    const doc = {
      hidden: false,
      addEventListener: (type: string, l: () => void) => { listeners.set(type, l); },
      removeEventListener: (type: string) => { listeners.delete(type); },
    };
    const input = { addEventListener() {}, removeEventListener() {} };
    return {
      doc,
      input,
      hide() { doc.hidden = true; listeners.get("visibilitychange")?.(); },
    };
  }

  test("defers the reload while the huddle is live and reloads after it ends", () => {
    let inHuddle = true;
    holdReloadsWhile(() => inHuddle);
    let reloads = 0;
    let waiting = 0;
    const t = manualTimers();
    const w = windowRig();
    const hooks = serviceWorkerHooks(() => { waiting++; }, {
      reloadWhenAway: createReloadWhenAway(() => { reloads++; }, w.doc, {
        busy: liveCallHere,
        idle: false,
        input: w.input,
        after: t.after,
      }),
    });

    // The deploy lands mid-call, and the person switches away from the window.
    hooks.onNeedReload();
    expect(waiting).toBe(1);
    w.hide();
    expect(reloads).toBe(0);
    // Still in the call at every recheck.
    t.runNext();
    t.runNext();
    expect(reloads).toBe(0);

    // The huddle ends: the next recheck reloads onto the new build, once.
    inHuddle = false;
    t.runNext();
    expect(reloads).toBe(1);
    expect(t.pending).toBe(0);
  });
});

// The desktop below-floor restart (cl-137, 2026-10-05).
describe("armFloorRestart", () => {
  const quietNow = (fn: () => void) => { fn(); return () => {}; };

  test("arms nothing during a live call, then restarts once the call has ended", () => {
    let restarts = 0;
    const args = { belowFloor: true, ready: true, stillLive: () => false, restart: () => { restarts++; }, whenQuiet: quietNow };
    expect(armFloorRestart({ ...args, live: true })).toBeNull();
    expect(restarts).toBe(0);
    // The effect runs again when the call ends.
    expect(armFloorRestart({ ...args, live: false })).not.toBeNull();
    expect(restarts).toBe(1);
  });

  test("a call that starts while waiting for a pause in typing still holds it", () => {
    let restarts = 0;
    let fire: () => void = () => {};
    let waitedMs = 0;
    let live = false;
    armFloorRestart({
      belowFloor: true,
      ready: true,
      live: false,
      stillLive: () => live,
      restart: () => { restarts++; },
      whenQuiet: (fn, maxMs) => { fire = fn; waitedMs = maxMs; return () => {}; },
    });
    expect(waitedMs).toBeGreaterThan(0);
    live = true;
    fire();
    expect(restarts).toBe(0);
  });

  test("nothing staged or not below the floor, nothing restarts", () => {
    const base = { live: false, stillLive: () => false, restart: () => { throw new Error("restarted"); }, whenQuiet: quietNow };
    expect(armFloorRestart({ ...base, belowFloor: false, ready: true })).toBeNull();
    expect(armFloorRestart({ ...base, belowFloor: true, ready: false })).toBeNull();
  });
});
