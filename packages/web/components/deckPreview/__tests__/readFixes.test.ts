// What the reader gets right about a shape's own look and a slide's own settings: the color a shape's style gives its text,
// a slide's own color map, a hidden group, the cells a table merges, a layout read once for all its slides, the numbers of
// a list with an empty line in it, and text that runs top to bottom.
// Run: bun test components/deckPreview/__tests__/readFixes.test.ts
import { describe, expect, test } from "bun:test";
import { parseDeckPreview } from "../parse";
import type { Cell, Para, Shape } from "../model";
import { deckOf, grp, layoutOf, masterOf, para, run, sp, table, tc, title, tr } from "./deckFixture";
import { DECK_MAX_LAYER_VARIANTS } from "../limits";

const read = async (shapes: string | string[], extra: Partial<Parameters<typeof deckOf>[0]> = {}) => parseDeckPreview(deckOf({ slides: Array.isArray(shapes) ? shapes : [shapes], ...extra }), "a.pptx");
const paras = (s: Shape | undefined): Para[] => (s && s.k === "sp" && s.text ? s.text.paras : []);
const level = (n: number) => `<a:lvl${n}pPr marL="${(n - 1) * 457_200}" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:defRPr sz="1800" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl${n}pPr>`;
/** What PowerPoint writes in presentation.xml: the same text color, tx1, for every level. */
const DEFAULT_TEXT = `<p:defaultTextStyle><a:defPPr><a:defRPr lang="en-US"/></a:defPPr>${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(level).join("")}</p:defaultTextStyle>`;
const styleOf = (font: string) => `<p:style><a:lnRef idx="2"><a:schemeClr val="accent1"><a:shade val="50000"/></a:schemeClr></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="${font}"/></a:fontRef></p:style>`;
const red = '<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>';

describe("the color a shape's style gives its text", () => {
  const shape = (o: Parameters<typeof sp>[0] = {}) => sp({ box: [0, 0, 1000, 1000], geom: "rect", fill: '<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>', style: styleOf("lt1"), paras: para(run("White")), ...o });

  test("text with no color of its own takes the color of the shape's font reference, over the presentation's default text color", async () => {
    const d = await read(shape(), { presentationExtra: DEFAULT_TEXT });
    expect(paras(d.slides[0].shapes[0])[0].c).toBe("#ffffff");
    // A shape with no style still takes the default.
    const plain = await read(shape({ style: "" }), { presentationExtra: DEFAULT_TEXT });
    expect(paras(plain.slides[0].shapes[0])[0].c).toBe("#000000");
  });

  test("the shape's own list style, the paragraph's and the run's own color are all stronger than its style", async () => {
    const lst = await read(shape({ lst: `<a:lvl1pPr><a:defRPr>${red}</a:defRPr></a:lvl1pPr>` }), { presentationExtra: DEFAULT_TEXT });
    expect(paras(lst.slides[0].shapes[0])[0].c).toBe("#ff0000");
    const own = await read(shape({ paras: para(run("Own", `<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>`)) }), { presentationExtra: DEFAULT_TEXT });
    const p = paras(own.slides[0].shapes[0])[0];
    expect(p.c).toBe("#ffffff");
    expect(p.runs[0].c).toBe("#00ff00");
  });

  test("the master's style for a placeholder is stronger than the shape's style, and the style is stronger than the presentation's default", async () => {
    const ph = await read(sp({ ph: 'type="title"', style: styleOf("lt1"), paras: para(run("T")) }), { presentationExtra: DEFAULT_TEXT });
    expect(paras(ph.slides[0].shapes[0])[0].c).toBe("#000000");
  });

  test("a table cell takes the table style's color, not the shape's", async () => {
    const d = await read(table([0, 0, 100, 100], [100], [tr([tc("c")])], '<a:tblPr/>'), { presentationExtra: DEFAULT_TEXT });
    const t = d.slides[0].shapes[0];
    expect(t.k === "tbl" && t.rows[0].cells[0].paras[0].c).toBe("#000000");
  });
});

