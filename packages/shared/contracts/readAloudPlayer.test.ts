import { describe, expect, test } from "bun:test";
import type { SpeakChunkResult } from "./readAloud";
import { createReadAloud, READ_ALOUD_NO_VOICE, type ReadAloudHost, type ReadAloudPlayback, type ReadAloudState } from "./readAloudPlayer";

/** A clip the test ends by hand. */
function clip(log: string[], name: string) {
  let end!: () => void;
  let fail!: (e: Error) => void;
  const done = new Promise<void>((res, rej) => ((end = res), (fail = rej)));
  const playback: ReadAloudPlayback = {
    done,
    stop: () => {
      log.push(`stop ${name}`);
      end();
    },
  };
  return { playback, end, fail };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const audio = (chunk: number, chunks: number): SpeakChunkResult => ({
  ok: true,
  chunk,
  chunks,
  truncated: false,
  mime: "audio/mpeg",
  audio: new Uint8Array([chunk]).buffer,
});
const refused = (reason: "unconfigured" | "refused" | "off" | "failed" | "encrypted" | "denied" | "empty" | "limited", error = "x"): SpeakChunkResult => ({ ok: false, reason, error });

function rig(opts: { chunks?: number; vendor?: (m: string, n: number) => Promise<SpeakChunkResult>; system?: boolean; vendorAudio?: boolean } = {}) {
  const log: string[] = [];
  const clips: ReturnType<typeof clip>[] = [];
  let t = 0;
  const host: ReadAloudHost = {
    fetchChunk: opts.vendor
      ? (m, n) => {
          log.push(`fetch ${m}#${n}`);
          return opts.vendor!(m, n);
        }
      : (m, n) => {
          log.push(`fetch ${m}#${n}`);
          return Promise.resolve(audio(n, opts.chunks ?? 1));
        },
    playAudio:
      opts.vendorAudio === false
        ? undefined
        : (a) => {
            const c = clip(log, `audio${new Uint8Array(a)[0]}`);
            log.push(`play audio${new Uint8Array(a)[0]}`);
            clips.push(c);
            return c.playback;
          },
    speakSystem:
      opts.system === false
        ? undefined
        : (text) => {
            const c = clip(log, `system:${text}`);
            log.push(`say ${text}`);
            clips.push(c);
            return c.playback;
          },
    now: () => t,
  };
  const player = createReadAloud(host);
  const states: ReadAloudState[] = [];
  player.subscribe((s) => states.push(s));
  return { player, log, clips, states, advance: (ms: number) => (t += ms) };
}

describe("createReadAloud: the vendor voice", () => {
  test("loads, plays, and goes idle when the clip ends", async () => {
    const r = rig();
    r.player.start({ messageId: "m1", text: "Hello." });
    expect(r.player.state).toMatchObject({ messageId: "m1", phase: "loading" });
    await flush();
    expect(r.player.state).toMatchObject({ phase: "playing", voice: "vendor" });
    r.clips[0]!.end();
    await flush();
    expect(r.player.state).toMatchObject({ messageId: null, phase: "idle", error: null });
    expect(r.log).toEqual(["fetch m1#0", "play audio0"]);
  });

  test("the next chunk is fetched while the first plays, and plays after it", async () => {
    const r = rig({ chunks: 3 });
    r.player.start({ messageId: "m1", text: "x" });
    await flush();
    expect(r.log).toEqual(["fetch m1#0", "fetch m1#1", "play audio0"]);
    r.clips[0]!.end();
    await flush();
    expect(r.log).toContain("fetch m1#2");
    r.clips[1]!.end();
    await flush();
    r.clips[2]!.end();
    await flush();
    expect(r.log.filter((l) => l.startsWith("play"))).toEqual(["play audio0", "play audio1", "play audio2"]);
    expect(r.player.state.phase).toBe("idle");
  });

  test("stop ends the clip at once and nothing fetched late plays", async () => {
    let release!: (r: SpeakChunkResult) => void;
    const r = rig({ vendor: () => new Promise((res) => (release = res)) });
    r.player.start({ messageId: "m1", text: "x" });
    await flush();
    r.player.stop();
    release(audio(0, 1));
    await flush();
    expect(r.log).toEqual(["fetch m1#0"]);
    expect(r.player.state.phase).toBe("idle");
  });

  test("stop during playback stops the clip and drops the rest", async () => {
    const r = rig({ chunks: 2 });
    r.player.start({ messageId: "m1", text: "x" });
    await flush();
    r.player.stop();
    await flush();
    expect(r.log).toContain("stop audio0");
    expect(r.log.filter((l) => l.startsWith("play"))).toEqual(["play audio0"]);
    expect(r.player.state).toMatchObject({ phase: "idle", messageId: null });
  });

  test("starting another message stops the first and plays only the second", async () => {
    const r = rig();
    r.player.start({ messageId: "m1", text: "x" });
    await flush();
    r.player.start({ messageId: "m2", text: "y" });
    await flush();
    expect(r.log).toContain("stop audio0");
    expect(r.player.state).toMatchObject({ messageId: "m2", phase: "playing" });
    expect(r.log.filter((l) => l.startsWith("fetch"))).toEqual(["fetch m1#0", "fetch m2#0"]);
  });

  test("a clip that fails mid-way says so and does not fall back to another voice", async () => {
    const r = rig({ chunks: 2 });
    r.player.start({ messageId: "m1", text: "x" });
    await flush();
    r.clips[0]!.fail(new Error("decode"));
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: "Read aloud stopped" });
    expect(r.log.some((l) => l.startsWith("say"))).toBe(false);
  });
});

