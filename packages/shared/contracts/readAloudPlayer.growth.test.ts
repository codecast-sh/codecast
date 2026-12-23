import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE, speakableText, type SpeakChunkResult } from "./readAloud";
import { createReadAloud, readAloudDrift, type ReadAloudHost, type ReadAloudPlayback } from "./readAloudPlayer";

// A reply that is still being written, and one that is replaced, while it is read; and the pill's loading state.

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const audio = (chunk: number, chunks: number): SpeakChunkResult => ({ ok: true, chunk, chunks, truncated: false, mime: "audio/mpeg", audio: new Uint8Array([chunk]).buffer });

function rig(opts: { chunks?: number; system?: boolean; hold?: Set<number> } = {}) {
  const log: string[] = [];
  const ends: Array<() => void> = [];
  const releases = new Map<number, () => void>();
  const play = (name: string): ReadAloudPlayback => {
    let end!: () => void;
    const done = new Promise<void>((res) => (end = res));
    ends.push(end);
    log.push(`play ${name}`);
    return { done, stop: end };
  };
  const host: ReadAloudHost = {
    fetchChunk: (_m, n) => {
      log.push(`fetch ${n}`);
      if (!opts.hold?.has(n)) return Promise.resolve(audio(n, opts.chunks ?? 1));
      return new Promise((res) => releases.set(n, () => res(audio(n, opts.chunks ?? 1))));
    },
    playAudio: (a) => play(`audio${new Uint8Array(a)[0]}`),
    speakSystem: opts.system === false ? undefined : (text) => play(`say ${text}`),
  };
  const player = createReadAloud(host);
  return { player, log, ends, releases };
}

describe("readAloudDrift", () => {
  test("the same words are no drift, more words after them grew, other words replaced", () => {
    expect(readAloudDrift("Hello world.", "Hello world.")).toBeNull();
    expect(readAloudDrift("Hello world.", "Hello world. More.")).toBe("grew");
    expect(readAloudDrift("Hello world.", "Something else.")).toBe("replaced");
  });
  test("the cut note at the end of the words a read began with is not one of them", () => {
    expect(readAloudDrift(`Hello. ${READ_ALOUD_CUT_NOTE}`, "Hello. And then more.")).toBe("grew");
    expect(readAloudDrift(`Hello. ${READ_ALOUD_CUT_NOTE}`, "Other.")).toBe("replaced");
  });
  test("a reply that goes on inside an open tag says nothing new to read", () => {
    const before = speakableText("Hello there.");
    const after = speakableText("Hello there.\n<thinking>SECRET plan");
    expect(after).not.toContain("SECRET");
    expect(readAloudDrift(before, after)).toBe("grew");
  });
});

describe("a read of a message that changes", () => {
  test("a message that grew says at the end that the rest was not read", async () => {
    let now = "Hello there.";
    const r = rig();
    r.player.start({ messageId: "m", text: "Hello there.", drift: () => readAloudDrift("Hello there.", now) });
    await flush();
    now = "Hello there. And a second sentence.";
    r.ends[0]!();
    await flush();
    expect(r.log).toEqual(["fetch 0", "play audio0", `play say ${READ_ALOUD_CUT_NOTE}`]);
    expect(r.player.state.phase).toBe("playing");
    r.ends[1]!();
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
  });

  test("with no voice of the device the note is the line shown", async () => {
    let now = "Hello there.";
    const r = rig({ system: false });
    r.player.start({ messageId: "m", text: "Hello there.", drift: () => readAloudDrift("Hello there.", now) });
    await flush();
    now = "Hello there. More.";
    r.ends[0]!();
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: READ_ALOUD_CUT_NOTE });
  });

  test("a message that did not change says nothing at the end", async () => {
    const r = rig();
    r.player.start({ messageId: "m", text: "Hello there.", drift: () => readAloudDrift("Hello there.", "Hello there.") });
    await flush();
    r.ends[0]!();
    await flush();
    expect(r.log).toEqual(["fetch 0", "play audio0"]);
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
  });

  test("a message replaced between parts is not read on, and the rest is said not to be read", async () => {
    let now = "First part. Second part.";
    const r = rig({ chunks: 2 });
    r.player.start({ messageId: "m", text: now, drift: () => readAloudDrift("First part. Second part.", now) });
    await flush();
    now = "Some other words entirely.";
    r.ends[0]!();
    await flush();
    expect(r.log).toEqual(["fetch 0", "fetch 1", "play audio0", `play say ${READ_ALOUD_CUT_NOTE}`]);
  });

  test("a stop while the note plays ends it at once", async () => {
    let now = "Hello there.";
    const r = rig();
    r.player.start({ messageId: "m", text: "Hello there.", drift: () => readAloudDrift("Hello there.", now) });
    await flush();
    now = "Hello there. More.";
    r.ends[0]!();
    await flush();
    r.player.stop();
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
  });
});

describe("the loading state", () => {
  test("loading until the first sound, and again while the next part is awaited", async () => {
    const r = rig({ chunks: 2, hold: new Set([0, 1]) });
    const phases: string[] = [];
    r.player.subscribe((s) => phases.push(s.phase));
    r.player.start({ messageId: "m", text: "x" });
    await flush();
    expect(r.player.state.phase).toBe("loading");
    r.releases.get(0)!();
    await flush();
    expect(r.player.state.phase).toBe("playing");
    r.ends[0]!();
    await flush();
    // The second part is not here yet: nothing sounds, and it says so.
    expect(r.player.state.phase).toBe("loading");
    r.releases.get(1)!();
    await flush();
    expect(r.player.state.phase).toBe("playing");
    r.ends[1]!();
    await flush();
    expect(r.player.state.phase).toBe("idle");
  });

  test("a next part that is already here never shows loading", async () => {
    const r = rig({ chunks: 2 });
    const phases: string[] = [];
    r.player.subscribe((s) => phases.push(s.phase));
    r.player.start({ messageId: "m", text: "x" });
    await flush();
    r.ends[0]!();
    await flush();
    expect(phases.slice(1)).not.toContain("loading");
  });
});