describe("a slide's own color map", () => {
  test("a slide that overrides the map takes its background and its text colors through its own", async () => {
    const tail = '<p:clrMapOvr><a:overrideClrMapping bg1="dk1" tx1="lt1" bg2="dk2" tx2="lt2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:clrMapOvr>';
    const text = sp({ box: [0, 0, 1000, 1000], txBox: true, paras: para(run("Light on dark")) });
    const d = await read([text, text], { tails: { 0: tail, 1: "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>" }, presentationExtra: DEFAULT_TEXT });
    // The layout's map is the base: bg1 is the light color, tx1 the dark one, until the slide says otherwise.
    expect(d.slides[0].bg).toEqual({ k: "solid", c: "#000000" });
    expect(paras(d.slides[0].shapes[0])[0].c).toBe("#ffffff");
    expect(d.slides[1].bg).toEqual({ k: "solid", c: "#ffffff" });
    expect(paras(d.slides[1].shapes[0])[0].c).toBe("#000000");
  });

  test("a slide that overrides only some of the map keeps the layout's for the rest", async () => {
    const tail = '<p:clrMapOvr><a:overrideClrMapping tx1="lt1"/></p:clrMapOvr>';
    const d = await read(sp({ box: [0, 0, 1000, 1000], txBox: true, paras: para(run("x")) }), { tails: { 0: tail }, presentationExtra: DEFAULT_TEXT });
    expect(d.slides[0].bg).toEqual({ k: "solid", c: "#ffffff" });
    expect(paras(d.slides[0].shapes[0])[0].c).toBe("#ffffff");
  });
});

describe("a slide's color map reaches the shapes it shows of its master and its layout", () => {
  const dark = '<p:clrMapOvr><a:overrideClrMapping bg1="dk1" tx1="lt1" bg2="dk2" tx2="lt2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:clrMapOvr>';
  const same = "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>";
  const note = (name: string) => sp({ name, box: [0, 0, 1000, 1000], txBox: true, paras: para(run(name)) });
  const colorsOf = (d: Awaited<ReturnType<typeof read>>, at: number) => d.slides[at].layers.map((l) => paras(d.layers[l][0])[0].c);

  test("text of the master and the layout is light on a slide whose map turns tx1 to the light color, and stays dark on the others", async () => {
    const d = await read(["", "", ""], { master: masterOf(note("M")), layout: layoutOf(note("L")), tails: { 0: dark, 1: same }, presentationExtra: DEFAULT_TEXT });
    expect(colorsOf(d, 0)).toEqual(["#ffffff", "#ffffff"]);
    expect(colorsOf(d, 1)).toEqual(["#000000", "#000000"]);
    expect(colorsOf(d, 2)).toEqual(["#000000", "#000000"]);
  });

  test("a pair of a layer and a map is read once: slides with the same map share the layer, and slides without an override share the first", async () => {
    const d = await read(["", "", "", ""], { master: masterOf(note("M")), layout: layoutOf(note("L")), tails: { 0: dark, 1: same, 3: dark }, presentationExtra: DEFAULT_TEXT });
    expect(d.slides[0].layers).toEqual(d.slides[3].layers);
    expect(d.slides[1].layers).toEqual(d.slides[2].layers);
    expect(d.slides[0].layers).not.toEqual(d.slides[1].layers);
    expect(d.layers).toHaveLength(4);
  });

  test("a deck whose slides each have a map of their own reads the layers again for no more than the variants it may have", async () => {
    const map = (i: number) => `<p:clrMapOvr><a:overrideClrMapping accent1="accent${(i % 6) + 1}" accent2="accent${(Math.floor(i / 6) % 6) + 1}" accent3="accent${(Math.floor(i / 36) % 6) + 1}"/></p:clrMapOvr>`;
    const n = 100;
    const d = await read(Array.from({ length: n }, () => ""), { master: masterOf(note("M")), layout: layoutOf(note("L")), tails: Object.fromEntries(Array.from({ length: n }, (_, i) => [i, map(i)])), presentationExtra: DEFAULT_TEXT });
    expect(d.slides).toHaveLength(n);
    expect(d.layers.length).toBeLessThanOrEqual(2 + 2 * DECK_MAX_LAYER_VARIANTS);
    expect(d.layers.length).toBeGreaterThan(2);
    expect(d.slides.every((s) => s.layers.length === 2)).toBe(true);
  });

  test("text with a color nowhere is the slide's tx1 through its own map, not black", async () => {
    const text = sp({ box: [0, 0, 1000, 1000], txBox: true, paras: para(run("x")) });
    const d = await read([text, text], { tails: { 0: dark } });
    expect(paras(d.slides[0].shapes[0])[0].c).toBe("#ffffff");
    expect(paras(d.slides[1].shapes[0])[0].c).toBe("#000000");
  });
});

