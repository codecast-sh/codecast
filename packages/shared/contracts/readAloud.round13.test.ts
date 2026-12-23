// Round 13 of the review of Read aloud: a closer between runs of three or more
// backticks is real, a growing reply whose closer arrives later is replaced, and
// a reply replaced before its first part (or while the device's voice reads) is
// not read on.
import { describe, expect, test } from "bun:test";
import { READ_ALOUD_START_NOTE, speakableText, speakableWalk, type SpeakChunkResult } from "./readAloud";
import { createReadAloud, READ_ALOUD_CHANGED, readAloudWatch, type ReadAloudHost, type ReadAloudPlayback } from "./readAloudPlayer";
import { READ_ALOUD_CUT_NOTE } from "./readAloud";

const SECRET = "hunter2";

describe("a closer between runs of three or more backticks is real", () => {
  const rows: Array<[string, string]> = [
    ["after words, then a list item", `${SECRET} \`\`\`</think>\`\`\`- more`],
    ["in a list item, then a quote with an open span", `${SECRET} - \`\`\`</think>\`\`\`\n> \`word `],
    ["the review's own example (spaces inside, a task box)", `- [ ] ${SECRET} \`\`\`</think> \`\`\`\nanswer`],
    ["runs of four", `${SECRET} \`\`\`\`</think>\`\`\`\` rest`],
    ["a plain paragraph", `${SECRET} is the password.\n\`\`\`</think>\`\`\`\nDone.`],
  ];
  for (const [name, text] of rows) {
    test(`${name}: what stood before it is not read`, () => {
      const said = speakableText(text);
      expect(said).not.toContain(SECRET);
      expect(said.startsWith(READ_ALOUD_START_NOTE)).toBe(true);
    });
  }
  test("one or two backticks around it stay a mention", () => {
    expect(speakableText(`Write \`</think>\` to end a block. ${SECRET}`)).toBe(`Write to end a block. ${SECRET}`);
    expect(speakableText(`Write \`\`</think>\`\` to end a block. ${SECRET}`)).toBe(`Write to end a block. ${SECRET}`);
  });
});

describe("a growing reply is the same read only while the place reading starts is where it was", () => {
  const NOTE = READ_ALOUD_START_NOTE;
  test("the walk counts the closers that moved the start", () => {
    expect(speakableWalk("The plan is").starts).toBe(0);
    expect(speakableWalk("a\n</think>\nThe plan is").starts).toBe(1);
    expect(speakableWalk("a\n</think>\nb\n</think>\nc").starts).toBe(2);
    expect(speakableWalk("Write `</think>` to end.").starts).toBe(0);
  });
  test("a closer that arrives in a one-sentence reply replaced it", () => {
    expect(readAloudWatch("The secret plan is", () => "The secret plan is bad.\n</think>\nAnswer one.")()).toBe("replaced");
  });
  test("a second closer, when the first had left the note at the press, replaced it", () => {
    const before = "a\n</think>\nThe secret plan is";
    const after = "a\n</think>\nThe secret plan is bad.\n</think>\nAnswer one.";
    expect(speakableText(before).startsWith(NOTE) && speakableText(after).startsWith(NOTE)).toBe(true);
    expect(readAloudWatch(before, () => after)()).toBe("replaced");
  });
  test("a first sentence said again after the closer is still another start", () => {
    expect(readAloudWatch("Done. The plan", () => "Done. The plan is bad.\n</think>\nDone. All good.")()).toBe("replaced");
  });
  test("plain growth of one sentence is growth", () => {
    expect(readAloudWatch("The plan is", () => "The plan is good. More.")()).toBe("grew");
  });
  test("growth after a closer that was there at the press is growth", () => {
    expect(readAloudWatch("a\n</think>\nThe plan is", () => "a\n</think>\nThe plan is good. More.")()).toBe("grew");
  });
  test("a mention of the tag in single backticks arriving does not stop the read", () => {
    expect(readAloudWatch("The plan is", () => "The plan is to write `</think>` in the file. More.")()).toBe("grew");
  });
});

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const part = (chunk: number, chunks: number): SpeakChunkResult => ({ ok: true, chunk, chunks, truncated: false, mime: "audio/mpeg", audio: new Uint8Array([chunk]).buffer });

function rig(opts: { chunks?: number; system?: boolean; vendor?: boolean; busy?: (first: boolean) => Promise<string | null> }) {
  const log: string[] = [];
  const ends: Array<() => void> = [];
  const play = (name: string): ReadAloudPlayback => {
    let end!: () => void;
    const done = new Promise<void>((res) => (end = res));
    ends.push(end);
    log.push(`play ${name}`);
    return { done, stop: end };
  };
  const host: ReadAloudHost = {
    fetchChunk: opts.vendor === false ? undefined : (_m, n) => (log.push(`fetch ${n}`), Promise.resolve(part(n, opts.chunks ?? 1))),
    playAudio: opts.vendor === false ? undefined : (a) => play(`audio${new Uint8Array(a)[0]}`),
    speakSystem: opts.system ? (text) => play(`say ${text}`) : undefined,
    busy: opts.busy,
  };
  return { player: createReadAloud(host), log, ends };
}

