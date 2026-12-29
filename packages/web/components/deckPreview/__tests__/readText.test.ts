// What a deck's text says, with every look it inherits: the master's styles for titles and bodies, the layout's
// and the master's placeholders, the shape's own list style, numbering, links, autofit.
// Run: bun test components/deckPreview/__tests__/readText.test.ts
import { describe, expect, test } from "bun:test";
import { parseDeckPreview } from "../parse";
import type { Para, Shape } from "../model";
import { bodyOf, deckOf, imageRel, layoutOf, linkRel, masterOf, para, run, scheme, solid, sp, title } from "./deckFixture";

const read = async (shapes: string, extra: Partial<Parameters<typeof deckOf>[0]> = {}) => parseDeckPreview(deckOf({ slides: [shapes], ...extra }), "a.pptx");
const paras = (s: Shape | undefined): Para[] => (s && s.k === "sp" && s.text ? s.text.paras : []);

describe("inheritance from the master", () => {
  test("a title and a body take their size, color, anchor and position from the master, through the layout", async () => {
    const d = await read(title("Hello") + bodyOf(para(run("One")), para(run("Two"), '<a:pPr lvl="1"/>'), para(run("Three"), '<a:pPr lvl="2"/>')));
    const [t, b] = d.slides[0].shapes;
    expect(t).toMatchObject({ x: 838200, y: 365125, w: 10515600, h: 1325563 });
    expect(paras(t)[0]).toMatchObject({ sz: 44, f: "sans", line: 0.9 });
    expect(t.k === "sp" && t.text).toMatchObject({ anchor: "c", head: true });
    expect(paras(b).map((p) => [p.sz, p.bu?.t, p.marL, p.ind])).toEqual([[28, "\u2022", 228600, -228600], [24, "\u2022", 685800, -228600], [20, "\u2022", 1143000, -228600]]);
    expect(d.slides[0].title).toBe("Hello");
  });

  test("a layout's own position beats the master's, and the shape's own beats the layout's", async () => {
    const layout = layoutOf().replace('<p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/>', '<p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="100" y="200"/><a:ext cx="300" cy="400"/></a:xfrm></p:spPr>');
    const d = await read(title("A") + sp({ name: "Own", ph: 'idx="1"', box: [5, 6, 7, 8], paras: para(run("B")) }), { layout });
    expect(d.slides[0].shapes[0]).toMatchObject({ x: 100, y: 200, w: 300, h: 400 });
    expect(d.slides[0].shapes[1]).toMatchObject({ x: 5, y: 6, w: 7, h: 8 });
  });

  test("a layout's list style and a shape's own list style are laid over the master's, level by level", async () => {
    const layout = layoutOf().replace('<p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>', '<p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr anchor="b"/><a:lstStyle><a:lvl1pPr><a:defRPr sz="3200" b="1"/></a:lvl1pPr></a:lstStyle>');
    const d = await read(sp({ ph: 'idx="1"', paras: para(run("X")) }) + sp({ ph: 'idx="1"', lst: '<a:lvl1pPr><a:defRPr sz="1000"/></a:lvl1pPr>', paras: para(run("Y")) }), { layout });
    const [a, b] = d.slides[0].shapes;
    expect(paras(a)[0]).toMatchObject({ sz: 32 });
    expect(paras(a)[0].runs[0].b).toBe(true);
    expect(a.k === "sp" && a.text!.anchor).toBe("b");
    expect(paras(b)[0].sz).toBe(10);
    // The master's bullet and margin survive what the layout and the shape do not mention.
    expect(paras(b)[0].bu?.t).toBe("\u2022");
  });

  test("a text box takes the presentation's default style and nothing from the master's body", async () => {
    const d = await read(sp({ txBox: true, box: [0, 0, 1000, 1000], paras: para(run("Plain")) }), { presentationExtra: '<p:defaultTextStyle><a:lvl1pPr><a:defRPr sz="1400"><a:solidFill><a:srgbClr val="336699"/></a:solidFill></a:defRPr></a:lvl1pPr></p:defaultTextStyle>' });
    expect(paras(d.slides[0].shapes[0])[0]).toMatchObject({ sz: 14, c: "#336699" });
    expect(paras(d.slides[0].shapes[0])[0].bu).toBeUndefined();
  });

  test("python-pptx's habit: an empty placeholder draws nothing, and one with text and no position takes its layout's", async () => {
    const d = await read(sp({ name: "Empty", ph: 'type="title"', paras: "<a:p/>" }) + sp({ name: "Filled", ph: 'idx="1"', paras: para(run("Only this")) }));
    expect(d.slides[0].shapes).toHaveLength(1);
    expect(d.slides[0].shapes[0]).toMatchObject({ x: 838200, y: 1825625 });
  });

  test("a placeholder prompt in a layout or master is never drawn", async () => {
    const d = await read(title("T"));
    expect(d.layers).toEqual([]);
    expect(JSON.stringify(d)).not.toContain("Click to edit");
  });
});