describe("levels of a list", () => {
  test("a level past the last the file may have is read as the last, and a level the file spells out is read as it is", async () => {
    const lvl = (n: number) => para(run(`L${n}`), `<a:pPr lvl="${n}"/>`);
    const d = await read(sp({ ph: 'idx="1"', paras: lvl(0) + lvl(2) + lvl(8) + lvl(99) }));
    const [first, third, last, far] = paras(d.slides[0].shapes[0]);
    expect(third.sz).toBe(20);
    expect(third.marL).not.toBe(first.marL);
    expect(far.sz).toBe(last.sz);
    expect(far.marL).toBe(last.marL);
  });
});

describe("a hidden group", () => {
  test("a group that is hidden is not drawn and nothing in it is, and a visible group is", async () => {
    const inner = sp({ box: [10, 10, 100, 100], geom: "rect", fill: red, paras: para(run("inside")) });
    const hidden = grp([0, 0, 1000, 1000], [0, 0, 1000, 1000], inner).replace('name="Group"', 'name="Group" hidden="1"');
    const d = await read(hidden + grp([0, 0, 1000, 1000], [0, 0, 1000, 1000], inner));
    expect(d.slides[0].shapes).toHaveLength(1);
    const nested = await read(grp([0, 0, 1000, 1000], [0, 0, 1000, 1000], hidden + inner));
    expect(nested.slides[0].shapes).toHaveLength(1);
  });
});

describe("the cells a table merges", () => {
  const cells = (d: Awaited<ReturnType<typeof read>>) => (d.slides[0].shapes[0] as Extract<Shape, { k: "tbl" }>).rows.map((r) => r.cells);
  const text = (c: Cell) => c.paras[0]?.runs[0]?.t;

  test("a vertical merge in one column and then a 2 by 2 merge across two columns keep their own spans", async () => {
    const d = await read(
      table([0, 0, 300, 400], [100, 100, 100], [
        tr([tc("A1"), tc("B1", 'rowSpan="2"'), tc("C1")]),
        tr([tc("A2"), tc("B2", 'vMerge="1"'), tc("C2")]),
        tr([tc("A3", 'gridSpan="2" rowSpan="2"'), tc("B3", 'hMerge="1"'), tc("C3")]),
        tr([tc("A4", 'gridSpan="2" vMerge="1"'), tc("B4", 'hMerge="1" vMerge="1"'), tc("C4")]),
      ]),
    );
    const rows = cells(d);
    expect(rows.map((r) => r.map(text))).toEqual([["A1", "B1", "C1"], ["A2", "C2"], ["A3", "C3"], ["C4"]]);
    expect(rows[0][1].rowSpan).toBe(2);
    expect(rows[2][0]).toMatchObject({ span: 2, rowSpan: 2 });
  });

  test("a cell merged sideways ends the vertical span that came down its column", async () => {
    const d = await read(
      table([0, 0, 200, 300], [100, 100], [
        tr([tc("A1"), tc("B1", 'rowSpan="3"')]),
        tr([tc("A2", 'gridSpan="2"'), tc("B2", 'hMerge="1"')]),
        tr([tc("A3"), tc("B3", 'vMerge="1"')]),
      ]),
    );
    const rows = cells(d);
    // Row 2's second cell was taken by the first, so the span that began above it does not reach row 3.
    expect(rows[0][1].rowSpan).toBe(1);
  });
});