describe("createReadAloud: the device voice", () => {
  test("no key: the device voice reads the text", async () => {
    const r = rig({ vendor: async () => refused("unconfigured") });
    r.player.start({ messageId: "m1", text: "Hello there." });
    await flush();
    expect(r.log).toEqual(["fetch m1#0", "say Hello there."]);
    expect(r.player.state).toMatchObject({ phase: "playing", voice: "system", error: null });
    r.clips[0]!.end();
    await flush();
    expect(r.player.state.phase).toBe("idle");
  });

  test("a team with no BAA: its messages go to the device voice and no more is sent to the vendor for that team", async () => {
    const r = rig({ vendor: async () => refused("refused") });
    r.player.start({ messageId: "m1", text: "One.", scope: "teamA" });
    await flush();
    r.clips[0]!.end();
    await flush();
    r.player.start({ messageId: "m2", text: "Two.", scope: "teamA" });
    await flush();
    expect(r.log.filter((l) => l.startsWith("fetch"))).toEqual(["fetch m1#0"]);
    expect(r.log).toContain("say Two.");
  });

  test("a refused team does not stop the vendor voice for another conversation", async () => {
    const r = rig({ vendor: async (m) => (m === "m1" ? refused("refused") : audio(0, 1)) });
    r.player.start({ messageId: "m1", text: "One.", scope: "teamA" });
    await flush();
    r.clips[0]!.end();
    await flush();
    r.player.start({ messageId: "m2", text: "Two.", scope: "personal" });
    await flush();
    expect(r.log.filter((l) => l.startsWith("fetch"))).toEqual(["fetch m1#0", "fetch m2#0"]);
    expect(r.log).toContain("play audio0");
  });

  test("a network error, an encrypted message or a limit is not remembered: the next message tries the vendor", async () => {
    for (const bad of [() => Promise.reject(new Error("net")), async () => refused("encrypted"), async () => refused("limited"), async () => refused("failed")]) {
      let first = true;
      const r = rig({ vendor: async () => (first ? ((first = false), bad()) : audio(0, 1)) });
      r.player.start({ messageId: "m1", text: "One.", scope: "c" });
      await flush();
      r.clips[0]!.end();
      await flush();
      r.player.start({ messageId: "m2", text: "Two.", scope: "c" });
      await flush();
      expect(r.log.filter((l) => l.startsWith("fetch"))).toEqual(["fetch m1#0", "fetch m2#0"]);
      expect(r.log).toContain("play audio0");
    }
  });

  test("a missing key is remembered for every conversation", async () => {
    const r = rig({ vendor: async () => refused("unconfigured") });
    r.player.start({ messageId: "m1", text: "One.", scope: "a" });
    await flush();
    r.clips[0]!.end();
    await flush();
    r.player.start({ messageId: "m2", text: "Two.", scope: "b" });
    await flush();
    expect(r.log.filter((l) => l.startsWith("fetch"))).toEqual(["fetch m1#0"]);
  });

  test("the phone's failure lines say what happened, not that there is no voice", async () => {
    const r = rig({ system: false, vendor: async () => refused("failed", "Read aloud failed") });
    r.player.start({ messageId: "m1", text: "One." });
    await flush();
    expect(r.player.state.error).toBe("Read aloud failed");
    const limited = rig({ system: false, vendor: async () => refused("limited") });
    limited.player.start({ messageId: "m1", text: "One." });
    await flush();
    expect(limited.player.state.error).toBe("Read aloud limit reached for today");
  });

  test("the vendor is tried again after the memory runs out", async () => {
    const r = rig({ vendor: async () => refused("unconfigured") });
    r.player.start({ messageId: "m1", text: "One." });
    await flush();
    r.clips[0]!.end();
    await flush();
    r.advance(6 * 60_000);
    r.player.start({ messageId: "m2", text: "Two." });
    await flush();
    expect(r.log.filter((l) => l.startsWith("fetch"))).toEqual(["fetch m1#0", "fetch m2#0"]);
  });

  test("a message only the device can read (encrypted) goes to the device voice", async () => {
    const r = rig({ vendor: async () => refused("encrypted") });
    r.player.start({ messageId: "m1", text: "Secret." });
    await flush();
    expect(r.log).toContain("say Secret.");
  });

  test("a long text is said chunk by chunk", async () => {
    const r = rig({ vendor: async () => refused("unconfigured") });
    const text = Array.from({ length: 4 }, (_, i) => `${"word ".repeat(120).trim()} end${i}.`).join(" ");
    r.player.start({ messageId: "m1", text });
    await flush();
    const said = () => r.log.filter((l) => l.startsWith("say")).length;
    expect(said()).toBe(1);
    r.clips[0]!.end();
    await flush();
    expect(said()).toBe(2);
  });

  test("off and denied are final: no other voice speaks them", async () => {
    for (const reason of ["off", "denied", "empty"] as const) {
      const r = rig({ vendor: async () => refused(reason) });
      r.player.start({ messageId: "m1", text: "Hello." });
      await flush();
      expect(r.log.some((l) => l.startsWith("say"))).toBe(false);
      expect(r.player.state.phase).toBe("idle");
      expect(r.player.state.error).toBeTruthy();
    }
  });

  test("neither voice: one plain line", async () => {
    const r = rig({ vendor: async () => refused("unconfigured"), system: false });
    r.player.start({ messageId: "m1", text: "Hello." });
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: "No voice available here" });
  });

  test("a throwing fetch falls back too", async () => {
    const r = rig({
      vendor: async () => {
        throw new Error("network");
      },
    });
    r.player.start({ messageId: "m1", text: "Hello." });
    await flush();
    expect(r.log).toContain("say Hello.");
  });

  test("a device without audio output uses its own voice", async () => {
    const r = rig({ vendorAudio: false });
    r.player.start({ messageId: "m1", text: "Hello." });
    await flush();
    expect(r.log).toContain("say Hello.");
  });
});

