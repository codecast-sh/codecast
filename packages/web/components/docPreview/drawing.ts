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
      case "a:blip":
        addImage(st, sc.attr("r:embed"), sc.attr("r:link"), alt, w, h);
        w = h = undefined;
        break;
      case "v:imagedata":
        addImage(st, sc.attr("r:id") ?? sc.attr("o:relid"), sc.attr("r:link"), altOf(sc.attr("o:title")));
        break;
      case "c:chart":
      case "cx:chart":
        put(st, { k: "ph", what: "chart" });
        break;
      case "dgm:relIds":
        put(st, { k: "ph", what: "diagram" });
        break;
      case "m:oMath":
      case "m:oMathPara":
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
        }
        break;
      }
    }
  }
}
