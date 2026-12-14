// One arriving chat message must make exactly one sound.
//
// Two layers watch the same arrival and neither can see the other. The in-page
// toast (`useChatToasts`) reads the chat rail. The notification watcher
// (`DesktopProvider`) reads notification rows and covers the unfocused case,
// because the OS banner it raises is silent. Both were right to sound it, so
// an unfocused window blipped twice, about 15 ms apart, on every arrival — the
// nit the real-speech run heard on every voice message finalize.
//
// The collapse is keyed on the chat message id, which both feeds carry. These
// tests drive the real `soundChatMessage` and count the recordings it starts,
// the same way the browser run identified cues: by the nodes they create, not
// by a claim that something played.

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createNotificationDelivery, installNotificationDelivery, type ClaimResult } from "../notificationDelivery";
import { useInboxStore } from "../../store/inboxStore";

// ── a stand-in AudioContext that counts what a cue builds ──────────────────

let oscStarts = 0;
let bufferStarts = 0;
/** Starts of a decoded recording (a cue's sample), apart from noise buffers. */
let sampleStarts = 0;

function fakeParam() {
  return {
    value: 0,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    exponentialRampToValueAtTime() {},
  };
}

class FakeAudioContext {
  state = "running";
  sampleRate = 48_000;
  currentTime = 0;
  destination = {};
  resume() {}
  createGain() {
    return { gain: fakeParam(), connect() {} };
  }
  createOscillator() {
    return {
      type: "sine",
      frequency: fakeParam(),
      connect() {},
      start() {
        oscStarts++;
      },
      stop() {},
    };
  }
  createBuffer(_ch: number, len: number) {
    return { getChannelData: () => new Float32Array(len) };
  }
  decodeAudioData() {
    return Promise.resolve({ decoded: true });
  }
  createBufferSource() {
    return {
      buffer: null as any,
      connect() {},
      start() {
        bufferStarts++;
        if (this.buffer?.decoded) sampleStarts++;
      },
      stop() {},
    };
  }
  createBiquadFilter() {
    return { type: "bandpass", frequency: fakeParam(), Q: fakeParam(), connect() {} };
  }
}

(globalThis as any).AudioContext = FakeAudioContext;
// Every recording loads as an opaque buffer; the fake decoder marks it.
globalThis.fetch = (async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })) as any;

/** Let a recording's fetch and decode finish, so its start is counted. */
const settle = () => new Promise((r) => setTimeout(r, 0));

// Spread the real module and override only the leader flag: `mock.module`
// replaces it for the whole test process, and a partial stand-in would break
// every other file that imports it.
const realDesktop = await import("../desktop");
let isLeader = true;
mock.module("../desktop", () => ({
  ...realDesktop,
  isNotificationLeader: () => isLeader,
}));

const { soundChatMessage, resetAudioContext } = await import("../sounds");
const { soundIdle, soundCallRing, soundSend, previewSoundCategory } = await import("../sounds");

function setWindowRoleForTest(leader: boolean) {
  isLeader = leader;
}