describe("createReadAloud: a device with no voice it may use", () => {
  test("the person is told why nothing was read: no voice, a failure worth another try, or the day's limit", async () => {
    for (const [answer, line] of [
      [refused("unconfigured"), "No voice available here"],
      [refused("refused"), "No voice available here"],
      [refused("failed", "raw vendor words"), "Read aloud failed"],
      [refused("limited"), "Read aloud limit reached for today"],
    ] as const) {
      let said = 0;
      const player = createReadAloud({
        fetchChunk: async () => answer,
        playAudio: () => ({ done: Promise.resolve(), stop() {} }),
        speakSystem: () => {
          said++;
          return { done: Promise.reject(new Error(READ_ALOUD_NO_VOICE)), stop() {} };
        },
      });
      player.start({ messageId: "m1", text: "Hello.", scope: "c1" });
      await flush();
      expect(said).toBe(1);
      expect(player.state).toMatchObject({ phase: "idle", error: line });
    }
  });

  test("a platform's own words still never reach the person", async () => {
    const player = createReadAloud({
      fetchChunk: async () => refused("unconfigured"),
      playAudio: () => ({ done: Promise.resolve(), stop() {} }),
      speakSystem: () => ({ done: Promise.reject(new Error("NotAllowedError: raw words")), stop() {} }),
    });
    player.start({ messageId: "m1", text: "Hello." });
    await flush();
    expect(player.state).toMatchObject({ phase: "idle", error: "Read aloud stopped" });
  });
});

describe("createReadAloud: the day's limit", () => {
  test("a press at the limit is read by the device voice and says the limit", async () => {
    const r = rig({ vendor: async () => refused("limited") });
    r.player.start({ messageId: "m1", text: "One." });
    await flush();
    expect(r.log).toContain("say One.");
    expect(r.player.state.error).toBe("Read aloud limit reached for today");
  });
});

