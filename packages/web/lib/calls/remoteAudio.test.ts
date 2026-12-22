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
  // Shaped like livekit-client 2.21: its getReceiverStats leaves out the
  // packet counts, which only the receiver's own inbound-rtp report carries.
  const voice: any = {
    kind: "audio",
    sid: "TR_voice",
    mediaStreamTrack: heardTrack,
    attach: () => el,
    detach: () => [],
    getReceiverStats: async () => {
      const { packetsReceived, packetsLost, ...rest } = state.stats;
      void packetsReceived;
      void packetsLost;
      return rest;
    },
    receiver: { getStats: async () => new Map([["in", { type: "inbound-rtp", ...state.stats }]]) },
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
          soundless_beats: 0,
          stopped_beats: 0,
          mic_open_beats: 0,
          mic_sound_beats: 0,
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

// ── this side's own voice leaving (ct-114721) ────────────────────────────

/** A room whose own microphone is open and published, with the sender that
 *  carries it out. */
function sendingCall() {
  const raw: any = { readyState: "live", label: "AirPods Pro (Bluetooth)", applyConstraints: async () => {} };
  const sender: any = { track: raw, sent: 0, replaceTrack: async (t: any) => (sender.track = t) };
  sender.getStats = async () => new Map([["out", { type: "outbound-rtp", packetsSent: sender.sent }]]);
  const restarts: number[] = [];
  const mic: any = {
    sender,
    _mediaStreamTrack: raw,
    mediaStreamTrack: raw,
    processor: undefined,
    getProcessor: () => mic.processor,
    setProcessor: async () => {},
    stopProcessor: async () => {},
    restartTrack: async () => restarts.push(Date.now()),
  };
  const room: any = {
    localParticipant: { getTrackPublication: () => ({ isMuted: false, track: mic, audioTrack: mic }) },
    remoteParticipants: new Map(),
  };
  return { room, raw, sender, mic, restarts };
}

test("a sender left holding a stopped capture is put back on the live one, quietly", async () => {
  sent.length = 0;
  useInboxStore.getState().setCallState({ muted: false, phase: "connected" });
  const call = sendingCall();
  try {
    startAudioWatch(() => call.room);
    call.sender.sent = 150;
    await checkAudio();
    // What a filter that would not come off leaves behind.
    call.sender.track = { readyState: "ended" };
    call.sender.sent = 151;
    await checkAudio();
    expect(call.sender.track).toBe(call.raw);
    call.sender.sent = 300;
    await checkAudio();
    expect(useInboxStore.getState().call.micNotSent).toBeFalsy();
    expect(sent.filter(([e]) => e === "call_mic_send_fault")).toEqual([
      ["call_mic_send_fault", { fault: "ended", repaired: true, mic: "bluetooth", filter: "browser", filter_stalls: 0 }],
    ]);
  } finally {
    clearAudio();
    useInboxStore.getState().setCallState({ muted: true });
  }
});

test("an open microphone whose packets stop is restarted, and the speaker told when that does not take", async () => {
  sent.length = 0;
  useInboxStore.getState().setCallState({ muted: false, phase: "connected" });
  const call = sendingCall();
  try {
    startAudioWatch(() => call.room);
    call.sender.sent = 150;
    await checkAudio();
    // Everything reads live, and nothing leaves.
    await checkAudio();
    expect(call.restarts.length).toBe(1);
    expect(useInboxStore.getState().call.micNotSent).toBeFalsy();
    await checkAudio();
    expect(useInboxStore.getState().call.micNotSent).toBe(true);
    expect(sent.filter(([e]) => e === "call_mic_send_fault").map(([, p]) => p)).toEqual([
      { fault: "stalled", repaired: false, mic: "bluetooth", filter: "browser", filter_stalls: 0 },
    ]);
    // The voice moves again: the notice goes.
    call.sender.sent = 400;
    await checkAudio();
    expect(useInboxStore.getState().call.micNotSent).toBe(false);
  } finally {
    clearAudio();
    useInboxStore.getState().setCallState({ muted: true });
  }
});

test("a muted microphone owes nothing", async () => {
  useInboxStore.getState().setCallState({ muted: true, phase: "connected" });
  const call = sendingCall();
  try {
    startAudioWatch(() => call.room);
    await checkAudio();
    await checkAudio();
    await checkAudio();
    expect(call.restarts.length).toBe(0);
    expect(useInboxStore.getState().call.micNotSent).toBeFalsy();
  } finally {
    clearAudio();
  }
});

test("a voice whose packets stop is named as not reaching the call, apart from what this window can fix", async () => {
  const withDocument = replaceGlobals({
    document: { createElement: () => ({ style: {}, dataset: {}, appendChild() {} }), body: { appendChild() {} } },
  });
  try {
    const call = fakeCall();
    startAudioWatch(() => call.room);
    attachAudio(call.voice, "u2");
    call.state.stats = totals(3);
    await checkAudio();
    await checkAudio();
    await checkAudio();
    expect(useInboxStore.getState().call.notArriving).toEqual(["u2"]);
    expect(useInboxStore.getState().call.unheard).toEqual([]);
    call.state.stats = totals(6);
    await checkAudio();
    expect(useInboxStore.getState().call.notArriving).toEqual([]);
  } finally {
    clearAudio();
    withDocument();
  }
});

// ── a voice that arrives and makes no sound here (ct-116045) ──────────────

/** Beats three seconds apart, as the watch runs them. */
const BEAT0 = Date.UTC(2026, 11, 21, 18, 41, 0);

/** A call hearing one person, with a document to hold the element. `beat(s,
 *  energy)` is the watch's beat at second `s`, the decoder having put out
 *  `energy` in all; `speech(on, s)` is the server's word that the person
 *  started or stopped talking, reaching this window at second `s`. */
async function listening(
  run: (c: {
    beat: (s: number, energy: number) => Promise<string[]>;
    speech: (on: boolean, s: number) => void;
    call: ReturnType<typeof fakeCall>;
    person: any;
    pub: any;
    asked: boolean[];
  }) => Promise<void>,
) {
  const withDocument = replaceGlobals({
    document: { createElement: () => ({ style: {}, dataset: {}, appendChild() {} }), body: { appendChild() {} } },
  });
  sent.length = 0;
  useInboxStore.getState().setCallState({ phase: "connected", reconnecting: false });
  try {
    const call = fakeCall();
    const person: any = call.room.remoteParticipants.get("u2");
    const asked: boolean[] = [];
    const pub: any = {
      ...person.getTrackPublication(),
      setSubscribed: (on: boolean) => {
        asked.push(on);
        pub.track = on ? call.voice : null;
      },
    };
    person.getTrackPublication = () => pub;
    setSystemTime(new Date(BEAT0));
    startAudioWatch(() => call.room);
    attachAudio(call.voice, "u2");
    await run({
      call,
      person,
      pub,
      asked,
      beat: async (s, energy) => {
        setSystemTime(new Date(BEAT0 + s * 1000));
        call.state.stats = { ...totals(s), totalAudioEnergy: energy };
        const found = await checkAudio();
        await settle();
        return found;
      },
      // livekit-client stamps only the start, with its own clock.
      speech: (on, s) => {
        if (on && !person.isSpeaking) person.lastSpokeAt = new Date(BEAT0 + s * 1000);
        person.isSpeaking = on;
      },
    });
  } finally {
    clearAudio();
    setSystemTime();
    useInboxStore.getState().setCallState({ reconnecting: false });
    withDocument();
  }
}

const faults = () => sent.filter(([e]) => e === "call_audio_fault").map(([, p]) => (p as { fault: string }).fault);
const unheard = () => useInboxStore.getState().call.unheard;

test("a voice the room hears talking, whose packets decode to nothing here, is resubscribed and then named", () =>
  listening(async ({ beat, speech, pub, call, asked }) => {
    await beat(3, 0.2);
    speech(true, 4);
    // Packets, a live element, and not one bit of sound.
    expect(await beat(6, 0.2)).toEqual(["soundless"]);
    expect(asked).toEqual([false, true]);
    expect(unheard()).toEqual([]);

    // A beat that lands while the new copy is on its way settles nothing.
    pub.track = null;
    expect(await beat(9, 0.2)).toEqual(["ok"]);
    pub.track = call.voice;
    await beat(12, 0.2);

    // A pause in the talk is no evidence either way.
    speech(false, 13);
    await beat(15, 0.2);
    expect(unheard()).toEqual([]);

    speech(true, 16);
    await beat(18, 0.2);
    expect(unheard()).toEqual(["u2"]);
    expect(faults()).toEqual(["soundless"]);
    // One new copy per fault: resubscribing on every beat would chop the call.
    expect(asked).toEqual([false, true]);

    // Still named through the next pause, and gone once the voice sounds.
    speech(false, 19);
    await beat(21, 0.2);
    expect(unheard()).toEqual(["u2"]);
    await beat(24, 0.4);
    expect(unheard()).toEqual([]);
  }));

test("a short word lost whole inside one beat is a fault too", () =>
  listening(async ({ beat, speech }) => {
    await beat(3, 0.2);
    speech(true, 4.8);
    speech(false, 5.3);
    expect(await beat(6, 0.2)).toEqual(["soundless"]);
  }));

test("a word heard just before a beat is not a fault when the server's word of it lands after", async () => {
  for (const lag of [0.05, 0.2, 0.4, 0.8, 1.2])
    await listening(async ({ beat, speech, asked }) => {
      await beat(0, 0.2);
      await beat(3, 0.21);
      speech(true, 3 + lag);
      speech(false, 3.4 + lag);
      expect(await beat(6, 0.21)).toEqual(["ok"]);
      expect(asked).toEqual([]);
    });
});

test("a person who is not talking is not a fault", () =>
  listening(async ({ beat }) => {
    for (let s = 3; s <= 12; s += 3) expect(await beat(s, 0)).toEqual(["ok"]);
  }));

test("speech from before the link dropped counts for nothing until the server says it again", async () => {
  const reconnecting = (on: boolean) => useInboxStore.getState().setCallState({ reconnecting: on });
  // A drop a beat sees, and one that comes and goes between two beats.
  for (const seen of [true, false])
    await listening(async ({ beat, speech, asked }) => {
      speech(true, 0.5);
      await beat(3, 0.2);
      await beat(6, 0.3);
      reconnecting(true);
      if (seen) expect(await beat(9, 0.3)).toEqual(["ok"]);
      else setSystemTime(new Date(BEAT0 + 8_000));
      reconnecting(false);
      // They finished during the drop, and nothing ever says so: isSpeaking stays.
      for (const s of [12, 15, 18]) expect(await beat(s, 0.3)).toEqual(["ok"]);
      expect(asked).toEqual([]);
      expect(unheard()).toEqual([]);
      // The next time they talk is judged as ever.
      speech(false, 19);
      speech(true, 19.5);
      expect(await beat(21, 0.3)).toEqual(["soundless"]);
    });
});

test("a rejoin is not a silent voice, and does not use up the report of a real one", () =>
  listening(async ({ call, person: p }) => {
    call.state.stats = totals(300);
    await checkAudio();
    // They leave and come back: a new track, counting from zero.
    call.voice.sid = "TR_again";
    p.getTrackPublication = () => ({ isSubscribed: true, isMuted: false, trackSid: "TR_again", track: call.voice });
    attachAudio(call.voice, "u2");
    call.state.stats = totals(3);
    expect(await checkAudio()).toEqual(["ok"]);
    expect(faults()).toEqual([]);
    // Now it does stop, and after another rejoin it stops again: both told.
    await checkAudio();
    call.voice.sid = "TR_third";
    p.getTrackPublication = () => ({ isSubscribed: true, isMuted: false, trackSid: "TR_third", track: call.voice });
    attachAudio(call.voice, "u2");
    await checkAudio();
    await checkAudio();
    expect(faults()).toEqual(["silent", "silent"]);
  }));

test("the call's reading tells a microphone that sent silence from one that sent a voice", async () => {
  sent.length = 0;
  const t0 = Date.UTC(2026, 11, 21, 18, 41, 0);
  useInboxStore.getState().setCallState({ muted: false, phase: "connected" });
  const call = sendingCall();
  let energy = 0;
  call.sender.getStats = async () =>
    new Map<string, object>([
      ["out", { type: "outbound-rtp", packetsSent: call.sender.sent }],
      ["src", { type: "media-source", totalAudioEnergy: energy }],
    ]);
  try {
    setSystemTime(new Date(t0));
    startAudioWatch(() => call.room);
    // A starting point, a beat of voice, then two of packets carrying nothing.
    for (const e of [0, 0.3, 0.3, 0.3]) {
      energy = e;
      call.sender.sent += 150;
      await checkAudio();
    }
    setSystemTime(new Date(t0 + 45_000));
    clearAudio();
    expect(sent.find(([e]) => e === "call_audio_quality")?.[1]).toMatchObject({ mic_open_beats: 3, mic_sound_beats: 1 });
  } finally {
    setSystemTime();
    clearAudio();
    useInboxStore.getState().setCallState({ muted: true });
  }
});