describe("one arrival, one sound", () => {
  beforeEach(() => {
    oscStarts = 0;
    bufferStarts = 0;
    sampleStarts = 0;
    // sounds.ts caches one AudioContext for the whole process, so without this
    // whichever sound test file runs first pins its stand-in for the rest and
    // the others count nothing. See `resetAudioContext`.
    resetAudioContext();
    setWindowRoleForTest(true);
  });

  afterEach(() => {
    setWindowRoleForTest(true);
  });

  test("agent tabs create no audio graph until explicitly opted into alert testing", async () => {
    const previous = globalThis.sessionStorage;
    const values = new Map([["codecast-agent-tab", "1"]]);
    globalThis.sessionStorage = { getItem: (key: string) => values.get(key) ?? null } as Storage;
    try {
      soundChatMessage("agent-silent");
      soundIdle();
      soundCallRing();
      soundSend();
      previewSoundCategory("chat");
      await settle();
      expect(oscStarts).toBe(0);
      expect(bufferStarts).toBe(0);
      values.set("codecast-agent-alerts", "1");
      soundChatMessage("agent-opted-in");
      await settle();
      expect(sampleStarts).toBe(1);
    } finally {
      globalThis.sessionStorage = previous;
    }
  });

  // Mute this device (lib/deviceMute.ts): the machine's own setting outranks
  // every synced switch, and the previews too, since nobody here can hear them.
  test("a muted device plays no cue, previews included", async () => {
    const { setDeviceMuted } = await import("../deviceMute");
    setDeviceMuted(true);
    try {
      soundChatMessage("muted-device");
      soundIdle();
      soundCallRing();
      soundSend();
      previewSoundCategory("chat");
      previewSoundCategory("sessions");
      await settle();
      expect(oscStarts).toBe(0);
      expect(bufferStarts).toBe(0);
    } finally {
      setDeviceMuted(false);
    }
    soundSend();
    await settle();
    expect(oscStarts).toBeGreaterThan(0);
  });

  test("a ring cancelled while its delivery waits stays silent", async () => {
    const previous = useInboxStore.getState().myCalls;
    useInboxStore.setState({ myCalls: { ...previous, incoming: [{ _id: "cancelled-invite" }] } });
    let resolve!: (result: ClaimResult) => void;
    const stop = installNotificationDelivery(createNotificationDelivery({
      remote: () => new Promise((r) => { resolve = r; }),
      fallback: async () => true,
      suppressed: () => false,
    }));
    try {
      soundCallRing(0, "cancelled-invite");
      await Promise.resolve();
      useInboxStore.setState({ myCalls: { ...previous, incoming: [] } });
      resolve("claimed");
      await settle();
      expect(sampleStarts).toBe(0);
    } finally {
      stop();
      useInboxStore.setState({ myCalls: previous });
    }
  });

  test("a browser that cannot play audio does not reserve the alert", async () => {
    const previous = globalThis.AudioContext;
    globalThis.AudioContext = class extends FakeAudioContext {
      state = "suspended";
    } as any;
    resetAudioContext();
    let claims = 0;
    const stop = installNotificationDelivery(createNotificationDelivery({
      remote: async () => "claimed",
      fallback: async () => { claims++; return true; },
      suppressed: () => false,
    }));
    try {
      soundChatMessage("autoplay-blocked");
      await Promise.resolve();
      await Promise.resolve();
      await settle();
      expect(claims).toBe(0);
      expect(sampleStarts).toBe(0);
    } finally {
      stop();
      globalThis.AudioContext = previous;
      resetAudioContext();
    }
  });

  test("a chat message plays the marimba recording and nothing else", async () => {
    soundChatMessage("msg-baseline");
    await settle();
    expect(sampleStarts).toBe(1);
    expect(oscStarts).toBe(0);
  });

  test("both layers answering the same message sound it once", async () => {
    soundChatMessage("msg-1"); // the toast layer, off the chat rail
    soundChatMessage("msg-1"); // DesktopProvider, off the notification row
    await settle();
    expect(sampleStarts).toBe(1);
  });

  test("two different messages still sound twice", async () => {
    soundChatMessage("msg-2");
    soundChatMessage("msg-3");
    await settle();
    expect(sampleStarts).toBe(2);
  });

  test("an unkeyed call is never collapsed", async () => {
    // A caller with no message id in hand must still be heard. Silence is the
    // worse failure of the two, so an unknown key opts out of the collapse.
    soundChatMessage();
    soundChatMessage();
    await settle();
    expect(sampleStarts).toBe(2);
  });

  test("a non-leader window stays silent and claims no key", async () => {
    setWindowRoleForTest(false);
    soundChatMessage("msg-4");
    await settle();
    expect(sampleStarts).toBe(0);

    // The suppressed call must not have consumed the key: the leader window
    // gets its sound when it observes the same message.
    setWindowRoleForTest(true);
    soundChatMessage("msg-4");
    await settle();
    expect(sampleStarts).toBe(1);
  });
});
