// The daemon beats every 30s and the device upsert wrote `last_seen: now`
// unconditionally, so every beat re-ran every listDevices and routing
// subscription in the fleet. The upsert now skips a beat that carries nothing
// new while last_seen is still fresh, which puts the whole throttle on this
// comparison: a false "unchanged" here silently drops a real device update.
import { describe, expect, test } from "bun:test";
import { deviceBeatChanged, sameHeartbeatValue } from "./lib/deviceBeat";
import { withLastPushAnswers } from "./lib/pushAccess";

describe("sameHeartbeatValue", () => {
  test("equal primitives match, different ones do not", () => {
    expect(sameHeartbeatValue("darwin", "darwin")).toBe(true);
    expect(sameHeartbeatValue("online", "offline")).toBe(false);
    expect(sameHeartbeatValue(5, 5)).toBe(true);
    expect(sameHeartbeatValue(true, false)).toBe(false);
  });

  test("a field absent on both sides is not a change", () => {
    expect(sameHeartbeatValue(undefined, undefined)).toBe(true);
  });

  test("a field the row has never held is a change, so it writes through", () => {
    expect(sameHeartbeatValue(undefined, "macOS - Ashots-MacBook")).toBe(false);
    expect(sameHeartbeatValue(undefined, [])).toBe(false);
    expect(sameHeartbeatValue("linux", undefined)).toBe(false);
  });

  test("arrays match on content, not identity (local_project_roots is rebuilt each beat)", () => {
    expect(sameHeartbeatValue(["/a", "/b"], ["/a", "/b"])).toBe(true);
    expect(sameHeartbeatValue(["/a", "/b"], ["/b", "/a"])).toBe(false);
    expect(sameHeartbeatValue(["/a"], ["/a", "/b"])).toBe(false);
  });

  test("records match on content (settings, git_plane)", () => {
    expect(sameHeartbeatValue({ stable: "team" }, { stable: "team" })).toBe(true);
    expect(sameHeartbeatValue({ stable: "team" }, { stable: "solo" })).toBe(false);
  });

  // The backend returns a row's keys sorted, and the beat's are in the order it was built in. An answer the server adds to
  // a report (pushAccess.withLastPushAnswers) goes last, and compared as text it made every such beat a write.
  test("the order of an object's keys is not a change, and a key that is only undefined is no key", () => {
    const stored = [{ origin: "git@github.com:acme/tool.git", origin_ok: true, push_ok: false, root: "/src/tool" }];
    const reported = [{ origin: "git@github.com:acme/tool.git", origin_ok: true, root: "/src/tool" }];
    expect(deviceBeatChanged({ git_plane: stored }, { git_plane: withLastPushAnswers(reported, stored) })).toBe(false);
    expect(deviceBeatChanged({ git_plane: stored }, { git_plane: withLastPushAnswers([{ ...reported[0], push_ok: true }], stored) })).toBe(true);
    expect(sameHeartbeatValue({ a: 1 }, { a: 1, b: undefined })).toBe(true);
    expect(sameHeartbeatValue({ a: 1, b: undefined }, { a: 1, c: 2 })).toBe(false);
    expect(sameHeartbeatValue({ a: 1, b: 2 }, { a: 1 })).toBe(false);
    expect(sameHeartbeatValue([], {})).toBe(false);
  });

  test("a nested change is still a change (cc_accounts usage)", () => {
    const before = { accounts: [{ id: "a", usage: { five_hour: 12 } }] };
    const after = { accounts: [{ id: "a", usage: { five_hour: 31 } }] };
    expect(sameHeartbeatValue(before, structuredClone(before))).toBe(true);
    expect(sameHeartbeatValue(before, after)).toBe(false);
  });
});

