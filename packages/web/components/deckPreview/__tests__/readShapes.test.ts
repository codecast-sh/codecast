// Shapes: where they sit, groups flattened into the slide's coordinates, connectors, pictures and their crops,
// tables with spans, what becomes a placeholder mark, alternate content, backgrounds, hidden things, notes.
// Run: bun test components/deckPreview/__tests__/readShapes.test.ts
import { describe, expect, test } from "bun:test";
import { zipOf } from "../../sheetPreview/__tests__/xlsxFixture";
import { parseDeckPreview } from "../parse";
import type { Shape } from "../model";
import { bodyOf, deckOf, frameOf, grp, gifOf, imageRel, jpegOf, layoutOf, masterOf, para, pic, pngOf, run, scheme, solid, sp, table, tc, title, tr, webpOf, xfrm } from "./deckFixture";

const read = async (shapes: string | string[], extra: Partial<Parameters<typeof deckOf>[0]> = {}) => parseDeckPreview(deckOf({ slides: Array.isArray(shapes) ? shapes : [shapes], ...extra }), "a.pptx");
const box = (s: Shape) => ({ x: s.x, y: s.y, w: s.w, h: s.h });
const rect = (b: [number, number, number, number], fill = solid("00FF00")) => sp({ box: b, fill });

describe("groups", () => {
  test("a child is placed by the group's own box and its child space", async () => {
    const d = await read(grp([1000, 2000, 400, 200], [0, 0, 200, 100], rect([50, 20, 100, 40])));
    expect(box(d.slides[0].shapes[0])).toEqual({ x: 1100, y: 2040, w: 200, h: 80 });
  });

  test("groups in groups multiply their scales, outer last", async () => {
    const inner = grp([0, 0, 100, 100], [0, 0, 100, 100], rect([10, 10, 20, 20]));
    const d = await read(grp([1000, 1000, 200, 200], [0, 0, 100, 100], inner));
    expect(box(d.slides[0].shapes[0])).toEqual({ x: 1020, y: 1020, w: 40, h: 40 });
  });

  test("a rotated group turns its children about its centre and adds its turn to theirs", async () => {
    const d = await read(grp([0, 0, 1000, 1000], [0, 0, 1000, 1000], rect([0, 0, 200, 200]), 'rot="5400000"'));
    const s = d.slides[0].shapes[0];
    expect(s.rot).toBe(90);
    // The top left square of a group turned a quarter lands at the top right.
    expect(box(s)).toEqual({ x: 800, y: 0, w: 200, h: 200 });
  });

  test("a flipped group mirrors where its children are and flips them", async () => {
    const d = await read(grp([0, 0, 1000, 1000], [0, 0, 1000, 1000], rect([0, 0, 200, 200]), 'flipH="1"'));
    const s = d.slides[0].shapes[0];
    expect(box(s)).toEqual({ x: 800, y: 0, w: 200, h: 200 });
    expect(s.fh).toBe(true);
  });

  test("nesting past the limit is left out, and a group with no size of its own is read in its own space", async () => {
    let xml = rect([0, 0, 10, 10]);
    for (let i = 0; i < 12; i++) xml = grp([0, 0, 100, 100], [0, 0, 100, 100], xml);
    const d = await read(xml + rect([1, 2, 3, 4]));
    expect(d.slides[0].shapes.map((s) => s.x)).toEqual([1]);
  });
});

