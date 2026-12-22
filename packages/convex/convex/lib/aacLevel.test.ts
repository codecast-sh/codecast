import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { aacFrameLevel } from "./aacLevel";

const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

/** The levels of the AAC frames ffmpeg makes of pink noise turned down by `db`. */
function levels(filter: string, channels = 2): Array<number | null> {
  const r = spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", filter, "-ac", String(channels), "-c:a", "aac", "-b:a", "128k", "-f", "adts", "-"], { maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(String(r.stderr));
  const out: Array<number | null> = [];
  const b = r.stdout;
  for (let o = 0; o < b.length; ) {
    const size = ((b[o + 3] & 3) << 11) | (b[o + 4] << 3) | (b[o + 5] >> 5);
    out.push(aacFrameLevel(b.subarray(o + 7, o + size)));
    o += size;
  }
  return out;
}
const median = (v: Array<number | null>) => (v as number[]).toSorted((a, b) => a - b)[v.length >> 1];
const noise = (amplitude: number) => `anoisesrc=r=48000:d=3:a=${amplitude}:c=pink:seed=1`;

describe.skipIf(!ffmpeg)("aacFrameLevel", () => {
  test("reads every frame, and its level follows the sound's own, at one bit rate", () => {
    for (const channels of [1, 2]) {
      const loud = levels(noise(0.2), channels);
      expect(loud).not.toContain(null);
      const quiet = levels(noise(0.002), channels);
      // A hundredth of the amplitude is 40 dB down.
      expect(median(loud) - median(quiet)).toBeWithin(36, 44);
      expect(median(loud)).toBeGreaterThan(-45);
      expect(median(quiet)).toBeLessThan(-55);
    }
  });

  test("silence has no level", () => {
    expect(new Set(levels("anullsrc=r=48000:d=2"))).toEqual(new Set([-Infinity]));
  });
});

test("bytes that are no frame are unknown, never silence", () => {
  expect(aacFrameLevel(new Uint8Array(0))).toBeNull();
  expect(aacFrameLevel(new Uint8Array([0x20, 0xff, 0xff, 0xff]))).toBeNull();
});
