// The scribe's own voice stays in the transcript when its microphone changes.
//
// In cl-294 the scribing person spoke for twenty minutes and none of it was
// written down, while the other voice was. A device change restarts the
// microphone and then rebuilds its noise filter, and the second step puts a new
// filtered track on the call without a restart: the recognizer stayed on the
// filter's old, stopped output and heard silence for the rest of the stretch.
//
// Real livekit LocalAudioTrack, real krispFilter, real transcription and engine;
// only the browser, the filter's WASM and the network are stand-ins, because the
// bug lives in which of those four replaces the track and which of them says so.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { ConnectionState, LocalAudioTrack, Track } from "livekit-client";
import { __setKrispLoaderForTest, KRISP_PROCESSOR_NAME, syncRoomNoiseCancellation } from "../calls/krispFilter";
import { __resetAsrCaptureForTest } from "../calls/asrPipe";
import { FOLLOW_ROOM_MS, getScribeStatus, startScribe, stopScribe } from "../calls/transcription";

class FakeTrack extends EventTarget {
  kind = "audio";
  readyState = "live";
  enabled = true;
  muted = false;
  constructor(public label: string) {
    super();
  }
  getConstraints() {
    return {};
  }
  getSettings() {
    return { deviceId: this.label, sampleRate: 48_000 };
  }
  async applyConstraints() {}
  stop() {
    this.readyState = "ended";
  }
}

/** What the recognizers are reading right now. */
const reading = new Set<FakeTrack>();

class FakeAudioContext {
  state = "running";
  sampleRate = 48_000;
  destination = {};
  async resume() {}
  async close() {}
  createMediaStreamSource(stream: { tracks: FakeTrack[] }) {
    const track = stream.tracks[0]!;
    return { connect: () => void reading.add(track), disconnect: () => void reading.delete(track) };
  }
  createScriptProcessor() {
    return { onaudioprocess: null, connect() {}, disconnect() {} };
  }
  createGain() {
    return { gain: { value: 1 }, connect() {}, disconnect() {} };
  }
  createAnalyser() {
    return { fftSize: 0, getByteTimeDomainData: (a: Uint8Array) => a.fill(1), connect() {}, disconnect() {} };
  }
}

let opened = 0;
let follow: (() => void) | null = null;
const originals: Record<string, any> = {};
const originalMedia = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");

beforeEach(() => {
  reading.clear();
  opened = 0;
  follow = null;
  for (const name of ["AudioContext", "MediaStream", "setInterval"]) originals[name] = (globalThis as any)[name];
  __resetAsrCaptureForTest();
  (globalThis as any).AudioContext = FakeAudioContext;
  (globalThis as any).MediaStream = class {
    constructor(public tracks: FakeTrack[]) {}
    getTracks() {
      return this.tracks;
    }
  };
  (globalThis as any).setInterval = (fn: () => void, ms: number, ...rest: any[]) => {
    if (ms === FOLLOW_ROOM_MS) follow = fn;
    return originals.setInterval(fn, ms, ...rest);
  };
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [new FakeTrack(`mic ${++opened}`)] }) },
  });
  // The package's own order (0.4.6): a restart builds a new output with the
  // filter off, and a new processor builds another.
  let outputs = 0;
  __setKrispLoaderForTest(async () => ({
    isKrispNoiseFilterSupported: () => true,
    KrispNoiseFilter: () => {
      let on = false;
      const p: any = {
        name: KRISP_PROCESSOR_NAME,
        init: async () => void (p.processedTrack = new FakeTrack(`filtered ${++outputs}`)),
        restart: async () => {
          on = false;
          p.processedTrack = new FakeTrack(`filtered ${++outputs}`);
        },
        destroy: async () => void (p.processedTrack = undefined),
        setEnabled: async (v: boolean) => (on = v),
        isEnabled: () => on,
      };
      return p;
    },
  }));
});

afterEach(async () => {
  await stopScribe();
  __setKrispLoaderForTest(null);
  __resetAsrCaptureForTest();
  for (const [name, value] of Object.entries(originals)) (globalThis as any)[name] = value;
  if (originalMedia) Object.defineProperty(navigator, "mediaDevices", originalMedia);
  else delete (navigator as any).mediaDevices;
});

async function callWithFilteredMic(action: () => Promise<any> = () => new Promise(() => {})) {
  const mic = new LocalAudioTrack(new FakeTrack("mic 0") as any, undefined, false, new FakeAudioContext() as any);
  mic.source = Track.Source.Microphone;
  const sender: any = { track: null, replaceTrack: async (t: any) => void (sender.track = t) };
  (mic as any)._sender = sender;
  const pub = { trackSid: "TR_mic", track: mic, audioTrack: mic, isMuted: false };
  const room: any = {
    state: ConnectionState.Connected,
    localParticipant: { identity: "u-me", name: "Me", getTrackPublication: () => pub },
    remoteParticipants: new Map(),
    on() {},
    off() {},
  };
  await syncRoomNoiseCancellation(room, true);
  const convex: any = { mutation: async () => ({ transcript_id: "tr-1", role: "scribe" }), action };
  await startScribe({ convex, room, roomKey: "channel:c1" });
  return { mic, room, sender };
}

const heard = () => [...reading].map((t) => ({ track: t.label, live: t.readyState === "live" }));

test("a device change that rebuilds the noise filter leaves the scribe reading the live microphone", async () => {
  const { mic, room, sender } = await callWithFilteredMic();
  expect([...reading]).toEqual([sender.track]);

  // What callManager.applyDevice does when a device comes or goes.
  await mic.restartTrack();
  await syncRoomNoiseCancellation(room, true);

  expect(heard()).toEqual([{ track: sender.track.label, live: true }]);
  expect(getScribeStatus().trackCount).toBe(1);
});

test("turning the noise filter off mid-call leaves the scribe reading the live microphone", async () => {
  const { room, sender } = await callWithFilteredMic();
  await syncRoomNoiseCancellation(room, false);
  expect(heard()).toEqual([{ track: sender.track.label, live: true }]);
});

test("a track replaced with no event at all is picked up on the next look at the room", async () => {
  const { mic, sender } = await callWithFilteredMic();
  // detachFilter's last resort, when livekit's own stop throws: no event.
  const old = mic.getProcessor()!.processedTrack as unknown as FakeTrack;
  old.stop();
  (mic as any).processor = undefined;
  await sender.replaceTrack((mic as any)._mediaStreamTrack);
  expect(heard()).toEqual([{ track: old.label, live: false }]);

  follow!();
  expect(heard()).toEqual([{ track: "mic 0", live: true }]);
});
