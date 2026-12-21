import { describe, expect, test } from "bun:test";
import { encodeTrackLevels, levelByte, rmsOf } from "./trackLevels";
import { parseTrackLevels } from "@codecast/convex/convex/lib/trackLevels";

describe("trackLevels", () => {
  test("a level byte is dBFS + 121, never 0 (0 means no sample)", () => {
    expect(levelByte(1)).toBe(121);
    expect(levelByte(0.1)).toBe(101);
    expect(levelByte(0)).toBe(1);
    expect(levelByte(1e-9)).toBe(1);
    expect(rmsOf(new Float32Array([0.5, -0.5]))).toBeCloseTo(0.5);
  });
  test("what the recorder uploads is what the server's pass reads", () => {
    const mic = new Uint8Array(70_000).map((_, i) => (i % 121) + 1);
    const system = new Uint8Array(70_000).fill(0);
    const parsed = parseTrackLevels(JSON.parse(JSON.stringify(encodeTrackLevels(mic, system))));
    expect(parsed?.hopS).toBe(0.05);
    expect(parsed?.mic).toEqual(mic);
    expect(parsed?.system).toEqual(system);
  });
});
