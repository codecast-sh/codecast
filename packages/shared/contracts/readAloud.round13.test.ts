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

describe("a growing reply is the same read only while it holds no closing tag", () => {
  const NOTE = READ_ALOUD_START_NOTE;
  test("the walk says whether the text holds a closer, quoted or not", () => {
    expect(speakableWalk("The plan is").closer).toBe(false);
    expect(speakableWalk("a\n</think>\nThe plan is").closer).toBe(true);
    expect(speakableWalk("a\n</think>\nb\n</think>\nc").closer).toBe(true);
    expect(speakableWalk("Write `</think>` to end.").closer).toBe(true);
    expect(speakableWalk("Write </thi to end.").closer).toBe(false);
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
  test("a second closer on the line of the first replaced it", () => {
    const before = "a </think> The secret plan is";
    expect(speakableText(before)).toContain("secret");
    expect(readAloudWatch(before, () => `${before} bad. </think> Answer one.`)()).toBe("replaced");
    // The stored words changed and the text holds a closer, so the read stops, also when no new one came.
    expect(readAloudWatch(before, () => `${before} good. More.`)()).toBe("replaced");
  });
  test("a first sentence said again after the closer is still another start", () => {
    expect(readAloudWatch("Done. The plan", () => "Done. The plan is bad.\n</think>\nDone. All good.")()).toBe("replaced");
  });
  test("plain growth of one sentence is growth", () => {
    expect(readAloudWatch("The plan is", () => "The plan is good. More.")()).toBe("grew");
  });
  test("growth after a closer that was there at the press stops the read: where the reading starts is not known until the text is whole", () => {
    expect(readAloudWatch("a\n</think>\nThe plan is", () => "a\n</think>\nThe plan is good. More.")()).toBe("replaced");
  });
  test("a mention of the tag in single backticks arriving stops the read too: a person presses again", () => {
    expect(readAloudWatch("The plan is", () => "The plan is to write `</think>` in the file. More.")()).toBe("replaced");
  });
  test("a reply that holds no closer, before or after, is growth", () => {
    expect(readAloudWatch("The plan is", () => "The plan is to write a file. More.")()).toBe("grew");
  });
});

describe("a bracket block that closes during the read was reasoning all along", () => {
  for (const name of ["REASONING", "SCRATCHPAD"]) {
    test(`[${name}] is words until its closer comes, and then the read is another one`, () => {
      const before = `[${name}] The secret plan is`;
      expect(speakableText(before)).toContain("secret");
      expect(readAloudWatch(before, () => `${before} bad.`)()).toBe("grew");
      const after = `${before} bad. More of it.\n[/${name}]\nAnswer one.`;
      expect(speakableText(after)).toBe("Answer one.");
      expect(readAloudWatch(before, () => after)()).toBe("replaced");
    });
  }
  test("a block that opens and closes after the press replaced it too: the part fetched meanwhile may be from inside it", () => {
    expect(readAloudWatch("Hello there", () => "Hello there.\n[REASONING] secret [/REASONING]\nMore.")()).toBe("replaced");
  });
  test("growth after a block that was closed at the press is growth", () => {
    expect(readAloudWatch("[REASONING] a [/REASONING]\nThe plan is", () => "[REASONING] a [/REASONING]\nThe plan is good. More.")()).toBe("grew");
  });
  test("an outer block with a closed one in it is not read, before its closer comes or after", () => {
    const before = "[REASONING] the secret [REASONING] b [/REASONING]";
    expect(speakableText(before)).toBe(READ_ALOUD_CUT_NOTE);
    expect(speakableText(`${before} more [/REASONING] Answer.`)).toBe("Answer.");
  });
  test("the block that closes holds a closing tag that had moved the start at the press", () => {
    const before = "[REASONING] a </think> the secret";
    expect(speakableText(before)).toContain("the secret");
    expect(readAloudWatch(before, () => `${before} more [/REASONING] Answer.`)()).toBe("replaced");
  });
  test("random replies: whenever the words at the press are cut by what arrives later, the read is replaced", () => {
    // A small generator of our own, so a failure names its seed.
    const pieces = ["[REASONING] ", "[/REASONING] ", "[SCRATCHPAD] ", "[/SCRATCHPAD] ", "</think> ", "<think> ", "\n", "\n\n", "- ", "One. ", "word "];
    let grew = 0;
    let missed = 0;
    let reasoning = 0;
    for (let seed = 1; seed <= 20_000; seed++) {
      let x = seed * 2654435761;
      const rnd = (n: number) => ((x = Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0) % n;
      let text = "";
      const cuts: string[] = [];
      for (let i = 0, k = 4 + rnd(12); i < k; i++) {
        text += rnd(2) ? pieces[rnd(pieces.length)]! : `w${i} `;
        cuts.push(text);
      }
      const press = cuts[rnd(cuts.length)]!;
      const drift = readAloudWatch(press, () => text)();
      const said = speakableText(press).match(/w\d+/g) ?? [];
      const still = new Set(speakableText(text).match(/w\d+/g) ?? []);
      const gone = said.filter((w) => !still.has(w)).length > 0;
      if (gone) reasoning++;
      if (drift !== "replaced" && gone) missed++;
      if (drift === "grew") grew++;
    }
    expect(missed).toBe(0);
    // The search is not empty: some replies only grew, and some lost words to a closer.
    expect(grew).toBeGreaterThan(500);
    expect(reasoning).toBeGreaterThan(500);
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
  test("a clip the host held back is asked about again when it would start, and one dropped then was not heard", async () => {
    for (const first of [true, false]) {
      let now: "replaced" | null = null;
      const heard: number[] = [];
      let release!: () => void;
      const player = createReadAloud({
        fetchChunk: (_m, n) => Promise.resolve(part(n, 2)),
        playAudio: (audio, _mime, replaced) => {
          const n = new Uint8Array(audio)[0]!;
          if (n !== (first ? 0 : 1)) return heard.push(n), { done: Promise.resolve(), stop: () => {} };
          let dropped = false;
          const done = new Promise<void>((res) => (release = () => ((dropped = replaced()) || heard.push(n), res())));
          return { done, stop: () => {}, dropped: () => dropped };
        },
      });
      player.start({ messageId: "m", text: "One. Two.", drift: () => now });
      await flush();
      now = "replaced";
      release();
      await flush();
      expect(heard).toEqual(first ? [] : [0]);
      expect(player.state).toMatchObject({ phase: "idle", error: first ? READ_ALOUD_CHANGED : READ_ALOUD_CUT_NOTE });
    }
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