describe("what a shape is", () => {
  test("rectangle, rounded rectangle, ellipse and line are drawn as themselves, anything else as its box", async () => {
    const d = await read(["rect", "roundRect", "ellipse", "line", "straightConnector1", "bentConnector3", "star5", "cloud"].map((g) => sp({ box: [0, 0, 100, 50], geom: g, fill: solid("FF0000"), ln: '<a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>' })).join(""));
    expect(d.slides[0].shapes.map((s) => s.k === "sp" && s.geom)).toEqual(["rect", "round", "ellipse", "line", "line", "line", "rect", "rect"]);
  });

  test("a connector is a line, with its flips", async () => {
    const cx = `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="9" name="c"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm flipV="1"><a:off x="10" y="20"/><a:ext cx="300" cy="100"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="19050"><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></a:ln></p:spPr></p:cxnSp>`;
    const s = (await read(cx)).slides[0].shapes[0];
    expect(s).toMatchObject({ k: "sp", geom: "line", fv: true, ln: { c: "#0000ff", w: 19050 } });
  });

  test("the rounding of a rounded rectangle is its adjustment, within half the short side", async () => {
    const make = (adj: string) => `<p:sp><p:nvSpPr><p:cNvPr id="9" name="r"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(0, 0, 100, 50)}<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val ${adj}"/></a:avLst></a:prstGeom>${solid("FF0000")}</p:spPr></p:sp>`;
    const d = await read(make("25000") + make("999999") + make("-5"));
    expect(d.slides[0].shapes.map((s) => s.k === "sp" && s.radius)).toEqual([0.25, 0.5, 0]);
  });

  test("a hidden shape and one with nowhere to be are not drawn", async () => {
    const d = await read(sp({ box: [0, 0, 10, 10], fill: solid("FF0000"), attrs: 'hidden="1"' }) + sp({ ph: 'type="dt" idx="10"', paras: para(run("no layout")) }));
    expect(d.slides[0].shapes).toHaveLength(0);
  });

  test("a picture crop is the fraction cut from each side, and a picture is read once for every use", async () => {
    const parts = { "ppt/media/a.png": pngOf(100, 50), "ppt/media/b.jpeg": jpegOf(10, 10), "ppt/media/c.gif": gifOf(5, 5), "ppt/media/d.webp": webpOf(7, 7) };
    const rels = imageRel("rIdA", "../media/a.png") + imageRel("rIdB", "../media/b.jpeg") + imageRel("rIdC", "../media/c.gif") + imageRel("rIdD", "../media/d.webp");
    const crop = '<a:srcRect l="10000" t="20000" r="30000" b="0"/>';
    const d = await read(pic("rIdA", [0, 0, 100, 50], "A", crop) + pic("rIdA", [0, 0, 10, 10]) + pic("rIdB", [0, 0, 1, 1]) + pic("rIdC", [0, 0, 1, 1]) + pic("rIdD", [0, 0, 1, 1]), { slideRels: { 0: rels }, parts });
    expect(d.images.map((i) => i.type)).toEqual(["image/png", "image/jpeg", "image/gif", "image/webp"]);
    const shapes = d.slides[0].shapes;
    expect(shapes[0]).toMatchObject({ k: "pic", at: 0, alt: "A", crop: [0.1, 0.2, 0.3, 0] });
    expect(shapes[1]).toMatchObject({ k: "pic", at: 0 });
    expect(shapes.map((s) => s.k === "pic" && s.at)).toEqual([0, 0, 1, 2, 3]);
  });

  test("a picture is what its first bytes say, never its name", async () => {
    const rels = imageRel("rIdA", "../media/a.png") + imageRel("rIdB", "../media/b.svg") + imageRel("rIdC", "../media/c.emf") + imageRel("rIdD", "../media/d.wmf") + imageRel("rIdE", "../media/e.png");
    const parts = { "ppt/media/a.png": "<svg onload=alert(1)/>", "ppt/media/b.svg": pngOf(1, 1), "ppt/media/c.emf": "x", "ppt/media/d.wmf": "x", "ppt/media/e.png": pngOf(60_000, 60_000) };
    const d = await read(["rIdA", "rIdB", "rIdC", "rIdD", "rIdE"].map((r) => pic(r, [0, 0, 1, 1], "x")).join(""), { slideRels: { 0: rels }, parts });
    // A script named .png is no picture, a PNG named .svg is one, an unreadable .emf and .wmf say which they are, and a part with the header of a 3.6 billion pixel PNG is too large to open.
    expect(d.slides[0].shapes.map((s) => (s.k === "ph" ? s.what : s.k))).toEqual(["image", "pic", "emf", "wmf", "tooLarge"]);
  });

  test("a picture outside the file is a mark, never fetched", async () => {
    const rels = `<Relationship Id="rIdA" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://tracker.example/p.png" TargetMode="External"/>`;
    const d = await read(pic("rIdA", [0, 0, 1, 1]), { slideRels: { 0: rels } });
    expect(d.slides[0].shapes[0]).toMatchObject({ k: "ph", what: "linked" });
    expect(d.images).toEqual([]);
  });
});

