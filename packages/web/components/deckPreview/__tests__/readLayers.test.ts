// What a slide shows of its master and its layout (pictures, tables, marks), the number the slide has, and what the page draws in
// another form than the deck names: each is on the page, or the page says that it is not.
// Run: bun test components/deckPreview/__tests__/readLayers.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { DECK_MAX_IMAGES_TOTAL_PIXELS, DECK_MAX_LAYER_SHAPES } from "../limits";
import type { DeckPreviewData, Shape } from "../model";
import { parseDeckPreview } from "../parse";
import { NS, THEME, deckOf, frameOf, grp, imageRel, layoutOf, line, masterOf, para, pic, pngOf, run, solid, sp, table, tc, title, tr, xfrm, type DeckParts } from "./deckFixture";
import { richDeck } from "./sampleDeck";

setDefaultTimeout(60_000);
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const CHART = "http://schemas.openxmlformats.org/drawingml/2006/chart";
const read = (shapes: string | string[], extra: Partial<DeckParts> = {}): Promise<DeckPreviewData> => parseDeckPreview(deckOf({ slides: Array.isArray(shapes) ? shapes : [shapes], ...extra }), "a.pptx");
const hide = (xml: string) => xml.replace("<p:cNvPr ", '<p:cNvPr hidden="1" ');
const asPlaceholder = (xml: string) => xml.replace("<p:nvPr/>", '<p:nvPr><p:ph type="pic" idx="13"/></p:nvPr>');
const under = (d: DeckPreviewData, slide = 0): Shape[] => d.slides[slide].layers.flatMap((l) => d.layers[l]);
const ink = `<p:contentPart r:id="rIdInk"><p14:xfrm><a:off x="1" y="2"/><a:ext cx="30" cy="10"/></p14:xfrm></p:contentPart>`;

/** The relationships of the master and the layout the fixture writes, with a logo in each. */
const LOGO = {
  "ppt/media/logo.png": pngOf(8, 8),
  "ppt/slideMasters/_rels/slideMaster1.xml.rels": `<Relationships><Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId9" Type="${REL}/theme" Target="../theme/theme1.xml"/>${imageRel("rIdLogo", "../media/logo.png")}</Relationships>`,
  "ppt/slideLayouts/_rels/slideLayout1.xml.rels": `<Relationships><Relationship Id="rId1" Type="${REL}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>${imageRel("rIdLogo", "../media/logo.png")}</Relationships>`,
};
const logo = pic("rIdLogo", [10, 20, 300, 100], "Company logo");
const grid = table([0, 500, 100, 100], [100], [tr([tc("printed on every slide")])]);
const chart = frameOf(CHART, [0, 700, 50, 50]);

describe("what a master or a layout draws is on every slide that shows it", () => {
  for (const [where, parts] of [["master", (inner: string) => ({ master: masterOf(inner) })], ["layout", (inner: string) => ({ layout: layoutOf(inner) })]] as const) {
    test(`a picture, a table, a chart and ink on a ${where}`, async () => {
      const d = await read([title("A"), title("B")], { ...parts(logo + grid + chart + ink), parts: LOGO });
      for (const i of [0, 1]) {
        const shapes = under(d, i);
        expect(shapes.map((s) => (s.k === "ph" ? s.what : s.k))).toEqual(["pic", "tbl", "chart", "ink"]);
        expect(shapes[0]).toMatchObject({ x: 10, y: 20, w: 300, h: 100, at: 0, alt: "Company logo" });
        expect(JSON.stringify(shapes[1])).toContain("printed on every slide");
      }
      expect(d.images).toHaveLength(1);
      expect({ left: d.left, cut: d.cut }).toEqual({ left: [], cut: false });
    });
  }

  test("a picture in a group of a master is placed by its group", async () => {
    const d = await read(title("A"), { master: masterOf(grp([1000, 1000, 600, 200], [0, 0, 300, 100], pic("rIdLogo", [0, 0, 300, 100]))), parts: LOGO });
    expect(under(d)[0]).toMatchObject({ k: "pic", x: 1000, y: 1000, w: 600, h: 200 });
  });

  test("a placeholder of a layout, and what a layout hides, are not on the slide, and nothing is said of them", async () => {
    for (const inner of [asPlaceholder(logo), asPlaceholder(grid), asPlaceholder(chart), hide(logo), hide(grid), hide(chart)]) {
      const d = await read(title("A"), { layout: layoutOf(inner), parts: LOGO });
      expect({ under: under(d), left: d.left }).toEqual({ under: [], left: [] });
    }
  });

  test("a picture on a master the slide does not show is not on it", async () => {
    const d = await read(title("A"), { master: masterOf(logo), parts: LOGO, slideAttrs: { 0: 'showMasterSp="0"' } });
    expect(under(d)).toEqual([]);
  });
});

