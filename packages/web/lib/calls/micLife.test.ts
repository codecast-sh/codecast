// Listening to a microphone before a call is allowed to prefer it.
//
// The preference this guards (joinPrefs: the built-in microphone over a
// headset's own) is only safe while a dead microphone can never win it: a
// closed laptop lists a built-in microphone that hears nothing. So the verdict
// has to err one way. Exact silence, a device that hands over nothing, and a
// device that will not open are all "silent"; only sound is "live".
import { afterEach, describe, expect, test } from "bun:test";
import { __setMicListenForTest, lifeOfPeak, listenToMic, micLife, peakOf } from "./micLife";

const MIC = { deviceId: "mbp", label: "MacBook Pro Microphone (Built-in)" };

/** A capture as the browser hands it over: frames of one value each. */
function capture(values: number[], opts: { frames?: number; rate?: number; stall?: boolean } = {}) {
  const frames = opts.frames ?? 480;
  const rate = opts.rate ?? 48_000;
  let i = 0;
  let cancelled = false;
  const reader = {
    read: () => {
      if (i >= values.length) {
        return opts.stall ? new Promise<never>(() => {}) : Promise.resolve({ value: undefined, done: true });
      }
      const v = values[i++]!;
      return Promise.resolve({
        done: false,
        value: {
          numberOfFrames: frames,
          sampleRate: rate,
          copyTo: (into: Float32Array) => into.fill(v),
          close: () => {},
        },
      });
    },
    cancel: async () => {
      cancelled = true;
    },
  };
  return { reader, read: () => i, cancelled: () => cancelled };
}

describe("what a capture's peak means", () => {
  test("exact silence, and a floor too low to be a room, are a dead microphone", () => {
    expect(lifeOfPeak(0)).toBe("silent");
    expect(lifeOfPeak(0.00005)).toBe("silent");
  });

  test("a quiet room's noise floor is a live one", () => {
    expect(lifeOfPeak(0.0006)).toBe("live");
  });
});

describe("listening to a capture", () => {
  test("a live microphone is known on its first frame and the listen ends there", async () => {
    const c = capture([0.002, 0.002, 0.002, 0.002]);
    expect(await peakOf(c.reader)).toBeCloseTo(0.002, 6);
    expect(c.read()).toBe(1);
    expect(c.cancelled()).toBe(true);
  });

  test("silence is heard for the whole stretch before it is called silence", async () => {
    // 10 ms frames: 800 ms of listening is eighty of them.
    const c = capture(Array(120).fill(0));
    expect(await peakOf(c.reader)).toBe(0);
    expect(c.read()).toBe(80);
  });

  test("a start-up of zeros does not hide the sound that follows", async () => {
    const c = capture([0, 0, 0, -0.01, 0]);
    expect(await peakOf(c.reader)).toBeCloseTo(0.01, 6);
  });

  test("a device that opens and hands over nothing is given up on, as silence", async () => {
    const c = capture([], { stall: true });
    expect(await peakOf(c.reader, 400, 30)).toBe(0);
    expect(c.cancelled()).toBe(true);
  });
});

describe("the verdict", () => {
  afterEach(() => __setMicListenForTest(null));

  test("nothing is known about a microphone nobody listened to", () => {
    __setMicListenForTest(async () => "live");
    expect(micLife(MIC.label)).toBeUndefined();
  });

  test("a listen keeps its verdict and tells the caller it is new", async () => {
    __setMicListenForTest(async () => "live");
    let changed = 0;
    expect(await listenToMic(MIC, () => changed++)).toBe("live");
    expect(micLife(MIC.label)).toBe("live");
    expect(changed).toBe(1);
  });

  test("opens that land together share one listen", async () => {
    let listens = 0;
    __setMicListenForTest(async () => {
      listens++;
      return "live";
    });
    await Promise.all([listenToMic(MIC), listenToMic(MIC)]);
    // And the watch asking again a moment after the join.
    await listenToMic(MIC);
    expect(listens).toBe(1);
  });

  test("where the browser cannot listen, the verdict held before stands", async () => {
    __setMicListenForTest(async () => undefined);
    let changed = 0;
    expect(await listenToMic(MIC, () => changed++)).toBeUndefined();
    expect(micLife(MIC.label)).toBeUndefined();
    expect(changed).toBe(0);
  });

  test("a microphone without a name or an id is never opened", async () => {
    let listens = 0;
    __setMicListenForTest(async () => {
      listens++;
      return "live";
    });
    await listenToMic({ deviceId: "", label: "X" });
    await listenToMic({ deviceId: "x", label: "" });
    expect(listens).toBe(0);
  });
});
