import { afterEach, describe, expect, test } from "bun:test";
import { ConnectionState, Track } from "livekit-client";
import {
  __setKrispLoaderForTest,
  isKrispActiveOnRoom,
  KRISP_PROCESSOR_NAME,
  micSenderState,
  repairMicSender,
  noiseFilterFellBehind,
  noiseFilterStalls,
  syncRoomNoiseCancellation,
  type KrispModule,
} from "../calls/krispFilter";
import { bluetoothHfpConflict, clearMicInstead, headsetBehindDefault } from "../calls/bluetoothAudioHint";
import { getRoomAudioStats } from "../calls/audioDiagnostics";

function fakeAudioEnv(opts: { ctxState?: "running" | "suspended"; enableResult?: boolean; throwOnEnable?: boolean; stopThrows?: boolean } = {}) {
  const appliedRaw: any[] = [];
  const appliedTrack: any[] = [];
  let resumed = 0;
  let stopped = 0;
  let enabled = false;
  let publishedTo: unknown = null;

  const rawTrack = {
    readyState: "live",
    label: "MacBook Pro Microphone (Built-in)",
    getSettings: () => ({
      deviceId: "builtin-mic",
      sampleRate: 48_000,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: !enabled,
      voiceIsolation: false,
      autoGainControl: true,
    }),
    applyConstraints: async (c: any) => {
      appliedRaw.push(c);
    },
  };

  const audioContext: any = {
    state: opts.ctxState ?? "running",
    sampleRate: 48_000,
    resume: async () => {
      resumed += 1;
      audioContext.state = "running";
    },
  };

  // The RTCRtpSender: what actually leaves the machine.
  const sender: any = {
    track: rawTrack,
    replaceTrack: async (t: any) => {
      sender.track = t;
    },
  };

  const localAudioTrack: any = {
    sender,
    _mediaStreamTrack: rawTrack,
    mediaStreamTrack: rawTrack,
    audioContext,
    currentBitrate: 72_000,
    setAudioContext(ctx: any) {
      this.audioContext = ctx;
    },
    processor: undefined as any,
    getProcessor: () => localAudioTrack.processor,
    // livekit-client 2.21: stopping the old filter (which may throw, below)
    // comes before the new one's output goes on the sender.
    setProcessor: async (proc: any) => {
      await proc.init();
      if (localAudioTrack.processor) await localAudioTrack.stopProcessor();
      localAudioTrack.processor = proc;
      await sender.replaceTrack(proc.processedTrack);
    },
    // livekit-client 2.21's order: the filter's output is stopped first, then
    // destroy and applyConstraints are awaited, and only then does the raw
    // capture go back on the sender. `stopThrows` is applyConstraints refusing.
    stopProcessor: async () => {
      stopped += 1;
      if (localAudioTrack.processor) localAudioTrack.processor.processedTrack.readyState = "ended";
      if (opts.stopThrows) {
        const err = new Error("Cannot satisfy constraints");
        err.name = "OverconstrainedError";
        throw err;
      }
      localAudioTrack.processor = undefined;
      enabled = false;
      await sender.replaceTrack(rawTrack);
    },
    applyConstraints: async (c: any) => {
      appliedTrack.push(c);
    },
    getSenderStats: async () => ({
      packetsSent: 500,
      packetsLost: 2,
      bytesSent: 180_000,
      roundTripTime: 0.024,
      jitter: 0.003,
    }),
  };

  const room: any = {
    state: ConnectionState.Connected,
    audioContext,
    engine: { url: "wss://proj.livekit.cloud" },
    localParticipant: {
      getTrackPublication: (source: unknown) =>
        source === Track.Source.Microphone
          ? { isMuted: false, audioTrack: localAudioTrack, track: localAudioTrack }
          : undefined,
    },
    remoteParticipants: new Map([
      [
        "u2",
        {
          identity: "u2",
          name: "Tushar",
          getTrackPublication: (source: unknown) =>
            source === Track.Source.Microphone
              ? {
                  isMuted: false,
                  audioTrack: {
                    currentBitrate: 68_000,
                    getReceiverStats: async () => ({
                      jitter: 0.004,
                      bytesReceived: 96_000,
                      concealedSamples: 480,
                      concealmentEvents: 1,
                      totalSamplesDuration: 10,
                    }),
                  },
                }
              : undefined,
        },
      ],
    ]),
  };

  let createdProcessors = 0;
  let selectedQuality: string | undefined;
  let lastOpts: Parameters<KrispModule["KrispNoiseFilter"]>[0];
  __setKrispLoaderForTest(async () => ({
    isKrispNoiseFilterSupported: () => true,
    KrispNoiseFilter: (kOpts) => {
      createdProcessors += 1;
      selectedQuality = kOpts?.quality;
      lastOpts = kOpts;
      // Mirrors @livekit/krisp-noise-filter 0.4.x: `onPublish` fires
      // `this.setEnabled(true)` unawaited, and `restart()` swaps in a WASM node
      // that is not ready while the processor still believes it is, so enabling
      // that node throws WASM_OR_WORKER_NOT_READY.
      let nodeReady = false;
      return {
        name: KRISP_PROCESSOR_NAME,
        processedTrack: { readyState: "live", label: "krisp" } as any,
        init: async () => {
          nodeReady = true;
        },
        async restart() {
          nodeReady = false;
          enabled = false;
        },
        destroy: async () => {
          enabled = false;
        },
        async onPublish(r: any) {
          publishedTo = r;
          void this.setEnabled(true);
        },
        setEnabled: async (on: boolean) => {
          if (opts.throwOnEnable) throw new Error("server refused enc");
          if (opts.enableResult === false && on) return false;
          if (on && !nodeReady) throw new Error("WASM_OR_WORKER_NOT_READY");
          enabled = on;
          return on;
        },
        isEnabled: () => enabled,
      };
    },
  }));

  return {
    room,
    rawTrack,
    sender,
    restartMic: () => localAudioTrack.processor?.restart(),
    /** What @livekit/krisp-noise-filter 0.4.6 does when its worker falls
     *  `bufferOverflowMs` behind: switch the filter off, the microphone left
     *  raw, then tell whoever asked. */
    fallBehind: () => {
      enabled = false;
      lastOpts?.onBufferDrop?.();
    },
    filterOptions: () => lastOpts,
    appliedRaw,
    appliedTrack,
    stats: () => ({ resumed, stopped, enabled, publishedTo, createdProcessors, selectedQuality }),
  };
}