describe("the number of a slide", () => {
  const field = (saved: string) => sp({ txBox: true, box: [0, 0, 100, 100], paras: `<a:p><a:fld id="{2}" type="slidenum"><a:rPr/><a:t>${saved}</a:t></a:fld></a:p>` });
  const presentation = (attrs: string, ids: string) => ({ "ppt/presentation.xml": `<p:presentation ${NS} ${attrs}><p:sldIdLst>${ids}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>` });
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `<p:sldId id="${256 + i}" r:id="rIdS${i}"/>`);

  test("a deck that starts at another number than 1 numbers its slides from there, and one that starts at 1 says nothing", async () => {
    const from5 = await read([field("1"), field("2")], { parts: presentation('firstSlideNum="5"', ids(2).join("")) });
    expect(from5.slides.map((s) => s.number)).toEqual([5, 6]);
    const from0 = await read([field("1")], { parts: presentation('firstSlideNum="0"', ids(1).join("")) });
    expect(from0.slides.map((s) => s.number)).toEqual([0]);
    expect((await read([field("1"), field("2")])).slides.map((s) => s.number)).toEqual([undefined, undefined]);
  });

  test("a slide after one that is missing from the file keeps its own number", async () => {
    const [a, b] = ids(2);
    const d = await read([title("A"), title("C")], { parts: presentation("", `${a}<p:sldId id="900" r:id="rIdGone"/>${b}`) });
    expect(d.slides.map((s) => s.number)).toEqual([undefined, 3]);
    expect(d.cut).toBe(true);
  });

  test("a title with the number in it is named with the number", async () => {
    const d = await read([title("A"), sp({ ph: 'type="title"', paras: `<a:p>${run("Step ")}<a:fld id="{2}" type="slidenum"><a:rPr/><a:t>9</a:t></a:fld></a:p>` })]);
    expect(d.slides[1].title).toBe("Step 2");
  });
});

describe("a picture that cannot be drawn is said", () => {
  test("one with no place on the slide, in its layout or in its master", async () => {
    const placed = pic("rIdP", [1, 1, 5, 5]);
    const extra = { slideRels: { 0: imageRel("rIdP", "../media/logo.png") }, parts: { "ppt/media/logo.png": pngOf(8, 8) } };
    expect((await read(placed, extra)).left).toEqual([]);
    const d = await read(placed.replace(/<a:xfrm>.*?<\/a:xfrm>/, ""), extra);
    expect({ shapes: d.slides[0].shapes, left: d.left }).toEqual({ shapes: [], left: ["images"] });
  });

  test("a shape filled with a picture outside the file", async () => {
    const fill = '<a:blipFill><a:blip r:link="rIdFar"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>';
    const d = await read(sp({ box: [1, 1, 2, 2], fill, paras: para(run("words")) }), { slideRels: { 0: `<Relationship Id="rIdFar" Type="${REL}/image" Target="https://example.com/far.png" TargetMode="External"/>` } });
    expect(d.left).toEqual(["images"]);
    expect(d.images).toEqual([]);
    expect(JSON.stringify(d)).not.toContain("example.com");
  });

  test("a picture written as a choice for a Mac is the bitmap of its fallback", async () => {
    const blip = (rid: string) => `<p:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>`;
    const both = pic("x", [1, 1, 5, 5]).replace(/<p:blipFill>.*<\/p:blipFill>/, `<mc:AlternateContent><mc:Choice Requires="ma">${blip("rIdPdf")}</mc:Choice><mc:Fallback>${blip("rIdPng")}</mc:Fallback></mc:AlternateContent>`);
    const d = await read(both, { slideRels: { 0: imageRel("rIdPdf", "../media/a.pdf") + imageRel("rIdPng", "../media/a.png") }, parts: { "ppt/media/a.pdf": "%PDF-1.4", "ppt/media/a.png": pngOf(8, 8) } });
    expect(d.slides[0].shapes.map((s) => s.k)).toEqual(["pic"]);
    expect(d.left).toEqual([]);
  });
});

