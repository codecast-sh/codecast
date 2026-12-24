// Guards of the reader that the other files left to chance: each test here went red when its guard was taken out (see the
// mutation list of the change that added it). The caps of numbers a file writes, the part caps, and the edges of the text cap.
// Run: bun test components/deckPreview/__tests__/readGuards.test.ts
import { describe, expect, test } from "bun:test";
import { DECK_MAX_COORD, DECK_MAX_LAYER_SHAPES, DECK_MAX_SHAPE_UNITS, DECK_MAX_SIDE_EVENTS, DECK_MAX_STOPS, DECK_ZIP } from "../limits";
import { SheetFileError } from "../../sheets/xlsxZip";
import { Scanner } from "../../filePreview/xml";
import { openRoot } from "../../filePreview/walk";
import { readXfrm } from "../geometry";
import { parseDeckPreview } from "../parse";
import type { Para, Shape } from "../model";
import { parasWeight } from "../weight";
import { deckOf, layoutOf, para, run, slideOf, sp, table, tc, tr } from "./deckFixture";

const read = async (shapes: string | string[], extra: Partial<Parameters<typeof deckOf>[0]> = {}) => parseDeckPreview(deckOf({ slides: Array.isArray(shapes) ? shapes : [shapes], ...extra }), "a.pptx");
const paras = (s: Shape | undefined): Para[] => (s && s.k === "sp" && s.text ? s.text.paras : []);
const box = (extra: Parameters<typeof sp>[0]) => sp({ box: [0, 0, 1000, 1000], txBox: true, ...extra });

describe("what the deck's own parts may hold", () => {
  test("the presentation part is read within its own budget of tags", async () => {
    const d = await read(box({ paras: para(run("x")) }), { presentationExtra: "<p:foo/>".repeat(DECK_MAX_SIDE_EVENTS + 5_000) });
    expect(d.slides).toHaveLength(1);
    expect(d.cut).toBe(true);
    // The list of slides was read whole before the cut, so no slide is missing.
    expect(d.stopped).toBeUndefined();
    // The same deck with its part within the budget is whole.
    expect((await read(box({ paras: para(run("x")) }), { presentationExtra: "<p:foo/>".repeat(1_000) })).cut).toBe(false);
  });

  test("a presentation part cut inside its list of slides may have lost slides, and says so", async () => {
    const xml = (pad: string) => `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst>${pad}<p:sldId id="256" r:id="rIdS0"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`;
    const cut = await read(box({ paras: para(run("x")) }), { parts: { "ppt/presentation.xml": xml("<p:foo/>".repeat(DECK_MAX_SIDE_EVENTS + 5_000)) } });
    expect(cut.cut).toBe(true);
    expect(cut.stopped).toBe(true);
    const whole = await read(box({ paras: para(run("x")) }), { parts: { "ppt/presentation.xml": xml("<p:foo/>".repeat(10)) } });
    expect(whole.slides).toHaveLength(1);
    expect(whole.stopped).toBeUndefined();
  });

  test("a layout keeps no more shapes than a layer may", async () => {
    const shapes = Array.from({ length: DECK_MAX_LAYER_SHAPES + 100 }, (_, i) => sp({ box: [i, i, 10, 10], fill: '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>', id: 2000 + i })).join("");
    const d = await read(box({ paras: para(run("x")) }), { layout: layoutOf(shapes) });
    const most = Math.max(...d.layers.map((l) => l.length));
    expect(most).toBeLessThanOrEqual(DECK_MAX_LAYER_SHAPES);
    expect(most).toBeGreaterThan(DECK_MAX_LAYER_SHAPES - 5);
    expect(d.cut).toBe(true);
  });

  test("what the parts inflate to together has a cap too: a deck past it is refused as too large", async () => {
    // Three slides of 40 MB each (white space after the root), none past the cap of one part, together past the cap of the deck.
    const slide = 40 * 1024 * 1024;
    expect(slide).toBeLessThan(DECK_ZIP.entryBytes);
    expect(slide * 3).toBeGreaterThan(DECK_ZIP.totalBytes);
    const pad = " ".repeat(slide);
    const parts = Object.fromEntries([0, 1, 2].map((i) => [`ppt/slides/slide${i + 1}.xml`, { body: slideOf(box({ paras: para(run(`slide ${i + 1}`)) })) + pad }]));
    const failed = await parseDeckPreview(deckOf({ slides: ["", "", ""], parts }), "a.pptx").then(() => undefined, (e) => e as SheetFileError);
    expect(failed?.code).toBe("too-large");
  });
});

