// What the reader leaves out, and whether it says so. A deck is trusted for what it shows, so nothing it holds may go missing without a
// word: whatever the reader does not draw is on the short list of things that carry nothing a reader would miss (ignored.ts), or it is a
// placeholder, or the page says that something is left out, with Download beside it.
// Run: bun test components/deckPreview/__tests__/readOmitted.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { IGNORED_ELEMENTS } from "../ignored";
import { DECK_MAX_GROUP_DEPTH, DECK_MAX_IMAGES_TOTAL_PIXELS, DECK_MAX_SIDE_PARTS } from "../limits";
import type { DeckPreviewData, Shape } from "../model";
import { parseDeckPreview } from "../parse";
import { NS, bodyOf, deckOf, frameOf, grp, imageRel, layoutOf, masterOf, para, pic, pngOf, run, sp, table, tc, title, tr, type DeckParts } from "./deckFixture";
import { richDeck } from "./sampleDeck";

setDefaultTimeout(60_000);
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const read = (shapes: string | string[], extra: Partial<DeckParts> = {}): Promise<DeckPreviewData> => parseDeckPreview(deckOf({ slides: Array.isArray(shapes) ? shapes : [shapes], ...extra }), "a.pptx");
const text = (s: Shape): string => (s.k === "sp" ? (s.text?.paras ?? []).map((p) => p.runs.map((r) => r.t).join("")).join(" ") : "");
const marks = (d: DeckPreviewData) => d.slides.flatMap((s) => s.shapes).flatMap((s) => (s.k === "ph" ? [s.what] : []));
const shown = (d: DeckPreviewData) => d.slides.flatMap((s) => s.shapes).map(text).join(" ");
const rect = (b: [number, number, number, number]) => sp({ box: b, geom: "rect", fill: '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>' });
const box = (o: [number, number, number, number]) => `<a:xfrm><a:off x="${o[0]}" y="${o[1]}"/><a:ext cx="${o[2]}" cy="${o[3]}"/></a:xfrm>`;

describe("what the reader cannot draw is a mark that says what it is", () => {
  test("ink is the picture the file carries for it, else a mark", async () => {
    const ink = `<p:contentPart r:id="rIdInk"><p14:nvContentPartPr><p14:cNvPr id="4" name="Ink 3"/><p14:cNvContentPartPr/><p14:nvPr/></p14:nvContentPartPr><p14:xfrm><a:off x="100" y="200"/><a:ext cx="3000" cy="1000"/></p14:xfrm></p:contentPart>`;
    const alone = await read(`<mc:AlternateContent><mc:Choice Requires="p14">${ink}</mc:Choice></mc:AlternateContent>`);
    expect(marks(alone)).toEqual(["ink"]);
    expect(alone.slides[0].shapes[0]).toMatchObject({ x: 100, y: 200, w: 3000, h: 1000 });
    const rels = imageRel("rIdSig", "../media/sig.png");
    const withPicture = await read(`<mc:AlternateContent><mc:Choice Requires="p14">${ink}</mc:Choice><mc:Fallback>${pic("rIdSig", [100, 200, 3000, 1000], "signature")}</mc:Fallback></mc:AlternateContent>`, { slideRels: { 0: rels }, parts: { "ppt/media/sig.png": pngOf(8, 8) } });
    expect(withPicture.slides[0].shapes.map((s) => s.k)).toEqual(["pic"]);
    expect(withPicture.left).toEqual([]);
  });

  test("a part with ink and no place to put it is announced", async () => {
    const d = await read(`<p:contentPart r:id="rIdInk"/>`);
    expect(d.left).toContain("shapes");
  });
});