describe("a picture among the fills of the theme", () => {
  const texture = (inner = "") => `<a:blipFill><a:blip r:embed="rId1">${inner}</a:blip><a:stretch><a:fillRect/></a:stretch></a:blipFill>`;
  const themed = (inner?: string) => THEME.replace(/<a:bgFillStyleLst>.*<\/a:bgFillStyleLst>/s, `<a:bgFillStyleLst>${texture(inner)}</a:bgFillStyleLst>`);
  const parts = {
    "ppt/theme/_rels/theme1.xml.rels": `<Relationships>${imageRel("rId1", "../media/texture.png")}</Relationships>`,
    "ppt/media/texture.png": pngOf(8, 8),
    "ppt/media/other.png": pngOf(16, 16),
  };
  const bg = '<p:bg><p:bgRef idx="1001"><a:schemeClr val="accent1"/></p:bgRef></p:bg>';

  test("is the theme's own picture, whatever the slide calls by the same id", async () => {
    const d = await read(title("A"), { theme: themed(), bgs: { 0: bg }, parts, slideRels: { 0: imageRel("rId1", "../media/other.png") } });
    expect(d.slides[0].bg).toEqual({ k: "pic", at: 0 });
    expect(d.images.map((i) => i.w)).toEqual([8]);
    expect(d.left).toEqual([]);
  });

  test("painted in two shades of a color is that color, and the page says a picture is missing", async () => {
    const duotone = '<a:duotone><a:schemeClr val="phClr"><a:shade val="20000"/></a:schemeClr><a:schemeClr val="phClr"/></a:duotone>';
    const d = await read(title("A"), { theme: themed(duotone), bgs: { 0: bg }, parts });
    expect(d.slides[0].bg).toEqual({ k: "solid", c: "#4472c4" });
    expect(d.left).toEqual(["images"]);
  });
});

describe("a placeholder filled with a picture", () => {
  const blip = (inner = "") => `<a:blipFill><a:blip r:embed="rId5">${inner}</a:blip><a:stretch><a:fillRect/></a:stretch></a:blipFill>`;
  const lent = (fill: string) => sp({ ph: 'type="body" idx="13"', box: [1, 1, 50, 50], fill });
  const taken = sp({ ph: 'type="body" idx="13"', paras: para(run("words")) });
  const from = (part: "slideMaster" | "slideLayout") => ({
    [`ppt/${part}s/_rels/${part}1.xml.rels`]: LOGO[`ppt/${part}s/_rels/${part}1.xml.rels` as keyof typeof LOGO].toString().replace("rIdLogo", "rId5"),
    "ppt/media/logo.png": pngOf(8, 8),
    "ppt/media/other.png": pngOf(16, 16),
  });
  const slideRels = { 0: imageRel("rId5", "../media/other.png") };

  test("shows the picture of the layout or the master that lends it, whatever the slide calls by the same id", async () => {
    const own = '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Text Placeholder 2"/>';
    const inLayout = await read(taken, { layout: layoutOf(lent(blip())), parts: from("slideLayout"), slideRels });
    // The master's body placeholder is the one a body of the slide falls back on.
    const master = masterOf().replace(new RegExp(`(${own}.*?<p:spPr>.*?</a:prstGeom>)`), `$1${blip()}`);
    const inMaster = await read(sp({ ph: 'idx="1"', paras: para(run("words")) }), { master, parts: from("slideMaster"), slideRels });
    for (const d of [inLayout, inMaster]) {
      expect(d.slides[0].shapes[0]).toMatchObject({ fill: { k: "pic", at: 0 } });
      expect({ images: d.images.map((i) => i.w), left: d.left }).toEqual({ images: [8], left: [] });
    }
  });

  test("in two shades of a color shows the picture, as one of the slide's own does", async () => {
    const duotone = '<a:duotone><a:srgbClr val="112233"/><a:srgbClr val="AABBCC"/></a:duotone>';
    const d = await read(taken, { layout: layoutOf(lent(blip(duotone))), parts: from("slideLayout"), slideRels });
    expect(d.slides[0].shapes[0]).toMatchObject({ fill: { k: "pic", at: 0 } });
    expect(d.left).toEqual([]);
  });
});

