import { describe, expect, test } from "bun:test";
import { speakableText, type SpeakChunkResult } from "./readAloud";
import { createReadAloud, createReplyWatcher, type ReadAloudHost, type ReadAloudPlayback, type ReadAloudState } from "./readAloudPlayer";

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
const refused = (reason: "unconfigured" | "refused" | "off" | "failed" | "encrypted" | "denied" | "empty", error = "x"): SpeakChunkResult => ({ ok: false, reason, error });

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

  test("a team with no BAA: the device voice reads it, and no more is sent to the vendor", async () => {
    const r = rig({ vendor: async () => refused("refused") });
    r.player.start({ messageId: "m1", text: "One." });
    await flush();
    r.clips[0]!.end();
    await flush();
    r.player.start({ messageId: "m2", text: "Two." });
    await flush();
    expect(r.log.filter((l) => l.startsWith("fetch"))).toEqual(["fetch m1#0"]);
    expect(r.log).toContain("say Two.");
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

describe("createReadAloud: the queue", () => {
  test("a queued reply waits for the one playing", async () => {
    const r = rig();
    r.player.enqueue({ messageId: "a", text: "A." });
    await flush();
    r.player.enqueue({ messageId: "b", text: "B." });
    expect(r.player.state.queued).toBe(1);
    expect(r.log.filter((l) => l.startsWith("fetch"))).toEqual(["fetch a#0"]);
    r.clips[0]!.end();
    await flush();
    expect(r.player.state).toMatchObject({ messageId: "b", phase: "playing", queued: 0 });
  });

  test("the same reply is not queued twice", async () => {
    const r = rig();
    r.player.enqueue({ messageId: "a", text: "A." });
    await flush();
    r.player.enqueue({ messageId: "a", text: "A." });
    r.player.enqueue({ messageId: "b", text: "B." });
    r.player.enqueue({ messageId: "b", text: "B." });
    expect(r.player.state.queued).toBe(1);
  });

  test("pressing play on a message replaces the queue", async () => {
    const r = rig();
    r.player.enqueue({ messageId: "a", text: "A." });
    await flush();
    r.player.enqueue({ messageId: "b", text: "B." });
    r.player.start({ messageId: "c", text: "C." });
    await flush();
    expect(r.player.state).toMatchObject({ messageId: "c", queued: 0 });
    r.clips[r.clips.length - 1]!.end();
    await flush();
    expect(r.log.filter((l) => l.startsWith("fetch")).sort()).toEqual(["fetch a#0", "fetch c#0"]);
  });

  test("stop drops the queue", async () => {
    const r = rig();
    r.player.enqueue({ messageId: "a", text: "A." });
    await flush();
    r.player.enqueue({ messageId: "b", text: "B." });
    r.player.stop();
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", queued: 0 });
    expect(r.log.filter((l) => l.startsWith("fetch"))).toEqual(["fetch a#0"]);
  });

  test("the queue holds at most a few replies", async () => {
    const r = rig();
    for (let i = 0; i < 12; i++) r.player.enqueue({ messageId: `m${i}`, text: "x." });
    await flush();
    expect(r.player.state.queued).toBe(5);
  });
});

describe("createReplyWatcher", () => {
  const speakable = (c: string | null | undefined) => speakableText(c).length > 0;
  const msg = (id: string, timestamp: number, content = "A reply.", role = "assistant") => ({ id, role, timestamp, content });

  function watch() {
    let t = 1_000_000;
    const w = createReplyWatcher({ now: () => t, settleMs: 1000, speakable });
    return { w, advance: (ms: number) => (t += ms) };
  }

  test("history is never read when a conversation opens", () => {
    const { w, advance } = watch();
    const history = [msg("a", 1), msg("b", 2)];
    expect(w.observe({ conversationId: "c", ready: true, messages: history })).toEqual({ read: [], recheckIn: null });
    advance(5000);
    expect(w.observe({ conversationId: "c", ready: true, messages: history }).read).toEqual([]);
  });

  test("nothing happens until the messages have loaded", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: false, messages: [] });
    advance(5000);
    w.observe({ conversationId: "c", ready: false, messages: [msg("a", 1)] });
    // The first loaded state is the baseline, whatever it holds.
    expect(w.observe({ conversationId: "c", ready: true, messages: [msg("a", 1)] }).read).toEqual([]);
  });

  test("a new reply is read once it has held still, and only once", () => {
    const { w, advance } = watch();
    const base = [msg("a", 1)];
    w.observe({ conversationId: "c", ready: true, messages: base });
    const withNew = [...base, msg("b", 2, "Done.")];
    expect(w.observe({ conversationId: "c", ready: true, messages: withNew })).toEqual({ read: [], recheckIn: 1000 });
    advance(400);
    expect(w.observe({ conversationId: "c", ready: true, messages: withNew })).toEqual({ read: [], recheckIn: 600 });
    advance(700);
    expect(w.observe({ conversationId: "c", ready: true, messages: withNew }).read).toEqual(["b"]);
    advance(5000);
    expect(w.observe({ conversationId: "c", ready: true, messages: withNew }).read).toEqual([]);
  });

  test("a reply still growing waits for it to stop", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [] });
    w.observe({ conversationId: "c", ready: true, messages: [msg("b", 2, "Part")] });
    advance(900);
    expect(w.observe({ conversationId: "c", ready: true, messages: [msg("b", 2, "Part one and two")] }).read).toEqual([]);
    advance(900);
    expect(w.observe({ conversationId: "c", ready: true, messages: [msg("b", 2, "Part one and two")] }).read).toEqual([]);
    advance(200);
    expect(w.observe({ conversationId: "c", ready: true, messages: [msg("b", 2, "Part one and two")] }).read).toEqual(["b"]);
  });

  test("history that hydrates after the first look is not read when the open time says it is old", () => {
    const { w, advance } = watch();
    // First look: the cache is still empty. The conversation was opened at t=100.
    w.observe({ conversationId: "c", ready: true, messages: [], notBefore: 100 });
    const hydrated = [msg("a", 40), msg("b", 90), msg("c2", 101, "Fresh.")];
    w.observe({ conversationId: "c", ready: true, messages: hydrated, notBefore: 100 });
    advance(2000);
    expect(w.observe({ conversationId: "c", ready: true, messages: hydrated, notBefore: 100 }).read).toEqual(["c2"]);
  });

  test("older messages that load later (scrolling up) are not read", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [msg("z", 100)] });
    const older = [msg("y", 50), msg("z", 100)];
    w.observe({ conversationId: "c", ready: true, messages: older });
    advance(5000);
    expect(w.observe({ conversationId: "c", ready: true, messages: older }).read).toEqual([]);
  });

  test("the person's own messages, tool-only replies and code-only replies are not read", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [] });
    const messages = [msg("u", 2, "Please fix it.", "user"), msg("t", 3, ""), msg("c", 4, "```\ncode\n```"), msg("s", 5, "ok", "system")];
    w.observe({ conversationId: "c", ready: true, messages });
    advance(5000);
    expect(w.observe({ conversationId: "c", ready: true, messages }).read).toEqual([]);
  });

  test("several replies are read in the order they arrived", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [] });
    const messages = [msg("b", 3), msg("a", 2)];
    w.observe({ conversationId: "c", ready: true, messages });
    advance(2000);
    expect(w.observe({ conversationId: "c", ready: true, messages }).read).toEqual(["a", "b"]);
  });

  test("switching conversation starts over and never reads the other's history", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [] });
    w.observe({ conversationId: "d", ready: true, messages: [msg("x", 9)] });
    advance(5000);
    expect(w.observe({ conversationId: "d", ready: true, messages: [msg("x", 9)] }).read).toEqual([]);
    // Going back to the first is a new opening too.
    w.observe({ conversationId: "c", ready: true, messages: [msg("p", 5)] });
    advance(5000);
    expect(w.observe({ conversationId: "c", ready: true, messages: [msg("p", 5)] }).read).toEqual([]);
  });

  test("reset forgets the conversation, so turning the switch on again reads no history", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [] });
    w.reset();
    const now = [msg("a", 1)];
    w.observe({ conversationId: "c", ready: true, messages: now });
    advance(5000);
    expect(w.observe({ conversationId: "c", ready: true, messages: now }).read).toEqual([]);
  });
});
