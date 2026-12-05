import { afterAll, beforeEach, expect, test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";

// A window that only counts its listeners: the call must leave none behind.
const live = new Map<string, number>();
const restore = replaceGlobals({
  window: {
    addEventListener: (type: string) => live.set(type, (live.get(type) ?? 0) + 1),
    removeEventListener: (type: string) => live.set(type, (live.get(type) ?? 0) - 1),
  },
});
afterAll(restore);

const { clearAudio, markAudioBlocked, roomBlocked, startAudioWatch } = await import("./remoteAudio");
const { useInboxStore } = await import("../../store/inboxStore");

const presses = () => (live.get("pointerdown") ?? 0) + (live.get("keydown") ?? 0);
// The store adds press listeners of its own at load; count only what the call adds.
const baseline = presses();
const held = () => presses() - baseline;

beforeEach(() => clearAudio());

test("a call whose sound plays adds no window listener", () => {
  startAudioWatch(() => null);
  markAudioBlocked(false);
  expect(held()).toBe(0);
  clearAudio();
});

test("held sound arms the press listeners once, and playing again takes them off", () => {
  markAudioBlocked(true);
  markAudioBlocked(true);
  expect(held()).toBe(2);
  expect(useInboxStore.getState().call.audioBlocked).toBe(true);
  markAudioBlocked(false);
  expect(held()).toBe(0);
});

test("ending the call while the sound is held leaves nothing on the window", () => {
  markAudioBlocked(true);
  clearAudio();
  expect(held()).toBe(0);
  expect(useInboxStore.getState().call.audioBlocked).toBe(false);
});

test("only an explicit false from the room means blocked", () => {
  expect(roomBlocked({ canPlaybackAudio: false } as any)).toBe(true);
  expect(roomBlocked({ canPlaybackAudio: true } as any)).toBe(false);
  expect(roomBlocked({} as any)).toBe(false);
});
