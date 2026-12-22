import { describe, expect, test } from "bun:test";
import { speakableText, type SpeakChunkResult } from "./readAloud";
import { READ_ALOUD_BLOCKED, REPLY_FRESH_MS, REPLY_QUIET_MS, ReadAloudBlocked, createReadAloud, createReplyWatcher, type ReadAloudHost, type ReadAloudPlayback, type ReadAloudState } from "./readAloudPlayer";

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

  test("history that hydrates after the first look is not read, newest row or not", () => {
    const { w, advance } = watch();
    // First look: the cache is still empty. The conversation was opened at t=100.
    w.observe({ conversationId: "c", ready: true, messages: [], notBefore: 100 });
    const hydrated = [msg("a", 40), msg("b", 90), msg("c2", 101, "The last reply of the day before.")];
    w.observe({ conversationId: "c", ready: true, messages: hydrated, notBefore: 100 });
    advance(2000);
    expect(w.observe({ conversationId: "c", ready: true, messages: hydrated, notBefore: 100 }).read).toEqual([]);
    // What comes after it, alone, is new.
    const next = [...hydrated, msg("d", 200, "Fresh.")];
    w.observe({ conversationId: "c", ready: true, messages: next, notBefore: 100 });
    advance(2000);
    expect(w.observe({ conversationId: "c", ready: true, messages: next, notBefore: 100 }).read).toEqual(["d"]);
  });

  test("a clock ahead of the agent's machine hides nothing: new is judged by what was there, not by the clock", () => {
    const { w, advance } = watch();
    // Opened at t=1000000 on a clock that runs 60 seconds ahead of the machine stamping the messages.
    const opened = 1_000_000;
    w.observe({ conversationId: "c", ready: true, messages: [], notBefore: opened });
    const stamped = [msg("a", opened - 60_000, "Stamped a minute behind.")];
    w.observe({ conversationId: "c", ready: true, messages: stamped, notBefore: opened });
    advance(2000);
    expect(w.observe({ conversationId: "c", ready: true, messages: stamped, notBefore: opened }).read).toEqual(["a"]);
    // The same in a conversation that had a message when it opened: only the newest time there matters.
    const { w: w2, advance: advance2 } = watch();
    const had = [msg("h", opened - 120_000, "Old.")];
    w2.observe({ conversationId: "c", ready: true, messages: had, notBefore: opened });
    const more = [...had, msg("n", opened - 60_000, "New, behind the clock.")];
    w2.observe({ conversationId: "c", ready: true, messages: more, notBefore: opened });
    advance2(2000);
    expect(w2.observe({ conversationId: "c", ready: true, messages: more, notBefore: opened }).read).toEqual(["n"]);
  });

  test("a reply that waited while the window was away is read when it is back, and one that waited too long is not", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [msg("h", 1)] });
    const messages = [msg("h", 1), msg("r", 2, "Done while you were away.")];
    w.observe({ conversationId: "c", ready: true, messages, canRead: false });
    advance(2000);
    // Held still, but the window may not speak: nothing is read and nothing is lost.
    expect(w.observe({ conversationId: "c", ready: true, messages, canRead: false })).toEqual({ read: [], recheckIn: null });
    advance(60_000);
    expect(w.observe({ conversationId: "c", ready: true, messages, canRead: true }).read).toEqual(["r"]);
    // The same, back after more than a few minutes: it is not new any more.
    const late = watch();
    late.w.observe({ conversationId: "c", ready: true, messages: [msg("h", 1)] });
    late.w.observe({ conversationId: "c", ready: true, messages, canRead: false });
    late.advance(2000);
    late.w.observe({ conversationId: "c", ready: true, messages, canRead: false });
    late.advance(REPLY_FRESH_MS + 1000);
    expect(late.w.observe({ conversationId: "c", ready: true, messages, canRead: true }).read).toEqual([]);
    late.advance(5000);
    expect(late.w.observe({ conversationId: "c", ready: true, messages, canRead: true }).read).toEqual([]);
  });

  test("while the agent's status has only just said idle the last reply holds still for longer", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [msg("h", 1)] });
    const narration = [msg("h", 1), msg("n", 2, "Let me check the next file.")];
    expect(w.observe({ conversationId: "c", ready: true, messages: narration, quiet: true }).recheckIn).toBe(REPLY_QUIET_MS);
    advance(2000);
    // The final answer syncs two seconds later: the narration is passed over, and the answer waits its own quiet time.
    const answered = [...narration, msg("f", 3, "All done, the tests pass.")];
    expect(w.observe({ conversationId: "c", ready: true, messages: answered, quiet: true }).read).toEqual([]);
    advance(REPLY_QUIET_MS - 500);
    expect(w.observe({ conversationId: "c", ready: true, messages: answered, quiet: true }).read).toEqual([]);
    advance(600);
    expect(w.observe({ conversationId: "c", ready: true, messages: answered, quiet: true }).read).toEqual(["f"]);
  });

  test("a reply that sat behind a turn that never ended is not read when the turn is finally called over", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [msg("h", 1)] });
    const messages = [msg("h", 1), msg("r", 2, "An old reply.")];
    w.observe({ conversationId: "c", ready: true, messages, working: true });
    advance(60 * 60_000);
    w.observe({ conversationId: "c", ready: true, messages, working: false });
    advance(2000);
    expect(w.observe({ conversationId: "c", ready: true, messages, working: false }).read).toEqual([]);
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

  test("of the replies a turn wrote, only the last is read", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [msg("h", 1)] });
    const messages = [msg("h", 1), msg("b", 3), msg("a", 2)];
    w.observe({ conversationId: "c", ready: true, messages });
    advance(2000);
    expect(w.observe({ conversationId: "c", ready: true, messages }).read).toEqual(["b"]);
    // The earlier reply is passed over for good, however long the watcher looks.
    for (let i = 0; i < 3; i++) {
      advance(5000);
      expect(w.observe({ conversationId: "c", ready: true, messages }).read).toEqual([]);
    }
  });

  test("nothing is read while the turn is working, and the answer after seven progress lines is read", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [] });
    const messages = [];
    for (let i = 1; i <= 7; i++) {
      messages.push(msg(`step${i}`, 1000 + i, "Checking the next file."));
      advance(2000);
      expect(w.observe({ conversationId: "c", ready: true, messages, working: true })).toEqual({ read: [], recheckIn: null });
    }
    messages.push(msg("answer", 2000, "All done, the tests pass."));
    advance(2000);
    expect(w.observe({ conversationId: "c", ready: true, messages, working: true }).read).toEqual([]);
    // The turn ends: the answer settles, then it is read, and the narration never is.
    expect(w.observe({ conversationId: "c", ready: true, messages, working: false }).recheckIn).not.toBeNull();
    advance(1500);
    expect(w.observe({ conversationId: "c", ready: true, messages, working: false }).read).toEqual(["answer"]);
    advance(5000);
    expect(w.observe({ conversationId: "c", ready: true, messages, working: false }).read).toEqual([]);
  });

  test("a reply that pauses and then grows is read whole, once the turn ends", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [] });
    let messages = [msg("m", 2000, "First part.")];
    w.observe({ conversationId: "c", ready: true, messages, working: true });
    advance(4000);
    expect(w.observe({ conversationId: "c", ready: true, messages, working: true }).read).toEqual([]);
    messages = [msg("m", 2000, "First part. And the rest of it.")];
    advance(1000);
    w.observe({ conversationId: "c", ready: true, messages, working: false });
    advance(1500);
    expect(w.observe({ conversationId: "c", ready: true, messages, working: false }).read).toEqual(["m"]);
  });

  test("a turn that starts again drops the reply that was settling", () => {
    const { w, advance } = watch();
    w.observe({ conversationId: "c", ready: true, messages: [] });
    const messages = [msg("m", 2000, "Let me check one more thing.")];
    w.observe({ conversationId: "c", ready: true, messages, working: false });
    advance(500);
    w.observe({ conversationId: "c", ready: true, messages, working: true });
    advance(5000);
    expect(w.observe({ conversationId: "c", ready: true, messages, working: true }).read).toEqual([]);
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

describe("createReadAloud: a new reply fails in silence", () => {
  test("a failed new reply shows no error, a failed press does", async () => {
    const r = rig({ system: false, vendor: async () => refused("failed", "Read aloud failed") });
    r.player.enqueue({ messageId: "m1", text: "One." });
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
    r.player.start({ messageId: "m2", text: "Two." });
    await flush();
    expect(r.player.state.error).toBe("Read aloud failed");
  });

  test("a refused team on a new reply is silent too", async () => {
    const r = rig({ system: false, vendor: async () => refused("refused") });
    r.player.enqueue({ messageId: "m1", text: "One.", scope: "t" });
    await flush();
    expect(r.player.state.error).toBeNull();
  });

  test("sound the browser would not start says so once and pauses new replies until a press", async () => {
    const r = rig();
    let blocked = true;
    const host: ReadAloudHost = {
      fetchChunk: async (m, n) => {
        r.log.push(`fetch ${m}#${n}`);
        return audio(n, 1);
      },
      playAudio: () => {
        if (blocked) throw new ReadAloudBlocked();
        return clip(r.log, "audio").playback;
      },
    };
    const player = createReadAloud(host);
    player.enqueue({ messageId: "m1", text: "One." });
    await flush();
    expect(player.state.error).toBe(READ_ALOUD_BLOCKED);
    player.enqueue({ messageId: "m2", text: "Two." });
    await flush();
    expect(r.log.filter((l) => l.startsWith("fetch"))).toEqual(["fetch m1#0"]);
    // A press is a gesture: sound works again, and so does reading new replies.
    blocked = false;
    player.start({ messageId: "m3", text: "Three." });
    await flush();
    expect(player.state.phase).toBe("playing");
    player.stop();
    player.enqueue({ messageId: "m4", text: "Four." });
    await flush();
    expect(r.log.filter((l) => l.startsWith("fetch"))).toEqual(["fetch m1#0", "fetch m3#0", "fetch m4#0"]);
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

  test("a new reply at the limit is not read and says nothing", async () => {
    const r = rig({ vendor: async () => refused("limited") });
    r.player.enqueue({ messageId: "m1", text: "One." });
    await flush();
    expect(r.log.filter((l) => l.startsWith("say"))).toEqual([]);
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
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

  test("a new reply into an open microphone is dropped in silence", async () => {
    const r = rigWithBusy();
    r.mic.why = "Not while the microphone is in use";
    r.player.enqueue({ messageId: "m1", text: "One." });
    await flush();
    expect(r.log).toEqual([]);
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
  });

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