describe("tables", () => {
  const cells = (...t: string[]) => tr(t.map((x) => tc(x)));
  test("rows, columns, a header row and the default style's tints", async () => {
    const d = await read(table([0, 0, 600, 200], [200, 400], [cells("A", "B"), cells("1", "2"), cells("3", "4")]));
    const t = d.slides[0].shapes[0];
    expect(t.k === "tbl" && t.cols).toEqual([200, 400]);
    expect(t.k === "tbl" && t.rows.map((r) => r.cells.map((c) => c.paras[0].runs[0].t))).toEqual([["A", "B"], ["1", "2"], ["3", "4"]]);
    expect(t.k === "tbl" && t.rows[0].cells[0]).toMatchObject({ head: true, fill: "#4472c4" });
    expect(t.k === "tbl" && t.rows[0].cells[0].paras[0]).toMatchObject({ c: "#ffffff", runs: [{ b: true }] });
    expect(t.k === "tbl" && t.rows[1].cells[0].fill).toBe("#b4c7e7");
    expect(t.k === "tbl" && t.rows[2].cells[0].fill).toBe("#dae3f3");
  });

  test("a spanning cell and the cells it covers", async () => {
    const d = await read(table([0, 0, 900, 200], [300, 300, 300], [tr([tc("wide", 'gridSpan="2"'), tc("", 'hMerge="1"'), tc("c")]), tr([tc("tall", 'rowSpan="2"'), tc("x"), tc("y")]), tr([tc("", 'vMerge="1"'), tc("p"), tc("q")])]));
    const t = d.slides[0].shapes[0];
    const rows = t.k === "tbl" ? t.rows : [];
    expect(rows[0].cells.map((c) => [c.paras[0]?.runs[0]?.t, c.span])).toEqual([["wide", 2], ["c", undefined]]);
    expect(rows[1].cells[0]).toMatchObject({ rowSpan: 2 });
    expect(rows[2].cells).toHaveLength(2);
  });

  test("no style and no grid has no fills, and a table with no rows is nothing", async () => {
    const plain = '<a:tblPr firstRow="1"><a:tableStyleId>{2D5ABB26-0587-4C30-8999-92F81FD0307C}</a:tableStyleId></a:tblPr>';
    const d = await read(table([0, 0, 600, 200], [600], [cells("A")], plain) + table([0, 0, 1, 1], [1], []));
    const t = d.slides[0].shapes[0];
    expect(t.k === "tbl" && t.rows[0].cells[0].fill).toBeUndefined();
    expect(d.slides[0].shapes).toHaveLength(1);
  });
});