describe("paragraphs and runs", () => {
  test("bold, italic, underline, strike, size, color and a raised run", async () => {
    const d = await read(sp({ txBox: true, box: [0, 0, 100, 100], paras: para(run("a", 'b="1" i="1" u="sng" strike="sngStrike" sz="2000" baseline="30000"') + run("b", `<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>`)) }));
    const [r1, r2] = paras(d.slides[0].shapes[0])[0].runs;
    expect(r1).toMatchObject({ t: "a", b: true, i: true, u: true, s: true, sz: 20, v: 1 });
    expect(r2).toMatchObject({ t: "b", c: "#ff0000" });
  });

  test("runs of one look are one run, and a line break stays a break", async () => {
    const d = await read(sp({ txBox: true, box: [0, 0, 100, 100], paras: para(run("ab") + run("cd") + "<a:br/>" + run("ef")) }));
    expect(paras(d.slides[0].shapes[0])[0].runs.map((r) => r.t)).toEqual(["abcd", "\n", "ef"]);
  });

  test("text is unescaped, and never markup", async () => {
    const d = await read(sp({ txBox: true, box: [0, 0, 100, 100], paras: para(run("a &lt;b&gt; &amp; &#169;")) }));
    expect(paras(d.slides[0].shapes[0])[0].runs[0].t).toBe("a <b> & \u00a9");
  });

  test("only a web or mail address is a link", async () => {
    const link = (id: string) => `<a:hlinkClick r:id="${id}"/>`;
    const rels = linkRel("rIdA", "https://example.com/x") + linkRel("rIdB", "javascript:alert(1)") + linkRel("rIdC", "mailto:a@b.co") + linkRel("rIdD", "file:///etc/passwd");
    const d = await read(sp({ txBox: true, box: [0, 0, 100, 100], paras: para(["rIdA", "rIdB", "rIdC", "rIdD"].map((id) => run(id, link(id))).join(" ").replace(/<\/a:r> <a:r>/g, "</a:r><a:r>")) }), { slideRels: { 0: rels } });
    const runs = paras(d.slides[0].shapes[0])[0].runs;
    expect(runs.map((r) => r.href)).toEqual(["https://example.com/x", undefined, "mailto:a@b.co", undefined]);
  });

  test("a bullet named in a symbol font is the character it stands for, and one written as an entity is read", async () => {
    const lst = '<a:lvl1pPr marL="342900" indent="-342900"><a:buFont typeface="Wingdings"/><a:buChar char="&#167;"/></a:lvl1pPr>';
    const d = await read(sp({ txBox: true, box: [0, 0, 100, 100], lst, paras: para(run("x")) }));
    expect(paras(d.slides[0].shapes[0])[0].bu?.t).toBe("\u25aa");
  });

  test("numbering counts on, restarts after a plain paragraph, and keeps the outer count through an inner list", async () => {
    const num = (type: string) => `<a:pPr marL="342900" indent="-342900"><a:buFont typeface="+mj-lt"/><a:buAutoNum type="${type}"/></a:pPr>`;
    const inner = '<a:pPr lvl="1" marL="685800" indent="-228600"><a:buAutoNum type="alphaLcParenR"/></a:pPr>';
    const d = await read(sp({ txBox: true, box: [0, 0, 100, 100], paras: para(run("a"), num("arabicPeriod")) + para(run("b"), inner) + para(run("c"), inner) + para(run("d"), num("arabicPeriod")) + para(run("plain"), '<a:pPr><a:buNone/></a:pPr>') + para(run("e"), num("romanUcPeriod")) + para(run("f"), num("romanUcPeriod")) }));
    expect(paras(d.slides[0].shapes[0]).map((p) => p.bu?.t)).toEqual(["1.", "a)", "b)", "2.", undefined, "I.", "II."]);
  });

  test("a bullet follows the color of the first run unless it names its own", async () => {
    const white = '<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>';
    const d = await read(bodyOf(para(run("Light", white)), para(run("Plain")), para(run("Own", white), '<a:pPr><a:buClr><a:srgbClr val="FF0000"/></a:buClr><a:buChar char="&#8226;"/></a:pPr>')));
    expect(paras(d.slides[0].shapes[0]).map((p) => p.bu?.c)).toEqual(["#ffffff", undefined, "#ff0000"]);
  });

  test("an empty paragraph has no bullet and keeps its height", async () => {
    const d = await read(bodyOf(para(run("one")), '<a:p><a:endParaRPr sz="1000"/></a:p>', para(run("two"))));
    const p = paras(d.slides[0].shapes[0]);
    expect(p.map((x) => x.runs.length)).toEqual([1, 0, 1]);
    expect(p[1].bu).toBeUndefined();
    expect(p[1].sz).toBe(10);
  });

  test("a stated autofit scales the sizes and the line spacing, and no stated scale leaves them", async () => {
    const d = await read(sp({ ph: 'idx="1"', body: 'anchor="t"', paras: para(run("x")) }).replace("<a:bodyPr anchor=\"t\"/>", '<a:bodyPr><a:normAutofit fontScale="62500" lnSpcReduction="20000"/></a:bodyPr>') + sp({ ph: 'idx="1"', paras: para(run("y")) }));
    expect(paras(d.slides[0].shapes[0])[0]).toMatchObject({ sz: 17.5, line: 0.7 });
    expect(paras(d.slides[0].shapes[1])[0].sz).toBe(28);
  });

  test("theme fonts and typefaces map to the three stacks the page has", async () => {
    const d = await read(sp({ txBox: true, box: [0, 0, 100, 100], paras: para(run("a", '<a:latin typeface="Georgia"/>') + run("b", '<a:latin typeface="Consolas"/>') + run("c", '<a:latin typeface="+mj-lt"/>')) }));
    expect(paras(d.slides[0].shapes[0])[0].runs.map((r) => r.f)).toEqual(["serif", "mono", undefined]);
  });

  test("a slide number field in a master shows the number of the slide it is drawn on, and so does one in a slide, whatever the file saved beside it", async () => {
    const fld = `<a:fld id="{1}" type="slidenum"><a:rPr lang="en-US"/><a:t>&#8249;#&#8250;</a:t></a:fld>`;
    const master = masterOf(sp({ name: "Number", txBox: true, box: [0, 0, 100, 100], paras: `<a:p>${fld}</a:p>` }));
    const d = await read(sp({ txBox: true, box: [0, 0, 100, 100], paras: `<a:p><a:fld id="{2}" type="slidenum"><a:rPr/><a:t>7</a:t></a:fld></a:p>` }), { master });
    expect(d.layers[0][0].k === "sp" && d.layers[0][0].text!.paras[0].runs[0]).toMatchObject({ n: true });
    expect(paras(d.slides[0].shapes[0])[0].runs).toEqual([{ t: "", n: true }]);
  });

  test("an equation is a mark, not text", async () => {
    const d = await read(sp({ txBox: true, box: [0, 0, 100, 100], paras: `<a:p>${run("a")}<mc:AlternateContent><mc:Choice Requires="a14"><a14:m/></mc:Choice><mc:Fallback>${run("fallback")}</mc:Fallback></mc:AlternateContent></a:p>` }));
    expect(paras(d.slides[0].shapes[0])[0].runs.map((r) => r.eq ?? r.t)).toEqual(["a", true]);
  });
});

