// A deck is hostile input. Every cost a file chooses is bounded: shapes, text, runs, paragraphs, cells, picture
// uses, nesting, tags, what a master multiplies into the slides that show it, and the numbers themselves.
// Run: bun test components/deckPreview/__tests__/readHostile.test.ts
import { describe, expect, test } from "bun:test";
import { SheetFileError } from "../../sheets/xlsxZip";
import { zipOf } from "../../sheetPreview/__tests__/xlsxFixture";
import { PREVIEW_MAX_TAG_CHARS } from "../../filePreview/limits";
import {
  DECK_MAX_CELLS,
  DECK_MAX_COLS,
  DECK_MAX_DRAWN,
  DECK_MAX_EVENTS,
  DECK_MAX_IMAGE_USES,
  DECK_MAX_IMAGES,
  DECK_MAX_LAYER_SHAPES,
  DECK_MAX_PARA_RUNS,
  DECK_MAX_ROWS,
  DECK_MAX_RUN_CHARS,
  DECK_MAX_SHAPE_PARAS,
  DECK_MAX_SHAPES,
  DECK_MAX_SIDE_EVENTS,
  DECK_MAX_SLIDE_EVENTS,
  DECK_MAX_SLIDES,
  DECK_ZIP,
} from "../limits";
import { parseDeckPreview } from "../parse";
import { slideWeight } from "../weight";
import type { DeckPreviewData, Shape } from "../model";
import { deckOf, imageRel, layoutOf, masterOf, para, pic, pngOf, run, sp, table, tc, title, tr, xfrm, NS } from "./deckFixture";

const read = async (shapes: string | string[], extra: Partial<Parameters<typeof deckOf>[0]> = {}) => parseDeckPreview(deckOf({ slides: Array.isArray(shapes) ? shapes : [shapes], ...extra }), "a.pptx");
const rect = (i = 0) => sp({ box: [i, i, 10, 10], fill: '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>', id: 1000 + i });
const failure = async (bytes: Uint8Array, name = "a.pptx") => parseDeckPreview(bytes, name).then(() => undefined, (e) => e as SheetFileError);

/** Every number in the model, so a test can say none is NaN or infinite. */
function numbers(v: unknown, out: number[] = []): number[] {
  if (typeof v === "number") out.push(v);
  else if (Array.isArray(v)) for (const x of v) numbers(x, out);
  else if (v && typeof v === "object" && !(v instanceof Uint8Array)) for (const x of Object.values(v)) numbers(x, out);
  return out;
}