describe("an element the reader does not know is never dropped without a word", () => {
  const invented = "<p:inventedElement><a:t>words nobody reads</a:t></p:inventedElement>";
  const foreign = "<x:invented>words</x:invented>";
  const inShape = (inner: string) => `<p:sp><p:nvSpPr><p:cNvPr id="9" name="s"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${box([1, 1, 100, 100])}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>${inner}</p:sp>`;
  const textBody = (inner: string) => `<p:txBody><a:bodyPr/><a:lstStyle/>${inner}</p:txBody>`;
  const places: Array<[string, string, Partial<DeckParts>?]> = [
    ["the slide", rect([1, 1, 2, 2]), { tails: { 0: invented } }],
    ["the slide's own tree", rect([1, 1, 2, 2]) + invented],
    ["the slide's own part", rect([1, 1, 2, 2]), { bgs: { 0: invented } }],
    ["a shape", inShape(invented + textBody(para(run("kept"))))],
    ["a text body", inShape(textBody(invented + para(run("kept"))))],
    ["a paragraph", inShape(textBody(`<a:p>${invented}${run("kept")}</a:p>`))],
    ["a run", inShape(textBody(`<a:p><a:r><a:rPr/>${invented}<a:t>kept</a:t></a:r></a:p>`))],
    ["a picture", `<p:pic><p:nvPicPr><p:cNvPr id="9" name="p"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>${invented}<p:blipFill><a:blip r:embed="rIdNone"/></p:blipFill><p:spPr>${box([1, 1, 5, 5])}</p:spPr></p:pic>`],
    ["a frame", frameOf("http://schemas.openxmlformats.org/drawingml/2006/chart", [1, 1, 5, 5]).replace("</p:graphicFrame>", `${invented}</p:graphicFrame>`)],
    ["a group", grp([0, 0, 10, 10], [0, 0, 10, 10], rect([1, 1, 2, 2]) + invented)],
    ["a table", table([0, 0, 100, 100], [100], [tr([tc("kept")])]).replace("</a:tbl>", `${invented}</a:tbl>`)],
    ["a table row", table([0, 0, 100, 100], [100], [`<a:tr h="100">${invented}${tc("kept")}</a:tr>`])],
    ["a table cell", table([0, 0, 100, 100], [100], [tr([tc("kept").replace("</a:tc>", `${invented}</a:tc>`)])])],
    ["a layout", rect([1, 1, 2, 2]), { layout: layoutOf(invented) }],
    ["a master", rect([1, 1, 2, 2]), { master: masterOf(invented) }],
    ["a speaker note", rect([1, 1, 2, 2]), { notes: { 0: "note" }, parts: { "ppt/notesSlides/notesSlide1.xml": `<p:notes ${NS}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="n"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${para(run("note"))}</p:txBody></p:sp>${invented}</p:spTree></p:cSld></p:notes>` } }],
  ];
  for (const [place, body, extra] of places) {
    test(`an invented element in ${place} sets the notice`, async () => {
      const d = await read(body, extra);
      expect(d.left).toContain("other");
      // What the reader does know is still read.
      expect(d.slides).toHaveLength(1);
    });
  }

  test("an element of another namespace is just as unknown", async () => {
    expect((await read(rect([1, 1, 2, 2]) + foreign)).left).toContain("other");
    expect((await read(inShape(textBody(`<a:p>${foreign}${run("a")}</a:p>`)))).left).toContain("other");
  });

  test("an invented element at the root of a master or a layout sets the notice", async () => {
    const invented = "<p:inventedElement><a:t>words nobody reads</a:t></p:inventedElement>";
    const inMaster = await read(rect([1, 1, 2, 2]), { master: masterOf().replace("</p:sldMaster>", `${invented}</p:sldMaster>`) });
    expect(inMaster.left).toContain("other");
    const inLayout = await read(rect([1, 1, 2, 2]), { layout: layoutOf().replace("</p:sldLayout>", `${invented}</p:sldLayout>`) });
    expect(inLayout.left).toContain("other");
    expect((await read(rect([1, 1, 2, 2]))).left).toEqual([]);
  });

  test("a table frame with something beside the table, and a frame with no place on the slide, are announced", async () => {
    const tableUri = "http://schemas.openxmlformats.org/drawingml/2006/table";
    const grid = table([0, 0, 100, 100], [100], [tr([tc("kept")])]);
    const inner = grid.slice(grid.indexOf("<a:tbl>"), grid.indexOf("</a:tbl>") + "</a:tbl>".length);
    const beside = await read(frameOf(tableUri, [0, 0, 100, 100], `${inner}<p:inventedElement/>`));
    expect(beside.left).toContain("other");
    expect(shown(beside) + JSON.stringify(beside.slides[0].shapes)).toContain("kept");
    const plain = await read(frameOf(tableUri, [0, 0, 100, 100], inner));
    expect(plain.left).toEqual([]);
    const placeless = await read(frameOf("http://schemas.openxmlformats.org/drawingml/2006/chart", [1, 1, 5, 5]).replace(/<p:xfrm>.*?<\/p:xfrm>/, ""));
    expect(placeless.left).toContain("shapes");
  });

  test("a shape filled with a picture the file does not hold is announced", async () => {
    const fill = '<a:blipFill><a:blip r:embed="rIdGone"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>';
    const d = await read(sp({ box: [1, 1, 2, 2], geom: "rect", fill }));
    expect(d.left).toContain("images");
  });

  test("a shape the author hid shows nothing and still holds what it holds: the deck says so, for words, a picture, a group and a frame", async () => {
    const hide = (xml: string) => xml.replace("<p:cNvPr ", '<p:cNvPr hidden="1" ');
    const words = sp({ box: [1, 1, 100, 100], geom: "rect", paras: para(run("an unused idea")) });
    const bare = sp({ box: [1, 1, 100, 100], geom: "rect", fill: '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>' });
    const frame = frameOf("http://schemas.openxmlformats.org/drawingml/2006/chart", [1, 1, 5, 5]);
    const rels = imageRel("rIdH", "../media/h.png");
    const withPic = { slideRels: { 0: rels }, parts: { "ppt/media/h.png": pngOf(8, 8) } };
    const seen = await read(words);
    expect(seen.left).toEqual([]);
    expect(shown(seen)).toContain("an unused idea");
    const hiddenWords = await read(hide(words));
    expect(hiddenWords.left).toEqual(["shapes"]);
    expect(shown(hiddenWords)).not.toContain("an unused idea");
    expect((await read(hide(bare))).left).toEqual([]);
    expect((await read(hide(grp([0, 0, 10, 10], [0, 0, 10, 10], words)))).left).toEqual(["shapes"]);
    expect((await read(hide(frame))).left).toEqual(["shapes"]);
    expect((await read(pic("rIdH", [1, 1, 5, 5]), withPic)).left).toEqual([]);
    expect((await read(hide(pic("rIdH", [1, 1, 5, 5])), withPic)).left).toEqual(["images"]);
  });

  test("a hidden shape of a layout is the layout's, not the slide's: nothing is said", async () => {
    const layout = layoutOf(sp({ box: [1, 1, 100, 100], geom: "rect", paras: para(run("template note")) }).replace("<p:cNvPr ", '<p:cNvPr hidden="1" '));
    expect((await read(rect([1, 1, 2, 2]), { layout })).left).toEqual([]);
    const hide = (xml: string) => xml.replace("<p:cNvPr ", '<p:cNvPr hidden="1" ');
    const words = sp({ box: [1, 1, 100, 100], geom: "rect", paras: para(run("template note")) });
    const group = layoutOf(hide(grp([0, 0, 10, 10], [0, 0, 10, 10], words)));
    expect((await read(rect([1, 1, 2, 2]), { layout: group })).left).toEqual([]);
    const frame = layoutOf(hide(frameOf("http://schemas.openxmlformats.org/drawingml/2006/chart", [1, 1, 5, 5])));
    expect((await read(rect([1, 1, 2, 2]), { layout: frame })).left).toEqual([]);
  });

  test("notes a slide points to that the file does not hold set the cut", async () => {
    const gone = `<Relationship Id="rIdN" Type="${REL}/notesSlide" Target="../notesSlides/missing.xml"/>`;
    expect((await read(title("a"), { slideRels: { 0: gone } })).cut).toBe(true);
    expect((await read(title("a"), { notes: { 0: "fine" } })).cut).toBe(false);
  });

  test("a choice with no branch the reader can take sets the notice", async () => {
    const d = await read(`<mc:AlternateContent><mc:Choice Requires="am3d">${rect([1, 1, 2, 2])}</mc:Choice></mc:AlternateContent>`);
    expect(d.left).toContain("other");
  });

  test("a text box in the notes page, and a picture in it, are announced: the notes show only the body", async () => {
    const page = (inner: string) => `<p:notes ${NS}><p:cSld><p:spTree>${inner}</p:spTree></p:cSld></p:notes>`;
    const bodySp = `<p:sp><p:nvSpPr><p:cNvPr id="3" name="n"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${para(run("the note"))}</p:txBody></p:sp>`;
    const box1 = `<p:sp><p:nvSpPr><p:cNvPr id="4" name="t"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${para(run("a second note on the page"))}</p:txBody></p:sp>`;
    const only = await read(rect([1, 1, 2, 2]), { notes: { 0: "x" }, parts: { "ppt/notesSlides/notesSlide1.xml": page(bodySp) } });
    expect(only.left).toEqual([]);
    expect(only.slides[0].notes).toBe("the note");
    const extra = await read(rect([1, 1, 2, 2]), { notes: { 0: "x" }, parts: { "ppt/notesSlides/notesSlide1.xml": page(bodySp + box1) } });
    expect(extra.left).toContain("other");
    const withPicture = await read(rect([1, 1, 2, 2]), { notes: { 0: "x" }, parts: { "ppt/notesSlides/notesSlide1.xml": page(bodySp + pic("rIdX", [1, 1, 5, 5])) } });
    expect(withPicture.left).toContain("other");
  });
});