describe("a layout is read once for all its slides", () => {
  test("slides that share a layout do not read its relationships again: a hundred slides over a layout with a hundred thousand tags are read whole", async () => {
    // Read for each slide, those tags would be ten million of the deck's six million.
    const filler = Array.from({ length: 100_000 }, (_, i) => `<Relationship Id="rIdX${i}" Type="http://x/y" Target="z"/>`).join("");
    const rels = `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>${filler}</Relationships>`;
    const n = 100;
    const d = await parseDeckPreview(deckOf({ slides: Array.from({ length: n }, () => title("t")), parts: { "ppt/slideLayouts/_rels/slideLayout1.xml.rels": rels } }), "a.pptx");
    expect(d.slides).toHaveLength(n);
    expect(d.slides.every((s) => s.layers.length > 0 || s.shapes.length > 0)).toBe(true);
    expect(d.cut).toBe(false);
  });
});

describe("numbering across an empty line", () => {
  const num = (text: string, extra = '<a:pPr marL="342900" indent="-342900"><a:buFont typeface="+mj-lt"/><a:buAutoNum type="arabicPeriod"/></a:pPr>') => para(text ? run(text) : "", extra);
  const labels = (d: Awaited<ReturnType<typeof read>>) => paras(d.slides[0].shapes[0]).map((p) => p.bu?.t);

  test("an empty line that is numbered the same way shows no number, does not count and does not restart the list", async () => {
    const d = await read(sp({ box: [0, 0, 1000, 1000], txBox: true, paras: num("one") + num("") + num("two") + num("three") }));
    expect(labels(d)).toEqual(["1.", undefined, "2.", "3."]);
  });

  test("an empty line that is not numbered still restarts the list", async () => {
    const d = await read(sp({ box: [0, 0, 1000, 1000], txBox: true, paras: num("one") + num("two") + num("", "<a:pPr><a:buNone/></a:pPr>") + num("again") }));
    expect(labels(d)).toEqual(["1.", "2.", undefined, "1."]);
  });
});

describe("text that runs top to bottom", () => {
  const vert = async (v: string) => (await read(sp({ box: [0, 0, 1000, 1000], txBox: true, body: v ? `vert="${v}"` : "", paras: para(run("v")) }))).slides[0].shapes[0];
  const turn = (s: Shape) => (s.k === "sp" ? s.text?.vert : undefined);

  test("vert and vert270 turn everything on its side, and eaVert, mongolianVert and wordArtVert (which the page draws as eaVert) keep East Asian text upright; horizontal text and the rest are not vertical", async () => {
    expect(turn((await vert("vert"))!)).toBe(90);
    expect(turn((await vert("vert270"))!)).toBe(270);
    for (const v of ["eaVert", "mongolianVert", "wordArtVert"]) expect(turn((await vert(v))!)).toBe("ea");
    expect(turn((await vert("horz"))!)).toBeUndefined();
    expect(turn((await vert(""))!)).toBeUndefined();
    expect(turn((await vert("wordArtVertRtl"))!)).toBeUndefined();
  });

  test("a placeholder takes the direction of its layout's, and its own wins", async () => {
    const layout = layoutOf().replace('<p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>', '<p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr vert="vert270"/>');
    const d = await read(sp({ ph: 'idx="1"', paras: para(run("a")) }) + sp({ ph: 'idx="1"', body: 'vert="horz"', paras: para(run("b")) }), { layout });
    expect(turn(d.slides[0].shapes[0])).toBe(270);
    expect(turn(d.slides[0].shapes[1])).toBeUndefined();
  });
});
