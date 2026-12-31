// A drawing, picture or object inside a run: the image it shows, the text of
// the text box it holds, or a placeholder that names what it is. The element is
// read in one flat pass, so nothing in it can nest the reader deeper.
import { PREVIEW_MAX_ALT, PREVIEW_MAX_IMAGE_DIM } from "../filePreview/limits";
import { unescapeUpTo } from "../filePreview/unescape";
import type { Depth, St } from "./body";
import { put } from "./inline";
import { DOC_PREVIEW_MAX_BOX_DEPTH } from "./limits";
import type { Block, Inline } from "./model";
import type { Ctx } from "./context";
import type { Scanner } from "../filePreview/xml";

/** Text of an alt attribute, within what is kept. */
const altOf = (raw: string | undefined): string => unescapeUpTo(raw ?? "", PREVIEW_MAX_ALT);

/** What a `graphicData` may hold that the reader draws or says it does not: a picture, a chart, a diagram, a shape or a group of them, ink. Any other kind is left out, and the document says so. */
const KNOWN_GRAPHICS = new Set([
  "http://schemas.openxmlformats.org/drawingml/2006/picture",
  "http://schemas.openxmlformats.org/drawingml/2006/chart",
  "http://schemas.openxmlformats.org/drawingml/2006/diagram",
  "http://schemas.openxmlformats.org/drawingml/2006/lockedCanvas",
  "http://schemas.microsoft.com/office/drawing/2014/chartex",
  "http://schemas.microsoft.com/office/word/2010/wordprocessingShape",
  "http://schemas.microsoft.com/office/word/2010/wordprocessingGroup",
  "http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas",
  "http://schemas.microsoft.com/office/word/2010/wordprocessingInk",
]);
/** Shapes of the old markup that draw a figure and no text of their own. */
const VML_SHAPES = new Set(["v:rect", "v:roundrect", "v:oval", "v:line", "v:polyline", "v:arc", "v:curve"]);

/** English Metric Units (914,400 to the inch) to px, within what a page can show. */
function emu(v: string | undefined): number | undefined {
  const n = v === undefined || v.length > 14 ? NaN : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(PREVIEW_MAX_IMAGE_DIM, Math.max(1, Math.round(n / 9525))) : undefined;
}

function addImage(st: St, embed: string | undefined, link: string | undefined, alt: string, w?: number, h?: number): void {
  const { ctx } = st;
  // The alt text is an attribute of every place the picture is drawn: spent as text, once for each.
  if (alt) ctx.spend(alt.length);
  const { part, linked } = ctx.imagePart(embed);
  if (linked || (!embed && link)) put(st, { k: "ph", what: "linked", ...(alt ? { alt } : {}) });
  else if (!part) put(st, { k: "ph", what: "image", ...(alt ? { alt } : {}) });
  else {
    const img: Inline & { k: "img" } = { k: "img", at: -1, alt, ...(w ? { w } : {}), ...(h ? { h } : {}) };
    put(st, img);
    const uses = ctx.imageUses.get(part);
    if (uses) uses.push(img);
    else ctx.imageUses.set(part, [img]);
  }
}

/**
 * Reads the `w:drawing` or `w:pict` the scanner has just opened. The images go into the paragraph as they come;
 * the content of a text box goes after the paragraph, as a block.
 */
export function readDrawing(st: St, readBlocks: (ctx: Ctx, sc: Scanner, out: Block[], d: Depth) => void): void {
  const { ctx, sc } = st;
  if (sc.empty) return;
  const target = sc.depth - 1;
  let w: number | undefined;
  let h: number | undefined;
  let alt = "";
  /** What the drawing held: figures with no text (a line, a rectangle), the ones that hold text, and what was drawn from it. */
  let shapes = 0;
  let texted = 0;
  let drew = 0;
  let unknown = false;
  while (sc.depth > target) {
    if (!sc.next()) return;
    if (sc.type !== 1) continue;
    switch (sc.name) {
      case "wp:extent":
        w = emu(sc.attr("cx"));
        h = emu(sc.attr("cy"));
        break;
      case "wp:docPr":
        alt = altOf(sc.attr("descr") || sc.attr("title"));
        break;
      case "a:graphicData": {
        const uri = sc.attr("uri");
        if (uri !== undefined && !KNOWN_GRAPHICS.has(uri)) unknown = true;
        break;
      }
      case "wps:wsp":
        shapes++;
        break;
      case "wps:txbx":
      case "v:textbox":
        texted++;
        break;
      case "wpi:wpi":
        put(st, { k: "ph", what: "ink" });
        drew++;
        sc.skip();
        break;
      case "a:blip":
        drew++;
        addImage(st, sc.attr("r:embed"), sc.attr("r:link"), alt, w, h);
        w = h = undefined;
        break;
      case "v:imagedata":
        drew++;
        addImage(st, sc.attr("r:id") ?? sc.attr("o:relid"), sc.attr("r:link"), altOf(sc.attr("o:title")));
        break;
      case "c:chart":
      case "cx:chart":
        drew++;
        put(st, { k: "ph", what: "chart" });
        break;
      case "dgm:relIds":
        drew++;
        put(st, { k: "ph", what: "diagram" });
        break;
      case "m:oMath":
      case "m:oMathPara":
        drew++;
        put(st, { k: "ph", what: "equation" });
        sc.skip();
        break;
      // The other branch of a choice the paragraph already took: never read.
      case "mc:Fallback":
        sc.skip();
        break;
      case "w:txbxContent": {
        if (st.d.box >= DOC_PREVIEW_MAX_BOX_DEPTH) {
          put(st, { k: "ph", what: "nested" });
          sc.skip();
          break;
        }
        const blocks: Block[] = [];
        readBlocks(ctx, sc, blocks, { table: st.d.table, box: st.d.box + 1 });
        if (blocks.length) {
          ctx.spendBlock();
          st.after.push({ k: "box", blocks });
          drew++;
        }
        break;
      }
      default:
        if (VML_SHAPES.has(sc.name)) shapes++;
    }
  }
  // A figure with no text of its own, a kind of graphic the reader has no name for, or a drawing that gave nothing at all: left out.
  if (unknown || shapes > texted || (drew === 0 && texted === 0)) ctx.omit("shapes");
}