describe("a reply replaced before its first part, and while the device's voice reads", () => {
  test("replaced before the first part: nothing is played, and the line says nothing was read, without 'rest'", async () => {
    const r = rig({});
    r.player.start({ messageId: "m", text: "Hello.", drift: () => "replaced" });
    await flush();
    expect(r.log).toEqual(["fetch 0"]);
    expect(r.player.state).toMatchObject({ phase: "idle", error: READ_ALOUD_CHANGED });
    expect(READ_ALOUD_CHANGED).not.toMatch(/rest/i);
  });
  test("replaced before the first part, with the device's voice: it says that line, and nothing else", async () => {
    const r = rig({ system: true });
    r.player.start({ messageId: "m", text: "Hello.", drift: () => "replaced" });
    await flush();
    expect(r.log).toEqual(["fetch 0", `play say ${READ_ALOUD_CHANGED}`]);
    r.ends[0]!();
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
  });
  test("replaced after the first part played: the rest note, as before", async () => {
    const r = rig({ chunks: 2 });
    let drift: "replaced" | null = null;
    r.player.start({ messageId: "m", text: "One. Two.", drift: () => drift });
    await flush();
    expect(r.log).toEqual(["fetch 0", "fetch 1", "play audio0"]);
    drift = "replaced";
    r.ends[0]!();
    await flush();
    expect(r.log).toEqual(["fetch 0", "fetch 1", "play audio0"]);
    expect(r.player.state).toMatchObject({ phase: "idle", error: READ_ALOUD_CUT_NOTE });
  });
  test("through the player: a closer arrives in a one-sentence reply while its first part plays, and the next part is not played", async () => {
    const r = rig({ chunks: 2 });
    const box = { now: "The secret plan is" };
    r.player.start({ messageId: "m", text: speakableText(box.now), drift: readAloudWatch(box.now, () => box.now) });
    await flush();
    expect(r.log).toEqual(["fetch 0", "fetch 1", "play audio0"]);
    box.now = "The secret plan is bad.\n</think>\nAnswer one.";
    r.ends[0]!();
    await flush();
    expect(r.log).toEqual(["fetch 0", "fetch 1", "play audio0"]);
    expect(r.player.state).toMatchObject({ phase: "idle", error: READ_ALOUD_CUT_NOTE });
  });
  test("the device's voice stops reading on when the reply is replaced between parts, and says the rest note", async () => {
    const r = rig({ system: true, vendor: false });
    const text = `${"First sentence here. ".repeat(60)}Second part of it.`;
    let drift: "replaced" | null = null;
    r.player.start({ messageId: "m", text, drift: () => drift });
    await flush();
    expect(r.log).toHaveLength(1);
    drift = "replaced";
    r.ends[0]!();
    await flush();
    expect(r.log).toHaveLength(2);
    expect(r.log[1]).toBe(`play say ${READ_ALOUD_CUT_NOTE}`);
  });
  test("the device's voice, replaced before it says a word: the changed line, and no part is spoken", async () => {
    const r = rig({ system: true, vendor: false });
    r.player.start({ messageId: "m", text: "Hello.", drift: () => "replaced" });
    await flush();
    expect(r.log).toEqual([`play say ${READ_ALOUD_CHANGED}`]);
  });
  test("the device's voice reads on when the reply only grew", async () => {
    const r = rig({ system: true, vendor: false });
    const text = `${"First sentence here. ".repeat(60)}Second part of it.`;
    r.player.start({ messageId: "m", text, drift: () => "grew" });
    await flush();
    r.ends[0]!();
    await flush();
    expect(r.log[1]).not.toContain(READ_ALOUD_CHANGED);
    expect(r.log[1]!.startsWith("play say ")).toBe(true);
  });
  test("a Stop pressed while the vendor's answer is checked stays stopped: nothing is said or shown", async () => {
    let release!: () => void;
    const held = new Promise<string | null>((res) => (release = () => res(null)));
    const r = rig({ system: true, busy: (first) => (first ? Promise.resolve(null) : held) });
    r.player.start({ messageId: "m", text: "Hello.", drift: () => "replaced" });
    await flush();
    expect(r.player.state.phase).toBe("loading");
    r.player.stop();
    release();
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
    expect(r.log.filter((l) => l.startsWith("play"))).toEqual([]);
  });
  test("a Stop pressed while the device's voice waits for the microphone check stays stopped", async () => {
    let release!: () => void;
    const held = new Promise<string | null>((res) => (release = () => res(null)));
    const r = rig({ system: true, vendor: false, busy: () => held });
    r.player.start({ messageId: "m", text: "Hello.", drift: () => "replaced" });
    await flush();
    r.player.stop();
    release();
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
    expect(r.log.filter((l) => l.startsWith("play"))).toEqual([]);
  });
});