describe("a shape that takes the fill of its group", () => {
  const filled = (fill: string, inner: string) => grp([0, 0, 100, 100], [0, 0, 100, 100], inner).replace("</a:xfrm></p:grpSpPr>", `</a:xfrm>${fill}</p:grpSpPr>`);
  const member = (extra = {}) => sp({ box: [1, 1, 50, 50], fill: "<a:grpFill/>", ...extra });
  const fills = (d: DeckPreviewData) => d.slides[0].shapes.map((s) => (s.k === "sp" ? s.fill : s.k));
  const gradient = '<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="112233"/></a:gs><a:gs pos="100000"><a:srgbClr val="AABBCC"/></a:gs></a:gsLst></a:gradFill>';
  const style = '<p:style><a:lnRef idx="0"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"/></p:style>';

  test("is drawn in it, also through a group that asks for the fill of its own", async () => {
    const inner = filled("<a:grpFill/>", member());
    const d = await read(filled(solid("FF0000"), member() + inner + filled(solid("00FF00"), member()) + member({ style })));
    expect(fills(d)).toEqual(["#ff0000", "#ff0000", "#00ff00", "#ff0000"].map((c) => ({ k: "solid", c })));
    expect({ left: d.left, simpler: d.simpler }).toEqual({ left: [], simpler: undefined });
  });

  test("has no fill in a group with none, and says nothing, whatever its style or its layout names", async () => {
    for (const none of ["", "<a:noFill/>"]) {
      const words = member({ ph: 'type="body" idx="13"', paras: para(run("words")) });
      const d = await read(filled(solid("FF0000"), filled(none, member({ style }) + member({ ln: line("000000") }) + words)), { layout: layoutOf(sp({ ph: 'type="body" idx="13"', box: [1, 1, 50, 50], fill: solid("00FF00") })) });
      expect(fills(d)).toEqual([undefined, undefined]);
      expect({ left: d.left, simpler: d.simpler }).toEqual({ left: [], simpler: undefined });
    }
  });

  test("runs a gradient over itself, and the page says the shape is a simpler one", async () => {
    const d = await read(filled(gradient, member()));
    expect(d.slides[0].shapes[0]).toMatchObject({ fill: { k: "grad" } });
    expect({ left: d.left, simpler: d.simpler }).toEqual({ left: [], simpler: true });
  });

  test("is left without the picture its group is filled with, and the page says so", async () => {
    const d = await read(filled('<a:blipFill><a:blip r:embed="rId5"/></a:blipFill>', member()), { slideRels: { 0: imageRel("rId5", "../media/a.png") }, parts: { "ppt/media/a.png": pngOf(8, 8) } });
    expect({ shapes: d.slides[0].shapes, images: d.images, left: d.left }).toEqual({ shapes: [], images: [], left: ["images"] });
  });
});