describe("what the page cannot draw", () => {
  test("a chart, a diagram, an embedded object, a video and an audio clip are marks that name what they are", async () => {
    const media = (kind: string) => `<p:pic><p:nvPicPr><p:cNvPr id="9" name="m" descr="a clip"/><p:cNvPicPr/><p:nvPr><a:${kind}File r:link="rId9"/></p:nvPr></p:nvPicPr><p:blipFill/><p:spPr>${xfrm(0, 0, 10, 10)}</p:spPr></p:pic>`;
    const d = await read(frameOf("http://schemas.openxmlformats.org/drawingml/2006/chart", [0, 0, 10, 10]) + frameOf("http://schemas.openxmlformats.org/drawingml/2006/diagram", [0, 0, 10, 10]) + frameOf("http://schemas.openxmlformats.org/presentationml/2006/ole", [0, 0, 10, 10]) + media("video") + media("audio"));
    expect(d.slides[0].shapes.map((s) => s.k === "ph" && s.what)).toEqual(["chart", "diagram", "object", "video", "audio"]);
    expect(d.slides[0].shapes[3]).toMatchObject({ alt: "a clip" });
  });

  test("of alternate content one branch is read, the first the reader can draw, else the fallback", async () => {
    const alt = (req: string) => `<mc:AlternateContent><mc:Choice Requires="${req}">${rect([1, 1, 1, 1])}</mc:Choice><mc:Fallback>${rect([2, 2, 2, 2])}</mc:Fallback></mc:AlternateContent>`;
    const d = await read(alt("p14") + alt("a14") + alt("am3d"));
    expect(d.slides[0].shapes.map((s) => s.x)).toEqual([1, 2, 2]);
  });
});