describe("createReadAloud: a microphone that is open", () => {
  function rigWithBusy(opts: { chunks?: number; vendor?: boolean } = {}) {
    const log: string[] = [];
    const clips: ReturnType<typeof clip>[] = [];
    const mic = { why: null as string | null, firsts: [] as boolean[] };
    const host: ReadAloudHost = {
      fetchChunk: opts.vendor === false ? undefined : (m, n) => (log.push(`fetch ${m}#${n}`), Promise.resolve(audio(n, opts.chunks ?? 1))),
      playAudio: opts.vendor === false ? undefined : (a) => {
        const c = clip(log, `audio${new Uint8Array(a)[0]}`);
        log.push(`play audio${new Uint8Array(a)[0]}`);
        clips.push(c);
        return c.playback;
      },
      speakSystem: (text) => {
        const c = clip(log, `system:${text}`);
        log.push(`say ${text}`);
        clips.push(c);
        return c.playback;
      },
      busy: (first) => (mic.firsts.push(first), mic.why),
    };
    return { player: createReadAloud(host), log, clips, mic };
  }

  test("nothing is fetched or said when the microphone is open at the start, and a press is told why", async () => {
    const r = rigWithBusy();
    r.mic.why = "Not while the microphone is in use";
    r.player.start({ messageId: "m1", text: "One." });
    await flush();
    expect(r.log).toEqual([]);
    expect(r.player.state).toMatchObject({ phase: "idle", error: "Not while the microphone is in use" });
  });

  test("Stop pressed while the question about the microphone is still out requests no chunk", async () => {
    // The other windows take a moment to answer; a press of Stop inside it must not be followed by a fetch.
    const log: string[] = [];
    let answer!: (why: string | null) => void;
    const player = createReadAloud({
      fetchChunk: (m, n) => (log.push(`fetch ${m}#${n}`), Promise.resolve(audio(n, 1))),
      playAudio: (a) => {
        const c = clip(log, `audio${new Uint8Array(a)[0]}`);
        log.push(`play audio${new Uint8Array(a)[0]}`);
        return c.playback;
      },
      speakSystem: (text) => (log.push(`say ${text}`), clip(log, "system").playback),
      busy: (first) => (first ? new Promise<string | null>((res) => (answer = res)) : null),
    });
    player.start({ messageId: "m1", text: "One." });
    await flush();
    expect(player.state.phase).toBe("loading");
    player.stop();
    answer(null);
    await flush();
    expect(log).toEqual([]);
    expect(player.state).toMatchObject({ phase: "idle", error: null });
  });

  for (const reply of [null, "Not while the microphone is in use"]) {
    test(`Stop pressed during the device voice's microphone question is not followed by speech or a line (answer: ${reply ?? "free"})`, async () => {
      // No vendor voice: the device reads it, and asks the other windows before the first chunk.
      const log: string[] = [];
      let answer!: (why: string | null) => void;
      const player = createReadAloud({
        speakSystem: (text) => (log.push(`say ${text}`), clip(log, "system").playback),
        busy: (first) => (first ? new Promise<string | null>((res) => (answer = res)) : null),
      });
      player.start({ messageId: "m1", text: "One." });
      await flush();
      expect(player.state).toMatchObject({ phase: "playing", voice: "system" });
      player.stop();
      answer(reply);
      await flush();
      expect(log).toEqual([]);
      expect(player.state).toMatchObject({ phase: "idle", error: null });
    });
  }

  test("the microphone opening between chunks ends the read before the next chunk plays", async () => {
    const r = rigWithBusy({ chunks: 3 });
    r.player.start({ messageId: "m1", text: "One." });
    await flush();
    expect(r.log).toContain("play audio0");
    r.mic.why = "Not while the microphone is in use";
    r.clips[0]!.end();
    await flush();
    expect(r.log.filter((l) => l.startsWith("play"))).toEqual(["play audio0"]);
    expect(r.player.state.phase).toBe("idle");
  });

  test("the first chunk asks with first=true and later ones with false", async () => {
    const r = rigWithBusy({ chunks: 2 });
    r.player.start({ messageId: "m1", text: "One." });
    await flush();
    r.clips[0]!.end();
    await flush();
    expect(r.mic.firsts[0]).toBe(true);
    expect(r.mic.firsts.slice(1).every((f) => f === false)).toBe(true);
    expect(r.mic.firsts.length).toBeGreaterThan(2);
  });

  test("the device voice is asked before each chunk too", async () => {
    const r = rigWithBusy({ vendor: false });
    const long = `${"A sentence that goes on. ".repeat(60)}`;
    r.player.start({ messageId: "m1", text: long });
    await flush();
    expect(r.clips.length).toBe(1);
    r.mic.why = "Not while the microphone is in use";
    r.clips[0]!.end();
    await flush();
    expect(r.clips.length).toBe(1);
    expect(r.player.state.phase).toBe("idle");
  });
});