test("a text box of the notes page that holds only the slide's number or a date is furniture, and one with a word beside it is not", async () => {
  const field = (type: string, t: string) => `<a:fld id="{1}" type="${type}"><a:rPr/><a:pPr/><a:t>${t}</a:t></a:fld>`;
  const page = (inner: string) => `<p:notes ${NS}><p:cSld><p:spTree>${sp({ ph: 'type="body" idx="1"', paras: para(run("the note")) })}${sp({ txBox: true, box: [1, 1, 50, 50], paras: inner })}</p:spTree></p:cSld></p:notes>`;
  const left = async (inner: string) => (await read(rect([1, 1, 2, 2]), { notes: { 0: "x" }, parts: { "ppt/notesSlides/notesSlide1.xml": page(inner) } })).left;
  for (const alone of [field("slidenum", "4"), field("datetime1", "12/26/2026"), field("datetimeFigureOut", "12/26/2026"), field("slidenum", "4") + run(" ")]) expect(await left(para(alone))).toEqual([]);
  for (const beside of [run("Page ") + field("slidenum", "4"), field("slidenum", "4") + run(" of nine"), field("", "words"), field("slidenum", "4") + field("other", "words")]) expect(await left(para(beside))).toEqual(["other"]);
  expect(await left(para(field("slidenum", "4")) + para(run("words")))).toEqual(["other"]);
});