describe("a shape drawn as a plainer one is said", () => {
  const fill = solid("A5A5A5");
  const shape = (geom: string, extra = {}) => sp({ box: [1, 1, 50, 50], geom, fill, ...extra });

  test("an arrow, a star and a drawing of the author's own", async () => {
    for (const geom of ["rightArrow", "star5", "triangle"]) expect((await read(shape(geom))).simpler).toBe(true);
    const own = shape("rect").replace(/<a:prstGeom.*?<\/a:prstGeom>/, "<a:custGeom><a:pathLst/></a:custGeom>");
    expect((await read(own)).simpler).toBe(true);
    expect((await read(title("A"), { layout: layoutOf(shape("star5")) })).simpler).toBe(true);
    expect((await parseDeckPreview(richDeck(), "rich.pptx")).simpler).toBe(true);
  });

  test("on a master or a layout, once a slide shows it", async () => {
    const star = shape("star5");
    const said = async (extra: Partial<DeckParts>) => (await read([title("A"), title("B")], extra)).simpler;
    const plain = { 0: 'showMasterSp="0"', 1: 'showMasterSp="0"' };
    expect(await said({ master: masterOf(star) })).toBe(true);
    expect(await said({ master: masterOf(star), layout: layoutOf("", 'showMasterSp="0"') })).toBeUndefined();
    expect(await said({ master: masterOf(star), layout: layoutOf(star, 'showMasterSp="0"') })).toBe(true);
    expect(await said({ master: masterOf(star), slideAttrs: plain })).toBeUndefined();
    expect(await said({ layout: layoutOf(star), slideAttrs: plain })).toBeUndefined();
    // One slide of the two shows it.
    expect(await said({ master: masterOf(star), slideAttrs: { 0: plain[0] } })).toBe(true);
    // A slide's own star is said, whatever the layers it does not show hold.
    expect((await read([star, title("B")], { layout: layoutOf(shape("rect"), 'showMasterSp="0"') })).simpler).toBe(true);
    // Read again under the color map of a slide that has one of its own.
    const own = '<p:clrMapOvr><a:overrideClrMapping bg1="dk1" tx1="lt1" bg2="dk2" tx2="lt2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:clrMapOvr>';
    expect((await read(title("A"), { master: masterOf(star), tails: { 0: own } })).simpler).toBe(true);
  });

  test("a curved connector drawn straight, and not a straight one", async () => {
    const connector = (geom: string) => `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="90" name="c"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrm(1, 1, 50, 50)}<a:prstGeom prst="${geom}"><a:avLst/></a:prstGeom>${line("000000")}</p:spPr></p:cxnSp>`;
    expect((await read(connector("curvedConnector3"))).simpler).toBe(true);
    expect((await read(connector("straightConnector1"))).simpler).toBeUndefined();
  });

  test("not a box, a rounded box, an ellipse, or words in an arrow nobody sees", async () => {
    for (const geom of ["rect", "roundRect", "ellipse", "flowChartProcess"]) expect((await read(shape(geom))).simpler).toBeUndefined();
    expect((await read(sp({ box: [1, 1, 50, 50], geom: "rightArrow", paras: para(run("words")) }))).simpler).toBeUndefined();
  });
});

test("a transition stored in a layout or a master is how a slide plays, and says nothing", async () => {
  const transition = '<mc:AlternateContent><mc:Choice Requires="p14"><p:transition spd="slow"/></mc:Choice><mc:Fallback><p:transition/></mc:Fallback></mc:AlternateContent>';
  const d = await read(title("A"), { layout: layoutOf().replace("</p:sldLayout>", `${transition}</p:sldLayout>`), master: masterOf().replace("</p:sldMaster>", `${transition}</p:sldMaster>`), tails: { 0: transition } });
  expect(d.left).toEqual([]);
});

