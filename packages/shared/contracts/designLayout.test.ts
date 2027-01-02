import { describe, expect, test } from "bun:test";
import { designLayout, SCROLLED_PICTURE, swipePicture } from "./designLayout";

const PHONE = 390 / 844, WIDE = 1280 / 800;
const versions = { gap: 20, under: 60, even: true, minCell: 170 };

describe("how large a design card draws its pictures", () => {
  test("three phone versions stand side by side with their answers inside the pane", () => {
    const { columns, picture } = designLayout({ ...versions, ratios: [PHONE, PHONE, PHONE], width: 920, height: 480 });
    expect([columns, picture]).toEqual([3, 420]);
  });
  test("two wide versions: the width is what limits them", () => {
    const { columns, picture } = designLayout({ ...versions, ratios: [WIDE, WIDE], width: 1000, height: 900 });
    expect([columns, picture]).toEqual([2, Math.floor(490 / WIDE)]);
  });
  test("four wide versions take the rows that draw them largest", () => {
    expect(designLayout({ ...versions, ratios: [WIDE, WIDE, WIDE, WIDE], width: 1000, height: 900 }).columns).toBe(2);
  });
  test("a version's further pictures push the next row down, and its answers still fit", () => {
    const space = { gap: 20, under: 58, between: 76, even: true, minCell: 170, ratios: [WIDE, WIDE, WIDE, WIDE], width: 900, height: 600 };
    const { columns, picture } = designLayout(space);
    expect(columns).toBe(2);
    // Two rows of picture and answer, and what stands between them.
    expect(2 * (picture + space.under) + space.gap + space.between).toBeLessThanOrEqual(space.height);
  });
  test("versions never stand so close that an answer cannot be read", () => {
    expect(designLayout({ ...versions, ratios: Array(6).fill(PHONE), width: 700, height: 500 }).columns).toBe(3);
  });
  test("one design's wide and phone screens share a height and a line", () => {
    const { picture } = designLayout({ ratios: [WIDE, PHONE], width: 1000, height: 400, gap: 20, under: 0, even: false });
    expect(picture).toBe(400);
    expect(designLayout({ ratios: [WIDE, PHONE], width: 600, height: 400, gap: 20, under: 0, even: false }).picture).toBe(Math.floor(580 / (WIDE + PHONE)));
  });
  test("a pane too short scrolls with pictures a person can judge, and a phone's screen stays a phone's size", () => {
    expect(designLayout({ ...versions, ratios: [PHONE], width: 900, height: 90 }).picture).toBe(SCROLLED_PICTURE);
    expect(designLayout({ ...versions, ratios: [PHONE], width: 900, height: 3000 }).picture).toBe(Math.floor(430 / PHONE));
  });
});

describe("how large they are where they swipe", () => {
  test("a version takes the height left over its answer", () => {
    expect(swipePicture({ ratios: [PHONE, PHONE], width: 270, height: 560, under: 60 })).toBe(500);
  });
  test("a phone's screen after a wide one stays readable", () => {
    expect(Math.round(swipePicture({ ratios: [WIDE, PHONE], width: 266, height: 560, under: 0 }) * PHONE)).toBe(200);
  });
  test("wide screens take no more height than their width gives them", () => {
    expect(swipePicture({ ratios: [WIDE, WIDE], width: 266, height: 560, under: 0 })).toBe(Math.floor(266 / WIDE));
  });
});