describe("what the reader ignores on purpose does not set the notice", () => {
  test("every element on the list can sit where a slide, its tree, a shape and its text hold it", async () => {
    for (const name of IGNORED_ELEMENTS) {
      const el = `<${name}/>`;
      const shape = `<p:sp><p:nvSpPr><p:cNvPr id="9" name="s"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${box([1, 1, 100, 100])}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>${el}<p:txBody><a:bodyPr/><a:lstStyle/>${el}<a:p>${el}${run("kept")}</a:p></p:txBody></p:sp>`;
      const d = await read(shape + el, { tails: { 0: el }, bgs: { 0: el } });
      expect({ name, left: d.left }).toEqual({ name, left: [] });
    }
  });

  test("animations and transitions, which change how a slide plays and not what it holds, say nothing and every word stays", async () => {
    const timing = '<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"/></p:par></p:tnLst><p:bldLst><p:bldP spid="9" grpId="0"/></p:bldLst></p:timing>';
    const transition = '<mc:AlternateContent><mc:Choice Requires="p14"><p:transition spd="med" p14:dur="700"><p14:vortex dir="r"/></p:transition></mc:Choice><mc:Fallback><p:transition spd="med"><p:fade/></p:transition></mc:Fallback></mc:AlternateContent>';
    const d = await read(title("Revenue") + bodyOf(para(run("appears on click")), para(run("then this"))), { tails: { 0: transition + timing } });
    expect(d.left).toEqual([]);
    expect(d.cut).toBe(false);
    expect(shown(d)).toContain("appears on click");
    expect(shown(d)).toContain("then this");
  });

  test("a deck of every kind we have reads with no notice at all", async () => {
    const d = await parseDeckPreview(richDeck(), "rich.pptx");
    expect({ left: d.left, cut: d.cut }).toEqual({ left: [], cut: false });
  });

  test("a footer, a date and a slide number placed on a slide are drawn, and one a layout only names is not the slide's", async () => {
    const field = (kind: string, t: string) => `<a:fld id="{00000000-0000-0000-0000-000000000000}" type="${kind}"><a:rPr/><a:t>${t}</a:t></a:fld>`;
    const ph = (type: string, inner: string) => sp({ name: type, ph: `type="${type}" idx="11"`, box: [1, 1, 500, 100], paras: para(inner) });
    const d = await read(ph("ftr", run("Example Supplier Ltd")) + ph("sldNum", field("slidenum", "4")) + ph("dt", field("datetime1", "12/26/2026")));
    expect(shown(d)).toContain("Example Supplier Ltd");
    expect(JSON.stringify(d.slides[0].shapes)).toContain('"n":true');
    expect(shown(d)).toContain("12/26/2026");
    expect(d.left).toEqual([]);
  });

  test("a hidden slide is shown and marked, so what it holds is not missed and is not taken for a slide that plays", async () => {
    const d = await read([title("A"), title("B")], { slideAttrs: { 1: 'show="0"' } });
    expect(d.slides.map((s) => s.hidden)).toEqual([undefined, true]);
    expect(d.left).toEqual([]);
  });
});