describe("deviceBeatChanged", () => {
  const NOW = 1_700_000_000_000;
  const existing = {
    platform: "darwin",
    status: "online",
    last_seen: NOW - 30_000,
    last_input_at: NOW - 600_000,
    local_project_roots: ["/Users/ashot/src"],
    settings: { stable: "team" },
  };
  // What a quiet beat 30s later looks like: same everything, a fresh last_seen,
  // and a last_input_at re-derived from the same real keystroke.
  const quietBeat = {
    platform: "darwin",
    status: "online" as const,
    last_seen: NOW,
    last_input_at: NOW - 600_400,
    local_project_roots: ["/Users/ashot/src"],
    settings: { stable: "team" },
  };

  test("a beat that says nothing new is not a change (this is what the throttle skips)", () => {
    expect(deviceBeatChanged(existing, quietBeat)).toBe(false);
  });

  test("a fresh last_seen alone is never the reason to write", () => {
    expect(deviceBeatChanged(existing, { last_seen: NOW })).toBe(false);
  });

  test("measurement drift on last_input_at does not count as input", () => {
    expect(deviceBeatChanged(existing, { last_input_at: NOW - 601_000 })).toBe(false);
    expect(deviceBeatChanged(existing, { last_input_at: NOW - 599_000 })).toBe(false);
  });

  test("real input writes through on this beat, so presence is not delayed", () => {
    expect(deviceBeatChanged(existing, { last_input_at: NOW - 2_000 })).toBe(true);
  });

  test("a device reporting input for the first time writes through", () => {
    expect(deviceBeatChanged({ ...existing, last_input_at: undefined }, { last_input_at: NOW })).toBe(true);
  });

  test("any other field the beat carries writes through", () => {
    expect(deviceBeatChanged(existing, { ...quietBeat, status: "offline" })).toBe(true);
    expect(deviceBeatChanged(existing, { ...quietBeat, settings: { stable: "solo" } })).toBe(true);
    expect(deviceBeatChanged(existing, { ...quietBeat, local_project_roots: ["/Users/ashot/src", "/tmp"] })).toBe(true);
    expect(deviceBeatChanged(existing, { ...quietBeat, loop_freeze_ms: 12_000 })).toBe(true);
  });

  // The hour freeze budget rides every beat, so an unrounded value would make
  // every beat a change and re-run every roster subscription in the fleet. The
  // daemon rounds the hour to 5s (freezeBeatFields) and this is the other half
  // of that contract: a repeat of the same rounded value must read as no news,
  // and one step of the rounding must write through.
  test("the freeze budget writes through only when its rounded value moves", () => {
    const frozen = {
      ...existing,
      loop_freeze_1h_ms: 215_000,
      loop_freeze_max_ms: 41_000,
      loop_freeze_top: "walk@recursiveWatcher.ts:138 60%",
    };
    const sameBudget = {
      loop_freeze_1h_ms: 215_000,
      loop_freeze_max_ms: 41_000,
      loop_freeze_top: "walk@recursiveWatcher.ts:138 60%",
    };
    expect(deviceBeatChanged(frozen, { ...quietBeat, ...sameBudget })).toBe(false);
    expect(deviceBeatChanged(frozen, { ...sameBudget, loop_freeze_1h_ms: 220_000 })).toBe(true);
    expect(deviceBeatChanged(frozen, { ...sameBudget, loop_freeze_max_ms: 42_000 })).toBe(true);
    expect(deviceBeatChanged(frozen, { ...sameBudget, loop_freeze_top: "scanDir@daemon.ts:900 80%" })).toBe(true);
    // A machine that has never reported the budget writes it through the first
    // time, so an upgraded daemon's first beat is not swallowed.
    expect(deviceBeatChanged(existing, { ...quietBeat, ...sameBudget })).toBe(true);
  });

  // A busy daemon's queue ages grow and its counts move on every beat and every
  // 10s command poll; compared exactly, each call rewrote the row (4 writes a
  // second across the fleet, 2026-12-15). Only a flip across zero is news now;
  // the 45s throttle refreshes the numbers.
  describe("sync queue and loop load", () => {
    const backlogged = {
      ...existing,
      pending_sync_count: 12,
      oldest_pending_ms: 540_000,
      pending_sync_messages: 904,
      pending_sync_conversations: 12,
      sync_no_progress_ms: 20_000,
      loop_freeze_ms: 3_000,
    };

    test("an age that grew and a count that moved are not a change", () => {
      expect(deviceBeatChanged(backlogged, {
        ...quietBeat,
        pending_sync_count: 15,
        oldest_pending_ms: 550_000,
        pending_sync_messages: 950,
        pending_sync_conversations: 14,
        sync_no_progress_ms: 30_000,
        loop_freeze_ms: 4_000,
      })).toBe(false);
    });

    test("a queue that drains writes through on this beat", () => {
      expect(deviceBeatChanged(backlogged, { ...quietBeat, pending_sync_count: 0 })).toBe(true);
      expect(deviceBeatChanged(backlogged, { ...quietBeat, oldest_pending_ms: 0 })).toBe(true);
      expect(deviceBeatChanged(backlogged, { ...quietBeat, sync_no_progress_ms: 0 })).toBe(true);
    });

    test("a queue that backs up or a loop that starts freezing writes through on this beat", () => {
      const idle = { ...backlogged, pending_sync_count: 0, oldest_pending_ms: 0, loop_freeze_ms: 0 };
      expect(deviceBeatChanged(idle, { ...quietBeat, pending_sync_count: 1 })).toBe(true);
      expect(deviceBeatChanged(idle, { ...quietBeat, oldest_pending_ms: 2_000 })).toBe(true);
      expect(deviceBeatChanged(idle, { ...quietBeat, loop_freeze_ms: 1_500 })).toBe(true);
      expect(deviceBeatChanged(idle, { ...quietBeat, pending_sync_count: 0, loop_freeze_ms: 0 })).toBe(false);
    });

    test("a row that never held the field writes it the first time", () => {
      expect(deviceBeatChanged(existing, { ...quietBeat, pending_sync_count: 0 })).toBe(true);
      expect(deviceBeatChanged(existing, { ...quietBeat, sync_no_progress_ms: 0 })).toBe(true);
    });
  });
});
