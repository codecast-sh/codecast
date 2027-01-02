import { describe, expect, test } from "bun:test";
import { READ_ALOUD_CUT_NOTE, speakableText, speakChunks, type SpeakChunkResult } from "./readAloud";
import { createReadAloud, readAloudDrift, readAloudWatch, spokenEnd, type ReadAloudHost, type ReadAloudPlayback } from "./readAloudPlayer";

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

describe("a reply that grew while it was read", () => {
  const long = (n: number) => Array.from({ length: n }, (_, i) => `Sentence number ${i} says something plain about the work.`).join(" ");
  // The service: every part is cut from the words stored when it is asked for.
  function service(first: string) {
    const box = { now: first };
    const said: string[] = [];
    const ends: Array<() => void> = [];
    const play = (words: string): ReadAloudPlayback => {
      let end!: () => void;
      const done = new Promise<void>((res) => (end = res));
      ends.push(end);
      said.push(words);
      return { done, stop: end };
    };
    const player = createReadAloud({
      fetchChunk: async (_m, n) => {
        const { chunks, truncated } = speakChunks(speakableText(box.now));
        return { ok: true, chunk: n, chunks: chunks.length, truncated, ...spokenEnd(chunks), mime: "audio/mpeg", audio: new TextEncoder().encode(chunks[n]!).buffer as ArrayBuffer };
      },
      playAudio: (a) => play(new TextDecoder().decode(a)),
      speakSystem: (text) => play(text),
    });
    const finish = async () => {
      for (let i = 0; i < ends.length; i++) {
        ends[i]!();
        await flush();
      }
    };
    return { box, said, player, finish, start: () => player.start({ messageId: "m", text: speakableText(first), drift: readAloudWatch(first, () => box.now) }) };
  }

  test("and was then read to its end says nothing more", async () => {
    const whole = long(80);
    expect(speakChunks(whole).truncated).toBe(false);
    const s = service(whole.slice(0, Math.floor(whole.length / 2)));
    s.start();
    s.box.now = whole;
    await flush();
    await s.finish();
    expect(s.said.length).toBeGreaterThan(2);
    expect(s.said.join(" ")).toBe(speakChunks(whole).chunks.join(" "));
    expect(s.player.state).toMatchObject({ phase: "idle", error: null });
  });

  test("and went on growing past the last part says so once", async () => {
    const s = service("Hello there.");
    s.start();
    await flush();
    s.box.now = "Hello there. More.";
    await s.finish();
    expect(s.said).toEqual(["Hello there.", READ_ALOUD_CUT_NOTE]);
  });

  test("whose last part already said that the rest was not read does not say it again", async () => {
    const s = service("Hello there.\n<thinking>a plan");
    s.start();
    await flush();
    s.box.now = "Hello there.\n<thinking>a plan</thinking>\nAnd the answer, which is longer than the note was, so that its length alone does not settle it.";
    await s.finish();
    expect(s.said.join(" ").split(READ_ALOUD_CUT_NOTE).length - 1).toBe(1);
    expect(s.said.join(" ")).not.toContain("plan");
  });

  test("a half-written last line that reads another way once it is whole is growth", () => {
    for (const [then, now] of [
      ["Intro.\n- Back up the", "Intro.\n- Back up the database.\n- Restart."],
      ["Intro.\n\n## Wh", "Intro.\n\n## What changed\n\nMore."],
      ["Intro.\n\n| a | b |", "Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nDone."],
      ["Intro.\nSee [the do", "Intro.\nSee [the docs](https://example.com/x)."],
      ["Intro.\nThis is **very", "Intro.\nThis is **very good**."],
    ] as const) expect(readAloudWatch(then, () => now)()).toBe("grew");
    // What stands before the last sentence was spoken: when it reads another way, what is stored is no longer what was read.
    expect(readAloudWatch("I plan this.\nAnd that.\nSo", () => "I plan this.\nAnd that.\nSo it is.</thinking>\nThe answer.")()).toBe("replaced");
  });

  test("a stop while the note waits for its turn to speak leaves it unsaid", async () => {
    let free!: () => void;
    let asked = 0;
    const said: string[] = [];
    let end!: () => void;
    const player = createReadAloud({
      busy: () => (++asked < 3 ? null : new Promise<null>((res) => (free = () => res(null)))),
      fetchChunk: async () => audio(0, 1),
      playAudio: () => ({ done: new Promise<void>((res) => (end = res)), stop: () => end() }),
      speakSystem: (text) => (said.push(text), { done: Promise.resolve(), stop: () => {} }),
    });
    player.start({ messageId: "m", text: "Hello.", drift: () => "grew" });
    await flush();
    end();
    await flush();
    player.stop();
    free();
    await flush();
    expect(said).toEqual([]);
    expect(player.state).toMatchObject({ phase: "idle", error: null });
  });

  test("the note is speech: nothing says loading while it is spoken", async () => {
    let now = "First part. Second part.";
    const r = rig({ chunks: 2, hold: new Set([1]) });
    r.player.start({ messageId: "m", text: now, drift: () => readAloudDrift("First part. Second part.", now) });
    await flush();
    now = "Some other words entirely.";
    r.ends[0]!();
    await flush();
    expect(r.player.state.phase).toBe("loading");
    r.releases.get(1)!();
    await flush();
    expect(r.log.at(-1)).toBe(`play say ${READ_ALOUD_CUT_NOTE}`);
    expect(r.player.state.phase).toBe("playing");
  });

  test("a message the store does not hold is no drift", () => {
    expect(readAloudWatch("Hello.", () => undefined)()).toBeNull();
    expect(readAloudWatch("Hello.", () => "")()).toBe("replaced");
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