describe("comments", () => {
  const legacy = (inner: string) => `<p:cmLst ${NS}>${inner}</p:cmLst>`;
  const comment = '<p:cm authorId="0" dt="2026-01-01T00:00:00.000" idx="1"><p:pos x="10" y="10"/><p:text>Check the numbers</p:text></p:cm>';
  const withComments = (inner: string, type = "comments", name = "comment1.xml") => ({ slideRels: { 0: `<Relationship Id="rIdC" Type="${REL}/${type}" Target="../comments/${name}"/>` }, parts: { [`ppt/comments/${name}`]: inner } });

  test("a slide with a comment is announced by name, and one with an empty list of them is not", async () => {
    expect((await read(title("A"), withComments(legacy(comment)))).left).toEqual(["comments"]);
    expect((await read(title("A"), withComments(legacy("")))).left).toEqual([]);
  });

  test("a modern comment is a comment too", async () => {
    const modern = `<p188:cmLst xmlns:p188="http://schemas.microsoft.com/office/powerpoint/2018/8/main"><p188:cm id="{1}" authorId="{2}"><p188:txBody><a:bodyPr/><a:p><a:r><a:t>see this</a:t></a:r></a:p></p188:txBody></p188:cm></p188:cmLst>`;
    const type = "http://schemas.microsoft.com/office/2018/10/relationships/comments";
    const d = await read(title("A"), { slideRels: { 0: `<Relationship Id="rIdC" Type="${type}" Target="../comments/modernComment_1.xml"/>` }, parts: { "ppt/comments/modernComment_1.xml": modern } });
    expect(d.left).toEqual(["comments"]);
  });

  test("a comments part that cannot be read is announced, not assumed empty", async () => {
    expect((await read(title("A"), withComments(`<p:cmLst><p:cm x="`))).left).toEqual(["comments"]);
  });

  test("more comment parts than are looked into are announced without being read", async () => {
    const slides = Array.from({ length: DECK_MAX_SIDE_PARTS + 4 }, () => title("A"));
    const slideRels: Record<number, string> = {};
    const parts: Record<string, string> = {};
    slides.forEach((_, i) => {
      slideRels[i] = `<Relationship Id="rIdC" Type="${REL}/comments" Target="../comments/c${i}.xml"/>`;
      parts[`ppt/comments/c${i}.xml`] = legacy("");
    });
    expect((await read(slides, { slideRels, parts })).left).toEqual(["comments"]);
  });
});

describe("shapes the reader leaves out", () => {
  test("a placeholder with text and nowhere to be drawn is announced, an empty one is not", async () => {
    const lost = sp({ ph: 'type="dt" idx="10"', paras: para(run("some words")) });
    expect((await read(lost)).left).toEqual(["shapes"]);
    expect((await read(sp({ ph: 'type="dt" idx="10"', paras: para(run("   ")) }))).left).toEqual([]);
  });
});

