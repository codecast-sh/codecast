// A deck with one of everything the preview draws, written the way PowerPoint writes it: a title slide, bullets at
// three levels, two columns, a picture, a table, shapes with text, a dark slide, notes, a hidden slide and a chart.
// The mount tests and the screenshot script read it.
import { deckOf, frameOf, grp, imageRel, line, linkRel, para, pic, realPng, run, scheme, solid, sp, table, tc, tr, xfrm } from "./deckFixture";

const white = '<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>';
const plain = '<a:lvl1pPr marL="0" indent="0" algn="ctr"><a:buNone/><a:defRPr sz="2400"/></a:lvl1pPr>';
const heading = (text: string, props = "") => sp({ name: "Title", ph: 'type="title"', paras: para(run(text, props)) });
const numbered = '<a:pPr marL="342900" indent="-342900"><a:buFont typeface="+mj-lt"/><a:buAutoNum type="arabicPeriod"/></a:pPr>';
const gradient = '<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="4472C4"/></a:gs><a:gs pos="100000"><a:srgbClr val="70AD47"/></a:gs></a:gsLst><a:lin ang="2700000"/></a:gradFill>';
const connector = (box: [number, number, number, number]) =>
  `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="90" name="Arrow"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrm(...box)}<a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="28575">${solid("7F7F7F")}<a:prstDash val="dash"/></a:ln></p:spPr></p:cxnSp>`;

export const SAMPLE_TITLES = ["Quarterly review", "What changed", "Two columns", "A picture", "Numbers", "Shapes", "After dark", "Chart"];

/** The eight slides, in order. Slide 7 (index 6) has a dark background, slide 8 (index 7) is hidden and has notes. */
export function richDeck(): Uint8Array {
  const slides = [
    sp({ name: "Title", ph: 'type="title"', box: [1524000, 1122363, 9144000, 2387600], body: 'anchor="b"', lst: '<a:lvl1pPr algn="ctr"><a:defRPr sz="6000"/></a:lvl1pPr>', paras: para(run("Quarterly review")) }) +
      sp({ name: "Subtitle", ph: 'idx="1"', box: [1524000, 3602038, 9144000, 1655762], lst: plain, paras: para(run("Operations and finance, Q3")) }),
    heading("What changed") +
      sp({
        name: "Content",
        ph: 'idx="1"',
        paras:
          para(run("Revenue grew in every region")) +
          para(run("Overseas led the quarter"), '<a:pPr lvl="1"/>') +
          para(run("Two new accounts in the second month"), '<a:pPr lvl="2"/>') +
          para(run("Costs stayed flat")) +
          para(run("See the ") + `<a:r><a:rPr lang="en-US"><a:hlinkClick r:id="rIdLink"/></a:rPr><a:t>dashboard</a:t></a:r>`, '<a:pPr marL="0" indent="0"><a:buNone/></a:pPr>') +
          para(run("First step"), numbered) +
          para(run("Second step"), numbered),
      }),
    heading("Two columns") +
      sp({ name: "Left", ph: 'idx="1"', box: [838200, 1825625, 5181600, 4351338], paras: para(run("Wins", 'b="1"')) + para(run("Shipped the importer"), '<a:pPr lvl="1"/>') + para(run("Cut load time in half"), '<a:pPr lvl="1"/>') }) +
      sp({ name: "Right", ph: 'idx="1"', box: [6172200, 1825625, 5181600, 4351338], paras: para(run("Risks", 'b="1"')) + para(run("Two hires still open"), '<a:pPr lvl="1"/>') + para(run("Vendor contract renews in May"), '<a:pPr lvl="1"/>') }),
    heading("A picture") +
      pic("rIdPic", [838200, 1825625, 5181600, 3600000], "A blue to green gradient standing in for a chart") +
      sp({ name: "Caption", txBox: true, box: [6400800, 2400000, 4800600, 2000000], paras: para(run("Figure 1", 'sz="2000" b="1"')) + para(run("The picture is scaled to its box.", 'sz="1800"')) }),
    heading("Numbers") +
      table(
        [838200, 1825625, 10515600, 2200000],
        [3200000, 2400000, 2400000, 2515600],
        [tr([tc("Region"), tc("Q1"), tc("Q2"), tc("Change")]), tr([tc("Europe"), tc("120"), tc("140"), tc("+17%")]), tr([tc("Overseas"), tc("80"), tc("112"), tc("+40%")]), tr([tc("Total, all regions", 'gridSpan="3"'), tc("", 'hMerge="1"'), tc("", 'hMerge="1"'), tc("+27%")])],
      ),
    heading("Shapes") +
      sp({ name: "Plan", box: [838200, 1900000, 2800000, 1400000], geom: "rect", fill: scheme("accent1"), paras: para(run("Plan", `<a:solidFill><a:schemeClr val="bg1"/></a:solidFill>`), '<a:pPr algn="ctr"/>') }) +
      sp({ name: "Build", box: [4000000, 1900000, 2800000, 1400000], geom: "roundRect", fill: solid("ED7D31"), paras: para(run("Build", white), '<a:pPr algn="ctr"/>') }) +
      sp({ name: "Ship", box: [7200000, 1900000, 2800000, 1400000], geom: "ellipse", fill: gradient, ln: line("203864", 38100), paras: para(run("Ship", white), '<a:pPr algn="ctr"/>') }) +
      connector([838200, 3800000, 9000000, 600000]) +
      grp([838200, 4700000, 4000000, 1500000], [0, 0, 400, 150], sp({ name: "g1", box: [0, 0, 190, 150], geom: "rect", fill: solid("FFC000") }) + sp({ name: "g2", box: [210, 0, 190, 150], geom: "rect", fill: solid("5B9BD5") })) +
      sp({ name: "Star", box: [6000000, 4700000, 1500000, 1500000], geom: "star5", fill: solid("A5A5A5") }),
    heading("After dark", white) + sp({ name: "Content", ph: 'idx="1"', paras: para(run("White on dark, as the deck chose", white)) + para(run("The slide keeps its colors in both themes", white), '<a:pPr lvl="1"/>') }),
    heading("Chart") + frameOf("http://schemas.openxmlformats.org/drawingml/2006/chart", [838200, 1825625, 10515600, 4351338]),
  ];
  return deckOf({
    slides,
    bgs: { 6: '<p:bg><p:bgPr><a:solidFill><a:srgbClr val="1F2A44"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>' },
    slideAttrs: { 7: 'show="0"' },
    notes: { 0: "Walk through the three regions.", 7: "Chart to come." },
    slideRels: { 1: linkRel("rIdLink", "https://example.com/dashboard"), 3: imageRel("rIdPic", "../media/gradient.png") },
    parts: { "ppt/media/gradient.png": realPng(96, 54, (x, y) => [40 + x, 90 + y, 200 - x]) },
  });
}