describe("the numbers a file writes", () => {
  test("a position past the cap is read as the cap", () => {
    const huge = "9".repeat(11);
    const sc = new Scanner(`<a:xfrm xmlns:a="x"><a:off x="${huge}" y="-${huge}"/><a:ext cx="${huge}" cy="1000"/><a:chOff x="${huge}" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm>`, { left: 100 });
    expect(openRoot(sc, "a:xfrm")).toBe(true);
    const got = readXfrm(sc)!;
    expect(got.box.x).toBe(DECK_MAX_COORD);
    expect(got.box.y).toBe(-DECK_MAX_COORD);
    expect(got.box.w).toBe(DECK_MAX_COORD);
    expect(got.ch?.x).toBe(DECK_MAX_COORD);
  });

  test("a gradient keeps no more stops than the cap", async () => {
    const stops = Array.from({ length: DECK_MAX_STOPS + 24 }, (_, i) => `<a:gs pos="${Math.min(100_000, i * 1000)}"><a:srgbClr val="${(i * 4).toString(16).padStart(2, "0")}0000"/></a:gs>`).join("");
    const d = await read(sp({ box: [0, 0, 1000, 1000], fill: `<a:gradFill><a:gsLst>${stops}</a:gsLst><a:lin ang="5400000"/></a:gradFill>` }));
    const fill = (d.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>).fill;
    expect(fill?.k).toBe("grad");
    expect(fill?.k === "grad" ? fill.stops.length : 0).toBe(DECK_MAX_STOPS);
  });

  test("the last level of a list is the ninth: a level past it is read as the ninth, and a ninth the shape spells out is the one it gets", async () => {
    const lvl = (n: number) => para(run(`L${n}`), `<a:pPr lvl="${n}"/>`);
    const d = await read(sp({ box: [0, 0, 1000, 1000], txBox: true, lst: '<a:lvl1pPr marL="111"/><a:lvl9pPr marL="999"/>', paras: lvl(0) + lvl(8) + lvl(99) }));
    const [first, last, far] = paras(d.slides[0].shapes[0]);
    expect(first.marL).toBe(111);
    expect(last.marL).toBe(999);
    expect(far.marL).toBe(999);
  });
});

describe("the edges of the text cap", () => {
  const x = para(run("x"));

  test("a shape's paragraphs stop when the next one cannot fit", async () => {
    // A line of one run of one character weighs 5 units: the cap holds 400 of them.
    const d = await read(box({ paras: x.repeat(DECK_MAX_SHAPE_UNITS / 5 + 50) }));
    const got = paras(d.slides[0].shapes[0]);
    expect(got).toHaveLength(DECK_MAX_SHAPE_UNITS / 5);
    expect(got.every((p) => p.runs.length === 1)).toBe(true);
    expect(d.cut).toBe(true);
  });

  test("what is not text takes room as well: runs that are not text (equations) past the cap are dropped, and no line is kept past it", async () => {
    const equation = "<mc:AlternateContent><mc:Choice Requires=\"a14\"/></mc:AlternateContent>";
    const d = await read(box({ paras: x.repeat(396) + para(equation.repeat(40)) }));
    const got = paras(d.slides[0].shapes[0]);
    const last = got[got.length - 1];
    expect(last.runs.length).toBeGreaterThan(0);
    expect(last.runs.length).toBeLessThan(40);
    expect(parasWeight(got)).toBeLessThanOrEqual(DECK_MAX_SHAPE_UNITS);
    expect(d.cut).toBe(true);
  });

  test("a line break weighs a run and a line, so a paragraph of breaks never goes past the cap", async () => {
    const d = await read(box({ paras: para("<a:br/>".repeat(1_000)) }));
    const got = paras(d.slides[0].shapes[0]);
    expect(parasWeight(got)).toBeLessThanOrEqual(DECK_MAX_SHAPE_UNITS);
    expect(d.cut).toBe(true);
  });
});

describe("what ends a numbered list", () => {
  const auto = (type: string) => `<a:pPr marL="342900" indent="-342900"><a:buAutoNum type="${type}"/></a:pPr>`;

  test("an empty line numbered another way ends the list, and so one numbered the same way does not", async () => {
    const d = await read(box({ paras: para(run("one"), auto("arabicPeriod")) + para(run("two"), auto("arabicPeriod")) + para("", auto("alphaLcPeriod")) + para(run("again"), auto("arabicPeriod")) }));
    expect(paras(d.slides[0].shapes[0]).map((p) => p.bu?.t)).toEqual(["1.", "2.", undefined, "1."]);
  });
});

describe("a cell taken sideways and from above", () => {
  test("lengthens nothing: it is a part of the cell to its left", async () => {
    const d = await read(
      table([0, 0, 200, 300], [100, 100], [
        tr([tc("A1"), tc("B1", 'rowSpan="3"')]),
        tr([tc("A2", 'gridSpan="2"'), tc("B2", 'hMerge="1" vMerge="1"')]),
        tr([tc("A3"), tc("B3", 'vMerge="1"')]),
      ]),
    );
    const t = d.slides[0].shapes[0];
    if (t.k !== "tbl") throw new Error("a table");
    // B2 was taken by A2 too, so only B3 lengthens B1.
    expect(t.rows[0].cells[1].rowSpan).toBe(2);
  });
});