describe("what a deck leaves out of its caps", () => {
  test("a slide whose part is missing from the file says the deck is not all there", async () => {
    // The presentation lists a second slide whose part is not in the file.
    const ghost = {
      "ppt/presentation.xml": `<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdM"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rIdS0"/><p:sldId id="257" r:id="rIdGhost"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<Relationships><Relationship Id="rIdS0" Type="${REL}/slide" Target="slides/slide1.xml"/><Relationship Id="rIdGhost" Type="${REL}/slide" Target="slides/slide2.xml"/><Relationship Id="rIdM" Type="${REL}/slideMaster" Target="slideMasters/slideMaster1.xml"/></Relationships>`,
    };
    const d = await read(title("A"), { parts: ghost });
    expect(d.slides).toHaveLength(1);
    expect(d.cut).toBe(true);
  });

  test("a group nested past the limit, and content nested past the limit, say the rest was cut", async () => {
    let deep = rect([0, 0, 10, 10]);
    for (let i = 0; i < DECK_MAX_GROUP_DEPTH + 3; i++) deep = grp([0, 0, 100, 100], [0, 0, 100, 100], deep);
    expect((await read(deep)).cut).toBe(true);
    let inside = rect([0, 0, 10, 10]);
    for (let i = 0; i < DECK_MAX_GROUP_DEPTH - 2; i++) inside = grp([0, 0, 100, 100], [0, 0, 100, 100], inside);
    expect((await read(inside)).cut).toBe(false);
    const choices = "<mc:AlternateContent><mc:Fallback>".repeat(40) + rect([1, 1, 2, 2]) + "</mc:Fallback></mc:AlternateContent>".repeat(40);
    expect((await read(choices)).cut).toBe(true);
  });

  test("speaker notes cut at their cap say so, and notes left out for want of room do too", async () => {
    const long = await read(title("a"), { notes: { 0: "n".repeat(50_000) } });
    expect(long.cut).toBe(true);
    const slides = 40;
    const notes = Object.fromEntries(Array.from({ length: slides }, (_, i) => [i, "n".repeat(19_000)]));
    const many = await read(Array.from({ length: slides }, () => title("a")), { notes });
    expect(many.slides.some((s) => !s.notes)).toBe(true);
    expect(many.cut).toBe(true);
    const fine = await read(title("a"), { notes: { 0: "short note" } });
    expect(fine.cut).toBe(false);
  });
});

describe("the pictures a deck may hold in all", () => {
  const huge = (n: number) => {
    const parts: Record<string, Uint8Array> = {};
    let rels = "";
    let xml = "";
    for (let i = 0; i < n; i++) {
      parts[`ppt/media/i${i}.png`] = pngOf(7000, 7000);
      rels += imageRel(`rIdP${i}`, `../media/i${i}.png`);
      xml += pic(`rIdP${i}`, [0, 0, 10, 10], `p${i}`);
    }
    return { xml, rels, parts };
  };
  const fits = Math.floor(DECK_MAX_IMAGES_TOTAL_PIXELS / (7000 * 7000));

  test("pictures past the total are marks, the first ones stay, and the page says so", async () => {
    const { xml, rels, parts } = huge(fits + 6);
    const d = await read(xml, { slideRels: { 0: rels }, parts });
    expect(d.images).toHaveLength(fits);
    expect(marks(d).filter((w) => w === "tooLarge")).toHaveLength(6);
    expect(d.left).toContain("images");
  });

  test("pictures within the total say nothing, and a picture used twice is counted once", async () => {
    const { xml, rels, parts } = huge(fits);
    expect((await read(xml, { slideRels: { 0: rels }, parts })).left).toEqual([]);
    const again = await read(xml + xml, { slideRels: { 0: rels }, parts });
    expect(again.images).toHaveLength(fits);
    expect(again.left).toEqual([]);
  });

  test("a picture that fills a shape and cannot be shown is announced, as one in a picture frame is", async () => {
    const fill = '<a:blipFill><a:blip r:embed="rIdBig"/></a:blipFill>';
    const d = await read(sp({ box: [0, 0, 100, 100], geom: "rect", fill }), { slideRels: { 0: imageRel("rIdBig", "../media/big.png") }, parts: { "ppt/media/big.png": pngOf(60_000, 60_000) } });
    expect(d.left).toContain("images");
  });
});
