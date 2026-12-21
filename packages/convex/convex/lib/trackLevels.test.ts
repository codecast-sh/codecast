import { describe, expect, test } from "bun:test";
import { activeHops, parseTrackLevels, recorderVoiceKey, type TrackLevels } from "./trackLevels";

const HOP = 0.05;
const QUIET = 121 - 70; // -70 dBFS
const LOUD = 121 - 20; // -20 dBFS
/** Build a log of `seconds`, with each input loud over the given spans (s). */
function log(seconds: number, mic: Array<[number, number]>, system: Array<[number, number]> | null): TrackLevels {
  const n = Math.round(seconds / HOP);
  const fill = (spans: Array<[number, number]>) => {
    const out = new Uint8Array(n).fill(QUIET);
    for (const [a, b] of spans) for (let i = Math.round(a / HOP); i < Math.round(b / HOP); i++) out[i] = LOUD;
    return out;
  };
  return { hopS: HOP, mic: fill(mic), system: system ? fill(system) : null };
}

describe("recorderVoiceKey", () => {
  // A huddle: the recorder (spk:1) on the microphone, two far-end voices on the computer's audio.
  const lines = [
    { key: "spk:0", start: 0, end: 8 },
    { key: "spk:1", start: 8, end: 14 },
    { key: "spk:2", start: 14, end: 20 },
    { key: "spk:1", start: 20, end: 24 },
  ];
  test("the one voice heard on the microphone alone is the recorder", () => {
    expect(recorderVoiceKey(lines, log(24, [[8, 14], [20, 24]], [[0, 8], [14, 20]]))).toBe("spk:1");
  });
  test("far-end speech the microphone also picked up (speakers, no headphones) still counts as the far end", () => {
    // The microphone hears everything said, and the silence after it sets its floor.
    expect(recorderVoiceKey(lines, log(28, [[0, 24]], [[0, 8], [14, 20]]))).toBe("spk:1");
  });
  test("two voices in the room name nobody", () => {
    expect(recorderVoiceKey(lines, log(24, [[0, 8], [8, 14], [20, 24]], [[14, 20]]))).toBeNull();
  });
  test("no computer audio, or too little of it, names nobody", () => {
    expect(recorderVoiceKey(lines, log(24, [[8, 14], [20, 24]], null))).toBeNull();
    expect(recorderVoiceKey(lines, log(24, [[8, 14], [20, 24]], [[0, 2]]))).toBeNull();
    expect(recorderVoiceKey(lines, null)).toBeNull();
  });
  test("a voice with under three seconds of speech is not judged", () => {
    const short = [{ key: "spk:0", start: 0, end: 10 }, { key: "spk:1", start: 10, end: 12 }];
    expect(recorderVoiceKey(short, log(12, [[10, 12]], [[0, 10]]))).toBeNull();
  });
  test("unsampled hops count for neither input", () => {
    const l = log(24, [[8, 14], [20, 24]], [[0, 8], [14, 20]]);
    l.mic.fill(0, 0, Math.round(8 / HOP));
    expect(recorderVoiceKey(lines, l)).toBe("spk:1");
  });
  test("hops before the computer's audio attached, or after it ended, are skipped", () => {
    // Speakers, no headphones: the microphone hears the far end. The computer's
    // audio attaches at 8 s, so spk:0's first lines have no system sample.
    const late = log(28, [[0, 24]], [[0, 8], [14, 20]]);
    late.system!.fill(0, 0, Math.round(8 / HOP));
    // Counted as the room, spk:0 would make two voices in the room and name nobody.
    expect(recorderVoiceKey(lines, late)).toBe("spk:1");
    const withMore = [{ key: "spk:0", start: 0, end: 4 }, ...lines.slice(1), { key: "spk:0", start: 24, end: 30 }];
    const early = log(36, [[0, 30]], [[0, 4], [14, 20], [24, 30]]);
    early.system!.fill(0, Math.round(24 / HOP));
    // The computer's audio ended at 24 s: spk:0's last lines are skipped, not counted as the room's.
    expect(recorderVoiceKey(withMore, early)).toBe("spk:1");
  });
  test("another voice with real speech on the microphone alone makes the answer unsafe", () => {
    // spk:3 spoke 2 s in the room: too little to judge, too much to ignore.
    const shortMate = [...lines, { key: "spk:3", start: 24, end: 26 }];
    expect(recorderVoiceKey(shortMate, log(28, [[8, 14], [20, 26]], [[0, 8], [14, 20]]))).toBeNull();
    // spk:3 spoke 6 s, half in the room and half on the computer's audio.
    const halfMate = [...lines, { key: "spk:3", start: 24, end: 30 }];
    expect(recorderVoiceKey(halfMate, log(32, [[8, 14], [20, 27]], [[0, 8], [14, 20], [27, 30]]))).toBeNull();
    // A far-end voice with a little bleed on the microphone does not.
    const bleed = [...lines, { key: "spk:3", start: 24, end: 30 }];
    expect(recorderVoiceKey(bleed, log(32, [[8, 14], [20, 24.5]], [[0, 8], [14, 20], [24.5, 30]]))).toBe("spk:1");
  });
});

describe("activeHops", () => {
  test("speech is judged against the input's own quiet, and never below -60 dBFS", () => {
    expect([...activeHops(new Uint8Array([QUIET, QUIET, LOUD, 0]))]).toEqual([0, 0, 1, 0]);
    // A near-silent input whose loudest hop is still under -60 dBFS carries no speech.
    expect([...activeHops(new Uint8Array([10, 10, 10, 121 - 65]))]).toEqual([0, 0, 0, 0]);
  });
});

describe("parseTrackLevels", () => {
  test("reads the recorder's upload and refuses anything else", () => {
    const parsed = parseTrackLevels({ v: 1, hop_ms: 50, mic: btoa("\x01\x02"), system: btoa("\x03\x04") });
    expect(parsed?.hopS).toBe(0.05);
    expect([...parsed!.mic]).toEqual([1, 2]);
    expect([...parsed!.system!]).toEqual([3, 4]);
    expect(parseTrackLevels({ v: 2, hop_ms: 50, mic: "" })).toBeNull();
    expect(parseTrackLevels(null)).toBeNull();
    expect(parseTrackLevels({ v: 1, hop_ms: 50, mic: "%%%" })).toBeNull();
  });
});
