import { describe, expect, test } from "bun:test";
import { PROJECT_ICON_MAX_BYTES } from "@codecast/shared/contracts/projectIcon";
import { PROJECT_ICON_RASTER_SIDE, fitInSquare, prepareProjectIconFile, type IconFileDeps, type IconImage } from "../projectIconFile";

function fakeDeps(image: IconImage = { width: 300, height: 100 }, png = new Blob([new Uint8Array(900)], { type: "image/png" })) {
  const calls = { loaded: [] as Blob[], sides: [] as number[], draws: [] as Array<[number, number, number, number]>, toPng: 0 };
  const deps: IconFileDeps = {
    load: async (file) => { calls.loaded.push(file); return image; },
    canvas: (side) => {
      calls.sides.push(side);
      return { width: side, height: side, draw: (_i, x, y, w, h) => { calls.draws.push([x, y, w, h]); }, toPng: async () => { calls.toPng++; return png; } };
    },
  };
  return { deps, calls };
}
const file = (bytes: number, type: string, name?: string) => Object.assign(new Blob([new Uint8Array(bytes)], { type }), name ? { name } : {});

describe("fitInSquare", () => {
  test("a wide image is scaled to the width and centred, a tall one the other way", () => {
    expect(fitInSquare({ width: 300, height: 100 }, 128)).toEqual({ x: 0, y: 43, w: 128, h: 43 });
    expect(fitInSquare({ width: 100, height: 300 }, 128)).toEqual({ x: 43, y: 0, w: 43, h: 128 });
  });
  test("a small image is enlarged to fit, and one with no size fills the square", () => {
    expect(fitInSquare({ width: 16, height: 16 }, 128)).toEqual({ x: 0, y: 0, w: 128, h: 128 });
    expect(fitInSquare({ width: 0, height: 0 }, 128)).toEqual({ x: 0, y: 0, w: 128, h: 128 });
  });
});

describe("prepareProjectIconFile", () => {
  test("an SVG is drawn on a 128 square canvas and uploaded as a PNG, its bytes never passed on", async () => {
    const { deps, calls } = fakeDeps();
    const svg = file(400, "image/svg+xml", "logo.svg");
    const out = await prepareProjectIconFile(svg, deps);
    expect(out.ok && out.type).toBe("image/png");
    expect(out.ok && out.blob).not.toBe(svg);
    expect(calls.loaded).toEqual([svg]);
    expect(calls.sides).toEqual([PROJECT_ICON_RASTER_SIDE]);
    expect(calls.draws).toEqual([[0, 43, 128, 43]]);
  });

  test("a file whose type the browser left empty is an SVG by its name", async () => {
    const { deps, calls } = fakeDeps();
    const out = await prepareProjectIconFile(file(400, "", "mark.SVG"), deps);
    expect(out.ok && out.type).toBe("image/png");
    expect(calls.toPng).toBe(1);
  });

  test("a small raster image goes as it is, with no canvas", async () => {
    const { deps, calls } = fakeDeps();
    const png = file(2000, "image/png", "a.png");
    const out = await prepareProjectIconFile(png, deps);
    expect(out).toEqual({ ok: true, blob: png, type: "image/png" });
    expect(calls.loaded).toHaveLength(0);
  });

  test("a raster image over the cap is scaled down to the square as a PNG", async () => {
    const { deps, calls } = fakeDeps({ width: 2000, height: 1000 });
    const out = await prepareProjectIconFile(file(PROJECT_ICON_MAX_BYTES + 1, "image/jpeg"), deps);
    expect(out.ok && out.type).toBe("image/png");
    expect(calls.draws).toEqual([[0, 32, 128, 64]]);
  });

  test("a result still over the cap, an undecodable file, a huge SVG, another type and an empty file are refused", async () => {
    const big = new Blob([new Uint8Array(PROJECT_ICON_MAX_BYTES + 1)], { type: "image/png" });
    expect(await prepareProjectIconFile(file(400, "image/svg+xml"), fakeDeps(undefined, big).deps)).toEqual({ ok: false, error: "An icon image must be under 256 KB" });
    const broken: IconFileDeps = { ...fakeDeps().deps, load: async () => { throw new Error("decode"); } };
    expect(await prepareProjectIconFile(file(400, "image/svg+xml"), broken)).toEqual({ ok: false, error: "That image could not be read" });
    expect((await prepareProjectIconFile(file(2 * 1024 * 1024, "image/svg+xml"), fakeDeps().deps)).ok).toBe(false);
    expect((await prepareProjectIconFile(file(100, "application/pdf"), fakeDeps().deps)).ok).toBe(false);
    expect((await prepareProjectIconFile(file(100, "text/html"), fakeDeps().deps)).ok).toBe(false);
    expect((await prepareProjectIconFile(file(0, "image/png"), fakeDeps().deps)).ok).toBe(false);
  });
});