describe("slides", () => {
  test("a hidden slide is kept and marked, and its notes are folded to text", async () => {
    const d = await read([title("A"), title("B")], { slideAttrs: { 1: 'show="0"' }, notes: { 1: "first line\nsecond &amp; last" } });
    expect(d.slides.map((s) => [s.title, s.hidden])).toEqual([["A", undefined], ["B", true]]);
    expect(d.slides[1].notes).toBe("first line\nsecond & last");
    expect(d.slides[0].notes).toBeUndefined();
  });

  test("a background is the slide's, else the layout's, else the master's, as a solid, a gradient or a picture", async () => {
    const bg = (inner: string) => `<p:bg><p:bgPr>${inner}<a:effectLst/></p:bgPr></p:bg>`;
    const master = masterOf("", bg(solid("112233")));
    const layout = layoutOf().replace("<p:cSld ", "<p:cSld ").replace('<p:cSld name="Title and Content">', `<p:cSld name="L">${bg(solid("445566"))}`);
    const own = await read(title("x"), { master, layout, bgs: { 0: bg(solid("778899")) } });
    expect(own.slides[0].bg).toEqual({ k: "solid", c: "#778899" });
    const fromLayout = await read(title("x"), { master, layout });
    expect(fromLayout.slides[0].bg).toEqual({ k: "solid", c: "#445566" });
    const fromMaster = await read(title("x"), { master });
    expect(fromMaster.slides[0].bg).toEqual({ k: "solid", c: "#112233" });
    const themed = await read(title("x"));
    expect(themed.slides[0].bg).toEqual({ k: "solid", c: "#ffffff" });
    const picture = await read(title("x"), { bgs: { 0: bg('<a:blipFill><a:blip r:embed="rIdA"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>') }, slideRels: { 0: imageRel("rIdA", "../media/a.png") }, parts: { "ppt/media/a.png": pngOf(4, 4) } });
    expect(picture.slides[0].bg).toEqual({ k: "pic", at: 0 });
  });

  test("the shapes of a master and a layout are drawn under the slide's, unless the slide or the layout hides them", async () => {
    const master = masterOf(rect([1, 1, 1, 1]));
    const layout = layoutOf(rect([2, 2, 2, 2]));
    const shown = await read(title("x"), { master, layout });
    expect(shown.slides[0].layers.map((i) => shown.layers[i][0].x)).toEqual([1, 2]);
    const slideHides = await read(title("x"), { master, layout, slideAttrs: { 0: 'showMasterSp="0"' } });
    expect(slideHides.slides[0].layers).toEqual([]);
    const layoutHides = await read(title("x"), { master, layout: layoutOf(rect([2, 2, 2, 2]), 'showMasterSp="0"') });
    expect(layoutHides.slides[0].layers.map((i) => layoutHides.layers[i][0].x)).toEqual([2]);
  });

  test("a layout and master used by a hundred slides are read once", async () => {
    const d = await read(Array.from({ length: 100 }, () => title("x")), { master: masterOf(rect([1, 1, 1, 1])), layout: layoutOf(rect([2, 2, 2, 2])) });
    expect(d.layers).toHaveLength(2);
    expect(new Set(d.slides.map((s) => s.layers.join())).size).toBe(1);
  });

  test("the slide size is the deck's, within what a page can use", async () => {
    expect((await read(title("x"), { size: [9144000, 6858000] })).cx).toBe(9144000);
    const odd = await read(title("x"), { size: [1, 999_999_999_999] });
    expect([odd.cx, odd.cy]).toEqual([254000, 60_000_000]);
  });

  test("python-pptx, Google Slides and LibreOffice write the same things in their own ways", async () => {
    // Google Slides: every shape has its own position and no placeholder; sizes are in the shape's own runs.
    const google = sp({ name: "g", box: [311700, 445025, 8520600, 572700], paras: para(run("Title", 'sz="3600" b="1"'), '<a:pPr marL="0" lvl="0" indent="0" algn="l" rtl="0"><a:spcBef><a:spcPts val="0"/></a:spcBef><a:spcAft><a:spcPts val="0"/></a:spcAft><a:buNone/></a:pPr>') });
    // LibreOffice: a slide of 28 by 15.75 cm and bullets with a real indent.
    const lo = sp({ name: "l", box: [0, 0, 100, 100], paras: para(run("Item"), '<a:pPr marL="342900" indent="-342900"><a:buSzPct val="100000"/><a:buFont typeface="Arial"/><a:buChar char="&#8226;"/></a:pPr>') });
    const d = await read(google + lo, { size: [10080000, 5670000] });
    expect(d.cx).toBe(10080000);
    expect((d.slides[0].shapes[0] as Extract<Shape, { k: "sp" }>).text!.paras[0]).toMatchObject({ runs: [{ t: "Title", b: true, sz: 36 }] });
    expect((d.slides[0].shapes[1] as Extract<Shape, { k: "sp" }>).text!.paras[0].bu?.t).toBe("\u2022");
  });

  test("Keynote's export: every shape placed by hand, Helvetica Neue, a picture with its own extension list, a line with no fill", async () => {
    // Keynote writes no placeholders, a face by name on every run, bodyPr insets of its own and an extLst in a blip.
    const text = sp({ name: "Text", txBox: true, box: [635000, 508000, 10922000, 1219200], body: 'lIns="50800" tIns="50800" rIns="50800" bIns="50800" anchor="t"', paras: para(`<a:r><a:rPr lang="en-US" sz="6000" b="1"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:latin typeface="Helvetica Neue"/></a:rPr><a:t>Keynote title</a:t></a:r>`, '<a:pPr algn="l"><a:defRPr sz="6000"/></a:pPr>') });
    const picture = `<p:pic><p:nvPicPr><p:cNvPr id="40" name="photo.jpeg" descr="A photo"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdPic"><a:extLst><a:ext uri="{28A0092B-C50C-407E-A947-70E740481C1C}"><a14:useLocalDpi val="0"/></a:ext></a:extLst></a:blip><a:srcRect/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="635000" y="2032000"/><a:ext cx="5000000" cy="3000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:ln w="12700" cap="flat"><a:noFill/><a:miter lim="400000"/></a:ln></p:spPr></p:pic>`;
    const d = await read(text + picture, { slideRels: { 0: imageRel("rIdPic", "../media/image1.jpeg") }, parts: { "ppt/media/image1.jpeg": jpegOf(640, 480) } });
    const [t, pc] = d.slides[0].shapes;
    expect(t).toMatchObject({ k: "sp", text: { paras: [{ sz: 60, runs: [{ t: "Keynote title", b: true }] }] } });
    expect((t as Extract<Shape, { k: "sp" }>).text!.paras[0].runs[0].f ?? "sans").toBe("sans");
    expect(pc).toMatchObject({ k: "pic", alt: "A photo" });
    expect((pc as Extract<Shape, { k: "pic" }>).ln).toBeUndefined();
    expect(d.images).toHaveLength(1);
  });
});

void bodyOf;
void scheme;
void zipOf;