afterEach(() => {
  __setKrispLoaderForTest(null);
});

describe("krisp noise cancellation", () => {
  test("resumes a suspended voice-host AudioContext, attaches high-quality Krisp, and disables browser noiseSuppression", async () => {
    const env = fakeAudioEnv({ ctxState: "suspended" });
    const active = await syncRoomNoiseCancellation(env.room, true);
    expect(active).toBe(true);
    expect(isKrispActiveOnRoom(env.room)).toBe(true);
    expect(env.stats()).toMatchObject({
      resumed: 1,
      enabled: true,
      publishedTo: env.room,
      createdProcessors: 1,
      selectedQuality: "high",
    });
    expect(env.appliedRaw.at(-1)).toEqual({ noiseSuppression: false, voiceIsolation: false });

    // Idempotent when reconciled again (e.g. after a device check or unmute).
    expect(await syncRoomNoiseCancellation(env.room, true)).toBe(true);
    expect(env.stats().createdProcessors).toBe(1);
  });

  test("toggling off stops the Krisp processor and restores single-layer browser noiseSuppression", async () => {
    const env = fakeAudioEnv();
    await syncRoomNoiseCancellation(env.room, true);
    expect(await syncRoomNoiseCancellation(env.room, false)).toBe(false);
    expect(isKrispActiveOnRoom(env.room)).toBe(false);
    expect(env.stats().stopped).toBe(1);
    expect(env.appliedTrack.at(-1)).toEqual({ noiseSuppression: true, voiceIsolation: false });
  });

  test("a mic switch replaces the restarted processor instead of enabling its unready node", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const env = fakeAudioEnv();
      expect(await syncRoomNoiseCancellation(env.room, true)).toBe(true);
      await env.restartMic();
      expect(isKrispActiveOnRoom(env.room)).toBe(false);

      expect(await syncRoomNoiseCancellation(env.room, true)).toBe(true);
      expect(isKrispActiveOnRoom(env.room)).toBe(true);
      expect(env.stats()).toMatchObject({ createdProcessors: 2, stopped: 1, enabled: true });
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a server error inside Krisp's unawaited onPublish enable settles instead of rejecting", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const env = fakeAudioEnv({ throwOnEnable: true });
      expect(await syncRoomNoiseCancellation(env.room, true)).toBe(false);
      expect(env.appliedTrack.at(-1)).toEqual({ noiseSuppression: true, voiceIsolation: false });
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("falls back to browser noiseSuppression when a non-Cloud server refuses Krisp", async () => {
    const env = fakeAudioEnv({ enableResult: false });
    expect(await syncRoomNoiseCancellation(env.room, true)).toBe(false);
    expect(isKrispActiveOnRoom(env.room)).toBe(false);
    expect(env.stats().stopped).toBe(1);
    expect(env.appliedTrack.at(-1)).toEqual({ noiseSuppression: true, voiceIsolation: false });
  });

  // The package's own answer to a filter that falls behind is to switch it off
  // and on for 20, 40, then 80 seconds with the microphone left raw in between
  // (krispFilter.ts has the reading). What a listener should hear instead: one
  // busy moment costs nothing lasting, and a machine that cannot keep up gets
  // one change to the browser's suppression, held for the call.
  test("a filter that falls behind once is rebuilt on the spot and carries on", async () => {
    const env = fakeAudioEnv();
    expect(await syncRoomNoiseCancellation(env.room, true)).toBe(true);
    // Short of a stumble in conversation, not the package's quarter second.
    expect(env.filterOptions()?.bufferOverflowMs).toBe(120);

    env.fallBehind();
    expect(isKrispActiveOnRoom(env.room)).toBe(false);
    // The rebuild is queued behind anything already reconciling the track.
    expect(await syncRoomNoiseCancellation(env.room, true)).toBe(true);
    expect(isKrispActiveOnRoom(env.room)).toBe(true);
    expect(noiseFilterStalls(env.room)).toBe(1);
    expect(noiseFilterFellBehind(env.room)).toBe(false);
    expect(env.stats()).toMatchObject({ createdProcessors: 2, stopped: 1, enabled: true });
    expect(env.appliedRaw.at(-1)).toEqual({ noiseSuppression: false, voiceIsolation: false });
  });

  // On the busy machine this is for, the package reports one stall several
  // times before its switch-off lands, and once more from the filter that was
  // just replaced. Counted as two, the first busy moment of a call would skip
  // the rebuild and lose the filter for good.
  test("one stall reported twice, and again by the replaced filter, is still one stall", async () => {
    const env = fakeAudioEnv();
    await syncRoomNoiseCancellation(env.room, true);
    const first = env.filterOptions();

    env.fallBehind();
    env.fallBehind();
    expect(await syncRoomNoiseCancellation(env.room, true)).toBe(true);
    expect(noiseFilterStalls(env.room)).toBe(1);
    expect(env.stats()).toMatchObject({ createdProcessors: 2, enabled: true });

    // A report the old filter had queued arrives after its replacement is up.
    first?.onBufferDrop?.();
    expect(await syncRoomNoiseCancellation(env.room, true)).toBe(true);
    expect(noiseFilterStalls(env.room)).toBe(1);
    expect(noiseFilterFellBehind(env.room)).toBe(false);
    expect(isKrispActiveOnRoom(env.room)).toBe(true);
    expect(env.stats().createdProcessors).toBe(2);
  });

  test("a second time it is taken off, and the browser's suppression holds for the rest of the call", async () => {
    const env = fakeAudioEnv();
    await syncRoomNoiseCancellation(env.room, true);
    env.fallBehind();
    await syncRoomNoiseCancellation(env.room, true);

    env.fallBehind();
    expect(await syncRoomNoiseCancellation(env.room, true)).toBe(false);
    expect(noiseFilterFellBehind(env.room)).toBe(true);
    expect(isKrispActiveOnRoom(env.room)).toBe(false);
    expect(env.appliedTrack.at(-1)).toEqual({ noiseSuppression: true, voiceIsolation: false });

    // An unmute and a mic switch reconcile again, and neither puts it back.
    expect(await syncRoomNoiseCancellation(env.room, true)).toBe(false);
    expect(env.stats().createdProcessors).toBe(2);
  });

  test("a stall that lands just after the person turned the filter off does not turn it back on", async () => {
    const env = fakeAudioEnv();
    await syncRoomNoiseCancellation(env.room, true);
    const turnedOff = syncRoomNoiseCancellation(env.room, false);
    env.fallBehind();
    expect(await turnedOff).toBe(false);
    expect(await syncRoomNoiseCancellation(env.room, false)).toBe(false);
    expect(isKrispActiveOnRoom(env.room)).toBe(false);
    expect(env.stats().createdProcessors).toBe(1);
  });

  // ct-114721: livekit's stop stops the filter's output before the steps that
  // can throw, and hands the raw capture back only after them. A throw there
  // left the sender on a stopped track: unmuted, the capture live, nothing
  // sent, until the person rejoined.
  test("a filter that will not come off cleanly still leaves the voice on the sender", async () => {
    const env = fakeAudioEnv({ stopThrows: true });
    await syncRoomNoiseCancellation(env.room, true);
    env.fallBehind();
    await syncRoomNoiseCancellation(env.room, true);
    expect(env.sender.track.readyState).toBe("live");
    env.fallBehind();
    expect(await syncRoomNoiseCancellation(env.room, true)).toBe(false);
    expect(env.sender.track).toBe(env.rawTrack);
    expect(micSenderState(env.room)).toBe("live");
    expect(isKrispActiveOnRoom(env.room)).toBe(false);
  });

  test("turning the filter off when livekit's stop throws still sends the raw voice", async () => {
    const env = fakeAudioEnv({ stopThrows: true });
    await syncRoomNoiseCancellation(env.room, true);
    expect(env.sender.track.label).toBe("krisp");
    await syncRoomNoiseCancellation(env.room, false);
    expect(env.sender.track).toBe(env.rawTrack);
  });

  test("a sender left on a stopped filter is repaired, and the filter stays off for the call", async () => {
    const env = fakeAudioEnv();
    await syncRoomNoiseCancellation(env.room, true);
    // How the watch finds it: the filter's output ended under the sender.
    env.sender.track.readyState = "ended";
    expect(micSenderState(env.room)).toBe("ended");
    await repairMicSender(env.room);
    expect(env.sender.track).toBe(env.rawTrack);
    expect(micSenderState(env.room)).toBe("live");
    expect(noiseFilterFellBehind(env.room)).toBe(true);
    expect(await syncRoomNoiseCancellation(env.room, true)).toBe(false);
  });

  test("the next call starts with the filter and a clean count", async () => {
    const first = fakeAudioEnv();
    await syncRoomNoiseCancellation(first.room, true);
    first.fallBehind();
    await syncRoomNoiseCancellation(first.room, true);
    first.fallBehind();
    await syncRoomNoiseCancellation(first.room, true);

    const next = fakeAudioEnv();
    expect(noiseFilterStalls(next.room)).toBe(0);
    expect(await syncRoomNoiseCancellation(next.room, true)).toBe(true);
    expect(isKrispActiveOnRoom(next.room)).toBe(true);
  });
});

describe("bluetooth HFP quality conflict detector", () => {
  const dev = (deviceId: string, label: string) => ({ deviceId, label });

  test("flags when default or chosen mic and speaker both point to Bluetooth headphones while a built-in mic exists", () => {
    const mics = [
      dev("default", "Default - AirPods Pro (Bluetooth)"),
      dev("bt-mic", "AirPods Pro (Bluetooth)"),
      dev("vh-1", "BlackHole 2ch (Virtual)"),
      dev("mac-mic", "MacBook Pro Microphone (Built-in)"),
    ];
    const speakers = [
      dev("default", "Default - AirPods Pro (Bluetooth)"),
      dev("bt-out", "AirPods Pro (Bluetooth)"),
      dev("mac-out", "MacBook Pro Speakers (Built-in)"),
    ];
    const conflict = bluetoothHfpConflict(mics, speakers);
    expect(conflict).toEqual({
      headsetName: "AirPods Pro",
      altMic: dev("mac-mic", "MacBook Pro Microphone (Built-in)"),
      altMicName: "MacBook Pro Microphone",
    });
  });

  test("stays silent once the user picks the built-in or USB mic while keeping AirPods as speaker", () => {
    const mics = [
      dev("bt-mic", "AirPods Pro (Bluetooth)"),
      dev("studio-mic", "Studio Display Microphone (Apple)"),
    ];
    const speakers = [dev("bt-out", "AirPods Pro (Bluetooth)")];
    expect(bluetoothHfpConflict(mics, speakers, "studio-mic", "bt-out")).toBeNull();
  });
});

// The same trap, answered without asking (joinPrefs): because nobody is
// asked, only a microphone known to be a good one may stand in.
describe("the microphone a call opens in place of a headset's own", () => {
  const dev = (deviceId: string, label: string) => ({ deviceId, label });
  const AIRPODS_OUT = [dev("default", "Default - AirPods Pro (Bluetooth)"), dev("bt-out", "AirPods Pro (Bluetooth)")];
  const AIRPODS_IN = [dev("default", "Default - AirPods Pro (Bluetooth)"), dev("bt-mic", "AirPods Pro (Bluetooth)")];

  test("the built-in microphone, while the system's pick is the headset that is also the speaker", () => {
    const mics = [...AIRPODS_IN, dev("loom", "LoomAudioDevice (Virtual)"), dev("mac-mic", "MacBook Pro Microphone (Built-in)")];
    expect(clearMicInstead(mics, AIRPODS_OUT, "default", "default")).toEqual(dev("mac-mic", "MacBook Pro Microphone (Built-in)"));
  });

  test("nothing when the only other microphones are a webcam's, a phone's or a virtual one", () => {
    const mics = [
      ...AIRPODS_IN,
      dev("cam", "Logitech BRIO (046d:085e)"),
      dev("phone", "Sam’s iPhone Microphone"),
      dev("loom", "LoomAudioDevice (Virtual)"),
    ];
    expect(clearMicInstead(mics, AIRPODS_OUT, "default", "default")).toBeNull();
    // The hint a person can press still offers the webcam, and never the phone.
    expect(bluetoothHfpConflict(mics, AIRPODS_OUT, "default", "default")?.altMic.deviceId).toBe("cam");
  });

  test("nothing for a speakerphone, whose own microphone is the right one", () => {
    for (const name of ["Jabra Speak 750 (Bluetooth)", "Beats Pill (Bluetooth)", "Anker PowerConf (Bluetooth)", "Kitchen (Bluetooth)"]) {
      const mics = [dev("default", `Default - ${name}`), dev("bt-mic", name), dev("mac-mic", "MacBook Pro Microphone (Built-in)")];
      const speakers = [dev("default", `Default - ${name}`), dev("bt-out", name)];
      expect(clearMicInstead(mics, speakers, "default", "default")).toBeNull();
      // The hint still offers the laptop's microphone to whoever wants it.
      expect(bluetoothHfpConflict(mics, speakers, "default", "default")?.altMic.deviceId).toBe("mac-mic");
      // And System default keeps meaning "follow the OS" for it.
      expect(headsetBehindDefault(mics[0]!, mics)).toBe(mics[0]!);
    }
  });

  test("headphones are known by what they are called, with or without the transport", () => {
    for (const name of ["Sam’s AirPods Max", "WH-1000XM5 (Bluetooth)", "Bose QuietComfort Ultra Headphones", "Jabra Evolve2 65 (Bluetooth)"]) {
      const mics = [dev("default", `Default - ${name}`), dev("bt-mic", name), dev("mac-mic", "MacBook Pro Microphone (Built-in)")];
      const speakers = [dev("default", `Default - ${name}`), dev("bt-out", name)];
      expect(clearMicInstead(mics, speakers, "default", "default")?.deviceId).toBe("mac-mic");
    }
  });

  test("nothing while the sound plays somewhere other than the headset", () => {
    const mics = [...AIRPODS_IN, dev("mac-mic", "MacBook Pro Microphone (Built-in)")];
    const speakers = [dev("default", "Default - MacBook Pro Speakers (Built-in)"), dev("mac-out", "MacBook Pro Speakers (Built-in)")];
    expect(clearMicInstead(mics, speakers, "default", "default")).toBeNull();
  });

  test("a pick of System default, while that is a headset, names the headset", () => {
    const mics = [...AIRPODS_IN, dev("mac-mic", "MacBook Pro Microphone (Built-in)")];
    expect(headsetBehindDefault(mics[0]!, mics)).toEqual(dev("bt-mic", "AirPods Pro (Bluetooth)"));
    // Any other default keeps meaning "follow the OS".
    const wired = [dev("default", "Default - MacBook Pro Microphone (Built-in)"), dev("mac-mic", "MacBook Pro Microphone (Built-in)")];
    expect(headsetBehindDefault(wired[0]!, wired)).toBe(wired[0]!);
    expect(headsetBehindDefault(mics[2]!, mics)).toBe(mics[2]!);
  });
});

describe("audio diagnostics", () => {
  test("reports local capture settings, Krisp state, sender stats and remote NetEQ concealment", async () => {
    const env = fakeAudioEnv();
    await syncRoomNoiseCancellation(env.room, true);
    const diag = await getRoomAudioStats(env.room);
    expect(diag).toMatchObject({
      roomState: ConnectionState.Connected,
      serverUrl: "wss://proj.livekit.cloud",
      local: {
        published: true,
        muted: false,
        krispEnabled: true,
        bitrateBps: 72_000,
        settings: {
          deviceId: "builtin-mic",
          sampleRate: 48_000,
          echoCancellation: true,
          noiseSuppression: false,
          voiceIsolation: false,
        },
        sender: { packetsSent: 500, packetsLost: 2 },
      },
      remotes: [
        {
          identity: "u2",
          name: "Tushar",
          bitrateBps: 68_000,
          concealedSamples: 480,
          // 480 concealed out of 10s * 48,000 = 480,000 total samples -> 0.001
          concealedRatio: 0.001,
        },
      ],
    });
  });
});