describe("what one slide may keep", () => {
  test("shapes stop at a whole shape, and the deck says so", async () => {
    const d = await read(Array.from({ length: DECK_MAX_SHAPES + 100 }, (_, i) => rect(i)).join(""));
    expect(d.slides[0].shapes).toHaveLength(DECK_MAX_SHAPES);
    expect(d.cut).toBe(true);
    expect(d.slides[0].shapes.every((s) => s.k === "sp" && s.fill)).toBe(true);
  });

  test("the children of a group count as shapes", async () => {
    const inner = Array.from({ length: DECK_MAX_SHAPES + 50 }, (_, i) => rect(i)).join("");
    const d = await read(`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="g"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>${xfrm(0, 0, 100, 100)}</p:grpSpPr>${inner}</p:grpSp>`);
    expect(d.slides[0].shapes.length).toBeLessThanOrEqual(DECK_MAX_SHAPES);
    expect(d.cut).toBe(true);
  });

  test("a run of text is cut before it is unescaped, so a few bytes cannot spell a great many characters", async () => {
    const start = performance.now();
    const d = await read(sp({ txBox: true, box: [0, 0, 1, 1], paras: para(run("&lt;".repeat(2_000_000))) }));
    const text = (d.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>).text!.paras[0].runs[0].t;
    expect(text.length).toBeLessThanOrEqual(DECK_MAX_RUN_CHARS);
    expect(text).toBe("<".repeat(text.length));
    expect(d.cut).toBe(true);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  test("the runs of a paragraph and the paragraphs of a shape are capped", async () => {
    const runs = Array.from({ length: DECK_MAX_PARA_RUNS + 200 }, (_, i) => run("x", i % 2 ? 'b="1"' : "")).join("");
    const d = await read(sp({ txBox: true, box: [0, 0, 1, 1], paras: para(runs) }));
    expect((d.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>).text!.paras[0].runs).toHaveLength(DECK_MAX_PARA_RUNS);
    expect(d.cut).toBe(true);
    const many = await read(sp({ txBox: true, box: [0, 0, 1, 1], paras: "<a:p/>".repeat(DECK_MAX_SHAPE_PARAS - 1) + para(run("p")) + "<a:p/>".repeat(50) }));
    expect((many.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>).text!.paras).toHaveLength(DECK_MAX_SHAPE_PARAS);
    expect(many.cut).toBe(true);
  });

  test("a table keeps the columns, rows and cells that fit", async () => {
    const wide = await read(table([0, 0, 100, 100], Array.from({ length: DECK_MAX_COLS + 20 }, () => 10), [tr(Array.from({ length: DECK_MAX_COLS + 20 }, () => tc("c")))]));
    const t = wide.slides[0].shapes[0];
    expect(t.k === "tbl" && t.cols.length).toBe(DECK_MAX_COLS);
    expect(t.k === "tbl" && t.rows[0].cells.length).toBe(DECK_MAX_COLS);
    expect(wide.cut).toBe(true);
    const tall = await read(table([0, 0, 100, 100], [10], Array.from({ length: DECK_MAX_ROWS + 20 }, () => tr([tc("c")]))));
    expect(tall.slides[0].shapes[0].k === "tbl" && tall.slides[0].shapes[0].rows.length).toBe(DECK_MAX_ROWS);
  });

  test("the cells of a deck are capped across all of its tables, and the table that ran out keeps the rows it finished", async () => {
    // One table to a slide, so it is the cell budget that runs out and not a slide's tags.
    const one = table([0, 0, 100, 100], Array.from({ length: 60 }, () => 10), Array.from({ length: 100 }, () => tr(Array.from({ length: 60 }, () => tc("c")))));
    const d = await read(Array.from({ length: Math.ceil(DECK_MAX_CELLS / 6000) + 2 }, () => one));
    const cells = d.slides.flatMap((s) => s.shapes).reduce((n, s) => n + (s.k === "tbl" ? s.rows.reduce((m, r) => m + r.cells.length, 0) : 0), 0);
    expect(cells).toBeLessThanOrEqual(DECK_MAX_CELLS);
    expect(cells).toBeGreaterThan(DECK_MAX_CELLS - 6000);
    expect(d.cut).toBe(true);
  });

  test("a picture used ten thousand times is one picture, and each use past the cap is a mark", async () => {
    const rels = imageRel("rIdA", "../media/a.png");
    const per = DECK_MAX_SHAPES;
    const slides = Array.from({ length: Math.ceil((DECK_MAX_IMAGE_USES + 1500) / per) }, () => Array.from({ length: per }, () => pic("rIdA", [0, 0, 1, 1])).join(""));
    const d = await parseDeckPreview(deckOf({ slides, slideRels: Object.fromEntries(slides.map((_, i) => [i, rels])), parts: { "ppt/media/a.png": pngOf(4, 4) } }), "a.pptx");
    const all = d.slides.flatMap((s) => s.shapes);
    expect(d.images).toHaveLength(1);
    expect(all.filter((s) => s.k === "pic")).toHaveLength(DECK_MAX_IMAGE_USES);
    expect(all.some((s) => s.k === "ph" && s.what === "image")).toBe(true);
    expect(d.cut).toBe(true);
  });

  test("more distinct pictures than are kept leave the rest as marks", async () => {
    const n = DECK_MAX_IMAGES + 10;
    const rels = Array.from({ length: n }, (_, i) => imageRel(`rId${i}`, `../media/${i}.png`)).join("");
    const parts = Object.fromEntries(Array.from({ length: n }, (_, i) => [`ppt/media/${i}.png`, pngOf(i + 1, 1)]));
    const d = await read(Array.from({ length: n }, (_, i) => pic(`rId${i}`, [0, 0, 1, 1])).join(""), { slideRels: { 0: rels }, parts });
    expect(d.images).toHaveLength(DECK_MAX_IMAGES);
    expect(d.slides[0].shapes.filter((s) => s.k === "ph")).toHaveLength(10);
  });
});

describe("what a master multiplies", () => {
  test("a master shape is drawn once for every slide that shows it, and the draws are counted: the deck stops at a whole slide", async () => {
    // Each shape of the master has a little text, so a slide shows about 1,600 units of it (the master's text is capped at 1,000).
    const master = masterOf(Array.from({ length: DECK_MAX_LAYER_SHAPES }, (_, i) => sp({ box: [i, i, 10, 10], id: 1000 + i, paras: para(run("x")) })).join(""));
    const d = await read(Array.from({ length: DECK_MAX_SLIDES }, () => title("x")), { master });
    const drawn = d.slides.reduce((n, s) => n + slideWeight(s, d.layers), 0);
    expect(d.slides.length).toBeLessThan(DECK_MAX_SLIDES);
    expect(drawn).toBeLessThanOrEqual(DECK_MAX_DRAWN);
    expect(d.cut).toBe(true);
    expect(d.stopped).toBe(true);
    // Every slide that is kept shows its master whole.
    expect(d.slides.every((s) => s.layers.length === 1)).toBe(true);
    expect(d.layers).toHaveLength(1);
    // The master's text is cut at its cap, and a shape left with nothing to draw is not kept.
    expect(d.layers[0].length).toBeGreaterThan(150);
  });

  test("a master with more shapes than a layer may hold keeps the first of them", async () => {
    const d = await read(title("x"), { master: masterOf(Array.from({ length: DECK_MAX_LAYER_SHAPES + 100 }, (_, i) => rect(i)).join("")) });
    // The master's two placeholders spend the same budget, and a placeholder is not kept.
    expect(d.layers[0].length).toBeLessThanOrEqual(DECK_MAX_LAYER_SHAPES);
    expect(d.layers[0].length).toBeGreaterThan(DECK_MAX_LAYER_SHAPES - 5);
    expect(d.cut).toBe(true);
  });

  test("a deck has at most so many slides", async () => {
    const d = await read(Array.from({ length: DECK_MAX_SLIDES + 20 }, () => "<p:sp/>"));
    expect(d.slides).toHaveLength(DECK_MAX_SLIDES);
    expect(d.cut).toBe(true);
    expect(d.stopped).toBe(true);
  });
});

describe("tags, nesting and loops", () => {
  test("a slide of millions of tags is cut at its own budget, and the next slide is read whole", async () => {
    const d = await read(["<p:foo/>".repeat(DECK_MAX_SLIDE_EVENTS + 5_000), title("after")]);
    expect(d.slides).toHaveLength(2);
    expect(d.slides[1].title).toBe("after");
    expect(d.cut).toBe(true);
  });

  test("the tags of the whole deck are capped too: slides each within their budget stop when together they are past the deck's", async () => {
    const per = DECK_MAX_SLIDE_EVENTS - 2_000;
    const slides = Math.ceil(DECK_MAX_EVENTS / per) + 2;
    const d = await read([...Array.from({ length: slides }, () => "<x/>".repeat(per)), title("after")]);
    expect(d.slides.length).toBeLessThan(slides);
    expect(d.slides.some((s) => s.title === "after")).toBe(false);
    expect(d.cut).toBe(true);
  }, 60_000);

  test("a master of millions of tags costs the deck its looks, not its slides", async () => {
    const d = await read([title("one"), title("two")], { master: masterOf("<p:foo/>".repeat(DECK_MAX_SIDE_EVENTS + 5_000)) });
    expect(d.slides.map((s) => s.title)).toEqual(["one", "two"]);
    expect(d.cut).toBe(true);
  });

  test("groups a hundred thousand deep are stepped over, not followed", async () => {
    const n = 100_000;
    const start = performance.now();
    const d = await read(`<p:grpSp>`.repeat(n) + `</p:grpSp>`.repeat(n) + rect(7));
    expect(d.slides[0].shapes.map((s) => s.x)).toEqual([7]);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  test("alternate content a thousand deep is read to a depth and no deeper", async () => {
    const d = await read(`<mc:AlternateContent><mc:Fallback>`.repeat(1000) + rect(3) + `</mc:Fallback></mc:AlternateContent>`.repeat(1000));
    expect(d.slides[0].shapes).toHaveLength(0);
  });

  test("a tag past the longest a reader accepts is damage in that slide, not in the deck", async () => {
    const d = await read(["<p:sp x=\"" + "a".repeat(PREVIEW_MAX_TAG_CHARS + 10) + "\"/>", title("fine")]);
    expect(d.slides[1].title).toBe("fine");
    expect(d.cut).toBe(true);
  });

  test("relationships that point at each other end", async () => {
    const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const bytes = deckOf({
      slides: [title("x")],
      slideRels: { 0: `<Relationship Id="rIdX" Type="${REL}/slideLayout" Target="../slides/slide1.xml"/>` },
      parts: {
        "ppt/slideLayouts/_rels/slideLayout1.xml.rels": `<Relationships><Relationship Id="rId1" Type="${REL}/slideMaster" Target="slideLayout1.xml"/></Relationships>`,
        "ppt/slideMasters/_rels/slideMaster1.xml.rels": `<Relationships><Relationship Id="rId9" Type="${REL}/theme" Target="slideMaster1.xml"/></Relationships>`,
      },
    });
    const d = await parseDeckPreview(bytes, "a.pptx");
    expect(d.slides).toHaveLength(1);
  });
});

describe("numbers", () => {
  test("a position, a size, a turn, a size of text or a scale that is not a number, or is absurd, is clamped", async () => {
    const odd = (box: string) => `<p:sp><p:nvSpPr><p:cNvPr id="9" name="o"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm rot="notanumber">${box}</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill><a:ln w="999999999999"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></p:spPr><p:txBody><a:bodyPr lIns="-5" tIns="x"><a:normAutofit fontScale="0" lnSpcReduction="99999999"/></a:bodyPr><a:lstStyle/>${para(run("t", 'sz="999999999"'), '<a:pPr marL="9999999999999" indent="NaN"><a:lnSpc><a:spcPct val="-1"/></a:lnSpc><a:spcBef><a:spcPts val="99999999999"/></a:spcBef></a:pPr>')}</p:txBody></p:sp>`;
    const d = await read(odd('<a:off x="abc" y="-99999999999999"/><a:ext cx="-5" cy="99999999999999999999"/>') + odd('<a:off x="1e999" y="Infinity"/><a:ext cx="NaN" cy="1"/>'));
    expect(numbers(d).every(Number.isFinite)).toBe(true);
    const s = d.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>;
    expect(s.w).toBeGreaterThanOrEqual(0);
    expect(s.ln!.w).toBeLessThanOrEqual(2_000_000);
    expect(s.text!.paras[0].runs[0].sz ?? s.text!.paras[0].sz).toBeLessThanOrEqual(1000);
  });

  test("a gradient with a million stops keeps a few, in order", async () => {
    const stops = Array.from({ length: 5_000 }, (_, i) => `<a:gs pos="${i * 10}"><a:srgbClr val="FF0000"/></a:gs>`).join("");
    const d = await read(sp({ box: [0, 0, 1, 1], fill: `<a:gradFill><a:gsLst>${stops}</a:gsLst><a:lin ang="0"/></a:gradFill>` }));
    const f = (d.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>).fill!;
    expect(f.k === "grad" && f.stops.length).toBeLessThanOrEqual(16);
  });
});

describe("files that are not decks", () => {
  const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  const utf16 = (s: string) => Uint8Array.from([...s].flatMap((c) => [c.charCodeAt(0), 0]));
  test("a protected deck says so, an old .ppt (renamed or not) cannot be read, and anything else is not a deck", async () => {
    const protectedDeck = Uint8Array.from([...OLE, ...new Array(400).fill(0), ...utf16("EncryptedPackage"), ...new Array(50).fill(0)]);
    expect((await failure(protectedDeck))?.code).toBe("encrypted");
    const oldPpt = Uint8Array.from([...OLE, ...new Array(400).fill(0), ...utf16("PowerPoint Document")]);
    expect((await failure(oldPpt))?.code).toBe("invalid");
    expect((await failure(deckOf({ slides: [title("x")] }), "old.ppt"))?.code).toBe("invalid");
    expect((await failure(new TextEncoder().encode("not a zip at all")))?.code).toBe("invalid");
    expect((await failure(zipOf({ "hello.txt": "hi" })))?.code).toBe("invalid");
    expect((await failure(zipOf({ "_rels/.rels": "<Relationships/>", "ppt/presentation.xml": "<nonsense" })))?.code).toBe("invalid");
  });

  test("a zip that claims more than it may inflate to is refused before a byte inflates, and so is one with too many parts", async () => {
    const lying = zipOf({ "_rels/.rels": "<Relationships><Relationship Id=\"r\" Type=\"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument\" Target=\"ppt/presentation.xml\"/></Relationships>", "ppt/presentation.xml": { body: "<p:presentation/>", claimedSize: DECK_ZIP.entryBytes + 1 } });
    expect((await failure(lying))?.code).toBe("too-large");
    const parts = Object.fromEntries(Array.from({ length: DECK_ZIP.entries + 5 }, (_, i) => [`p${i}`, "x"]));
    expect((await failure(zipOf(parts)))?.code).toBe("too-large");
  });

  test("a deck with no slides is empty, not damaged", async () => {
    const d = await parseDeckPreview(deckOf({ slides: [] }), "a.pptx");
    expect(d.slides).toEqual([]);
    expect(d.cut).toBe(false);
  });
});

describe("time", () => {
  /** The least of a few runs, so a busy machine does not make a linear read look worse. */
  const best = async (f: () => Promise<unknown>) => {
    let least = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      await f();
      least = Math.min(least, performance.now() - t);
    }
    return least;
  };

  test("a master with no color map, padded, reads in time proportional to its size", async () => {
    const make = (n: number) => deckOf({ slides: [title("x")], master: masterOf("").replace("<p:clrMap ", "<p:nomap ").replace("<p:txStyles>", `<!--${"<p:clrMap ".repeat(n)}--><p:txStyles>`) });
    const small = make(120_000);
    const big = make(480_000);
    const a = await best(() => parseDeckPreview(small, "a.pptx"));
    const b = await best(() => parseDeckPreview(big, "a.pptx"));
    // Four times the input: a linear read is about four times, a quadratic one sixteen.
    expect(b).toBeLessThan(Math.max(a * 9, 150));
  });

  test("text with many entities and runs of spaces reads in time proportional to its size", async () => {
    const make = (n: number) => deckOf({ slides: [sp({ txBox: true, box: [0, 0, 1, 1], paras: para(run(`${"&amp; ".repeat(n)}`)) })] });
    const a = await best(() => parseDeckPreview(make(10_000), "a.pptx"));
    const b = await best(() => parseDeckPreview(make(40_000), "a.pptx"));
    expect(b).toBeLessThan(Math.max(a * 9, 150));
  });
});

void layoutOf;
void NS;
type _Unused = DeckPreviewData;