describe("colors", () => {
  test("a theme color goes through the master's map, lighter and darker by luminance, tinted, shaded and see-through", async () => {
    const fill = (inner: string) => sp({ box: [0, 0, 10, 10], fill: `<a:solidFill><a:schemeClr val="accent1">${inner}</a:schemeClr></a:solidFill>` });
    const d = await read(fill("") + fill('<a:lumMod val="50000"/>') + fill('<a:lumMod val="20000"/><a:lumOff val="80000"/>') + fill('<a:tint val="40000"/>') + fill('<a:shade val="50000"/>') + fill('<a:alpha val="50000"/>') + sp({ box: [0, 0, 10, 10], fill: scheme("bg1") }) + sp({ box: [0, 0, 10, 10], fill: scheme("tx2") }));
    const colors = d.slides[0].shapes.map((s) => (s.k === "sp" && s.fill?.k === "solid" ? s.fill.c : undefined));
    expect(colors[0]).toBe("#4472c4");
    expect(colors[1]).toBe("#203864");
    expect(colors[2]).toBe("#dae3f3");
    expect(colors[3]).toBe("#b4c7e7");
    expect(colors[4]).toBe("#223962");
    expect(colors[5]).toBe("rgba(68,114,196,0.5)");
    expect(colors[6]).toBe("#ffffff");
    expect(colors[7]).toBe("#44546a");
  });

  test("a master that maps background and text the other way round is followed", async () => {
    const master = masterOf().replace('bg1="lt1" tx1="dk1"', 'bg1="dk1" tx1="lt1"');
    const d = await read(sp({ box: [0, 0, 10, 10], fill: scheme("bg1") }), { master });
    expect(d.slides[0].shapes[0].k === "sp" && d.slides[0].shapes[0].fill).toEqual({ k: "solid", c: "#000000" });
  });

  test("an autoshape with no fill of its own takes the theme's, in the color its style names", async () => {
    const style = '<p:style><a:lnRef idx="2"><a:schemeClr val="accent2"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></p:style>';
    const d = await read(sp({ box: [0, 0, 1000, 1000], geom: "rect", style, paras: para(run("White on blue")) }));
    const s = d.slides[0].shapes[0];
    expect(s.k === "sp" && s.fill).toEqual({ k: "solid", c: "#4472c4" });
    expect(s.k === "sp" && s.ln).toMatchObject({ c: "#ed7d31", w: 12700 });
    expect(paras(s)[0].c).toBe("#ffffff");
  });

  test("a gradient keeps its stops, its angle and a circular path", async () => {
    const grad = (path: string) => `<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst>${path}</a:gradFill>`;
    const d = await read(sp({ box: [0, 0, 10, 10], fill: grad('<a:lin ang="5400000"/>') }) + sp({ box: [0, 0, 10, 10], fill: grad('<a:path path="circle"/>') }));
    expect(d.slides[0].shapes[0].k === "sp" && d.slides[0].shapes[0].fill).toEqual({ k: "grad", deg: 180, stops: [[0, "#ff0000"], [100, "#0000ff"]] });
    expect(d.slides[0].shapes[1].k === "sp" && d.slides[0].shapes[1].fill).toMatchObject({ k: "grad", radial: true });
  });

  test("a color that is not a color is no color, and never a style", async () => {
    const d = await read(sp({ box: [0, 0, 10, 10], fill: '<a:solidFill><a:srgbClr val="red;background:url(x)"/></a:solidFill>' }) + sp({ box: [0, 0, 10, 10], fill: '<a:solidFill><a:schemeClr val="nope"/></a:solidFill>' }));
    expect(d.slides[0].shapes).toHaveLength(0);
  });
});

void solid;
void imageRel;