describe("what a master or a layout leaves out is said once a slide shows it, and not before", () => {
  const blip = (rid: string) => `<a:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>`;
  const filled = (rid: string) => sp({ box: [1, 1, 50, 50], fill: blip(rid) });
  const invented = "<p:inventedElement/>";
  const bad = { "ppt/media/logo.png": "not a picture" };
  const HIDE = 'showMasterSp="0"';
  const cases: Array<[string, string, DeckPreviewData["left"], DeckParts["parts"]?]> = [
    ["a shape filled with a picture that is not in the file", filled("rIdGone"), ["images"]],
    ["a shape filled with a picture that cannot be read", filled("rIdLogo"), ["images"], bad],
    ["a table cell filled with a picture", table([0, 0, 100, 100], [100], [tr([tc("a", "", blip("rIdLogo"))])]), ["images"]],
    ["a chart with no place", chart.replace(/<p:xfrm>.*?<\/p:xfrm>/, ""), ["shapes"]],
    ["an element nobody knows", invented, ["other"]],
  ];
  for (const [what, inner, left, extra] of cases) {
    test(what, async () => {
      const parts = { ...LOGO, ...extra };
      const onMaster = { master: masterOf(inner), parts };
      const onLayout = { layout: layoutOf(inner), parts };
      expect((await read(title("A"), onMaster)).left).toEqual(left);
      expect((await read(title("A"), onLayout)).left).toEqual(left);
      expect((await read(title("A"), { ...onMaster, layout: layoutOf("", HIDE) })).left).toEqual([]);
      expect((await read(title("A"), { ...onMaster, slideAttrs: { 0: HIDE } })).left).toEqual([]);
      expect((await read(title("A"), { ...onLayout, slideAttrs: { 0: HIDE } })).left).toEqual([]);
      // One slide that shows it is enough, whichever comes first.
      for (const i of [0, 1]) expect((await read([title("A"), title("B")], { ...onMaster, slideAttrs: { [i]: HIDE } })).left).toEqual(left);
    });
  }

  test("a background, which a slide shows unless it has its own, and shows with the shapes hidden too", async () => {
    const bg = (fill: string) => `<p:bg><p:bgPr>${fill}<a:effectLst/></p:bgPr></p:bg>`;
    const own = { bgs: { 0: bg(solid("FFFFFF")) } };
    for (const [rid, parts] of [["rIdGone", LOGO], ["rIdLogo", { ...LOGO, ...bad }]] as const) {
      const onMaster = { master: masterOf("", bg(blip(rid))), parts };
      const onLayout = { layout: layoutOf().replace("<p:spTree>", `${bg(blip(rid))}<p:spTree>`), parts };
      for (const extra of [onMaster, onLayout]) {
        expect((await read(title("A"), extra)).left).toEqual(["images"]);
        expect((await read(title("A"), { ...extra, slideAttrs: { 0: HIDE } })).left).toEqual(["images"]);
        expect((await read(title("A"), { ...extra, ...own })).left).toEqual([]);
      }
      const covered = { ...onMaster, layout: layoutOf().replace("<p:spTree>", `${bg(solid("FFFFFF"))}<p:spTree>`) };
      expect((await read(title("A"), covered)).left).toEqual([]);
    }
  });

  test("a picture past what the pictures may hold in all", async () => {
    const n = Math.floor(DECK_MAX_IMAGES_TOTAL_PIXELS / (7000 * 7000)) + 1;
    const ids = Array.from({ length: n }, (_, i) => i);
    const rels = LOGO["ppt/slideMasters/_rels/slideMaster1.xml.rels"].replace("</Relationships>", `${ids.map((i) => imageRel(`rIdP${i}`, `../media/i${i}.png`)).join("")}</Relationships>`);
    const parts = { ...Object.fromEntries(ids.map((i) => [`ppt/media/i${i}.png`, pngOf(7000, 7000)])), "ppt/slideMasters/_rels/slideMaster1.xml.rels": rels };
    const extra = { master: masterOf(ids.map((i) => pic(`rIdP${i}`, [0, 0, 10, 10])).join("")), parts };
    expect((await read(title("A"), extra)).left).toEqual(["images"]);
    expect((await read(title("A"), { ...extra, slideAttrs: { 0: HIDE } })).left).toEqual([]);
  });

  test("a placeholder, and what the layout hides, say nothing of what they hold", async () => {
    const holds = (xml: string) => xml.replace(/<\/p:(sp|pic|graphicFrame|grpSp)>$/, (end) => invented + end);
    const words = sp({ box: [1, 1, 50, 50], paras: para(run("prompt")) });
    for (const xml of [words, logo, chart, grp([0, 0, 10, 10], [0, 0, 10, 10], words)].map(holds)) {
      expect((await read(title("A"), { layout: layoutOf(xml), parts: LOGO })).left).toEqual(["other"]);
      expect((await read(title("A"), { layout: layoutOf(hide(xml)), parts: LOGO })).left).toEqual([]);
      // What comes after it is said again.
      expect((await read(title("A"), { layout: layoutOf(hide(xml) + invented), parts: LOGO })).left).toEqual(["other"]);
    }
    const prompt = sp({ ph: 'type="body" idx="30"', box: [1, 1, 50, 50], paras: para(run("prompt")) });
    for (const xml of [prompt, asPlaceholder(logo), asPlaceholder(chart)].map(holds)) expect((await read(title("A"), { layout: layoutOf(xml), parts: LOGO })).left).toEqual([]);
  });

  test("a limit reached in a layer no slide shows is said all the same", async () => {
    const many = sp({ box: [1, 1, 5, 5], fill: solid("A5A5A5") }).repeat(DECK_MAX_LAYER_SHAPES + 1);
    const d = await read(title("A"), { master: masterOf(many), slideAttrs: { 0: HIDE } });
    expect({ cut: d.cut, left: d.left }).toEqual({ cut: true, left: [] });
  });
});
