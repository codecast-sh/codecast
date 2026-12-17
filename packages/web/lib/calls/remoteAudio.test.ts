import { afterAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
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

// What the call reports, caught on its way out.
const analytics = { ...(await import("../analytics")) };
const sent: [string, unknown][] = [];
mock.module("../analytics", () => ({
  ...analytics,
  track: (event: string, props: unknown) => {
    sent.push([event, props]);
  },
}));

const { attachAudio, checkAudio, clearAudio, markAudioBlocked, roomBlocked, startAudioWatch } = await import("./remoteAudio");
const { useInboxStore } = await import("../../store/inboxStore");
const { noteDevices } = await import("./deviceRank");
const { __setMicListenForTest } = await import("./micLife");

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

// ── what the call sounded like, and what this side talked through ─────────

const HEADSET = "AirPods Pro (Bluetooth)";
const settle = () => new Promise((r) => setTimeout(r, 0));

/** A room with this side's microphone and one other person's voice. */
function fakeCall() {
  const state = {
    mic: { readyState: "live", label: `Default - ${HEADSET}` } as { readyState: string; label: string } | null,
    stats: {} as Record<string, number>,
  };
  const heardTrack = { readyState: "live" };
  const el = {
    dataset: {} as Record<string, string>,
    srcObject: { getAudioTracks: () => [heardTrack] },
    paused: false,
    remove() {},
    play: async () => {},
  };
  const voice: any = {
    kind: "audio",
    sid: "TR_voice",
    mediaStreamTrack: heardTrack,
    attach: () => el,
    detach: () => [],
    getReceiverStats: async () => state.stats,
  };
  const room: any = {
    localParticipant: {
      getTrackPublication: () => (state.mic ? { track: { _mediaStreamTrack: state.mic } } : undefined),
    },
    remoteParticipants: new Map([
      [
        "u2",
        {
          identity: "u2",
          getTrackPublication: () => ({ isSubscribed: true, isMuted: false, trackSid: "TR_voice", track: voice }),
        },
      ],
    ]),
  };
  return { room, voice, state };
}

/** The decoder's running totals after `seconds` of a voice, `gapMs` made up. */
const totals = (seconds: number, gapMs = 0) => ({
  totalSamplesDuration: seconds,
  concealedSamples: (gapMs / 1000) * 48_000,
  silentConcealedSamples: 0,
  packetsReceived: seconds * 50,
  packetsLost: 0,
  jitter: 0.004,
});

test("a call ends with one reading of how it sounded", async () => {
  const withDocument = replaceGlobals({
    document: {
      createElement: () => ({ style: {}, dataset: {}, appendChild() {} }),
      body: { appendChild() {} },
    },
  });
  const t0 = Date.UTC(2026, 11, 17, 10, 0, 0);
  sent.length = 0;
  try {
    const call = fakeCall();
    setSystemTime(new Date(t0));
    startAudioWatch(() => call.room);
    attachAudio(call.voice, "u2");

    // The first beat is a starting point and the second proves the voice is
    // arriving; the two after it are the stretch that is counted.
    for (const stats of [totals(0), totals(3), totals(6, 300), totals(9, 300)]) {
      call.state.stats = stats;
      await checkAudio();
    }

    setSystemTime(new Date(t0 + 45_000));
    clearAudio();
    expect(sent).toEqual([
      [
        "call_audio_quality",
        {
          seconds: 45,
          // The kind of microphone, and nothing of its name.
          mic: "bluetooth",
          filter: "browser",
          filter_stalls: 0,
          heard_s: 6,
          concealed_ms: 300,
          rough_beats: 1,
          voice_beats: 2,
          lost_pct: 0,
          jitter_ms: 4,
        },
      ],
    ]);
  } finally {
    setSystemTime();
    withDocument();
  }
});

test("a call that barely started reports nothing", () => {
  sent.length = 0;
  startAudioWatch(() => fakeCall().room);
  clearAudio();
  expect(sent).toEqual([]);
});

test("each microphone the call opens is a moment to listen to the built-in one", async () => {
  const mic = (deviceId: string, label: string) => ({ deviceId, label });
  noteDevices("audioinput", [
    mic("default", `Default - ${HEADSET}`),
    mic("bt-in", HEADSET),
    mic("mbp", "MacBook Pro Microphone (Built-in)"),
  ]);
  noteDevices("audiooutput", [mic("default", `Default - ${HEADSET}`), mic("bt-out", HEADSET)]);
  const listens: string[] = [];
  let now = 1_000_000;
  __setMicListenForTest(
    async (deviceId) => {
      listens.push(deviceId);
      return "live";
    },
    () => now,
  );
  try {
    const call = fakeCall();
    call.room.remoteParticipants.clear();
    // The join's capture: the headset's own microphone, as the OS chose.
    startAudioWatch(() => call.room);
    await settle();
    expect(listens).toEqual(["mbp"]);

    // Beats on the same capture open nothing.
    now += 60_000;
    await checkAudio();
    await checkAudio();
    await settle();
    expect(listens).toEqual(["mbp"]);

    // A new capture (the call moved, an unmute) asks again.
    call.state.mic = { readyState: "live", label: "MacBook Pro Microphone (Built-in)" };
    await checkAudio();
    await settle();
    expect(listens).toEqual(["mbp", "mbp"]);
  } finally {
    clearAudio();
    __setMicListenForTest(null);
    noteDevices("audiooutput", [mic("default", "Default - MacBook Pro Speakers (Built-in)")]);
  }
});
