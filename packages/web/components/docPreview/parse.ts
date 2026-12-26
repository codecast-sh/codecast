// A Word document as the preview shows it. Pure bytes in, plain data out, so it
// runs the same in the worker and on the main thread (where a browser has no
// workers). Only the parts a reader needs are inflated (the document, its
// styles, numbering, notes and relationships), under the zip limits; an image is
// inflated only when the document uses it and its size and header allow it.
import { failureOf } from "../filePreview/failureOf";
import { loadImage } from "../filePreview/images";
import { decodePart, partPath, readRels, relOfType, type Rel } from "../filePreview/parts";
import { Cut, Damaged, Scanner } from "../filePreview/xml";
import { SheetFileError, openZip } from "../sheets/xlsxZip";
import { readBody, readNotes } from "./body";
import { Ctx } from "./context";
import {
  DOC_PREVIEW_MAX_EVENTS,
  DOC_PREVIEW_MAX_IMAGES,
  DOC_PREVIEW_MAX_SIDE_EVENTS,
  DOC_PREVIEW_ZIP,
} from "./limits";
import type { Block, DocImage, DocPreviewData, Inline, Placeholder } from "./model";
import { Numbering } from "./numbering";
import { Styles } from "./styles";

export { failureOf };

const notDocx = () => new SheetFileError("This file isn't a valid .docx", "invalid");

/** An image that cannot be shown becomes the placeholder that says why. */
function toPlaceholder(use: Extract<Inline, { k: "img" }>, what: Placeholder): void {
  const alt = use.alt;
  for (const key of Object.keys(use)) delete (use as Record<string, unknown>)[key];
  Object.assign(use, { k: "ph", what, ...(alt ? { alt } : {}) });
}

/** Reads a document into blocks. Rejects with a SheetFileError for a file it declines. */
export async function parseDocPreview(bytes: Uint8Array, name: string): Promise<DocPreviewData> {
  if (/\.doc$/i.test(name)) throw new SheetFileError("Old .doc files can't be previewed", "invalid");
  // Every part is listed and none is inflated until it is asked for.
  const zip = openZip(bytes, DOC_PREVIEW_ZIP, () => false, () => true);
  const text = async (path: string | undefined): Promise<string | undefined> => {
    const data = path && zip.has(path) ? await zip.read(path) : undefined;
    return data ? decodePart(data) : undefined;
  };
  /** Something a small part could not give (it inflates past a cap, it is damaged): the document says it is not all there. */
  let sideCut = false;
  /** A small part: damage in it, or a size past the caps, costs the document its looks, not its text. */
  const side = async <T>(path: string | undefined, read: (sc: Scanner) => T): Promise<T | undefined> => {
    try {
      const xml = await text(path);
      if (xml === undefined) return undefined;
      return read(new Scanner(xml, { left: DOC_PREVIEW_MAX_SIDE_EVENTS }));
    } catch (e) {
      if (e instanceof Cut || e instanceof Damaged || e instanceof SheetFileError) {
        sideCut = true;
        return undefined;
      }
      throw e;
    }
  };
  const relsOf = async (part: string) => {
    const slash = part.lastIndexOf("/");
    return (await side(`${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`, readRels)) ?? new Map<string, Rel>();
  };

  const root = await side("_rels/.rels", readRels);
  const target = root && relOfType(root, "officeDocument");
  const main = (target && partPath("", target)) || "word/document.xml";
  if (!zip.has(main)) throw notDocx();
  const dir = main.slice(0, main.lastIndexOf("/"));
  const rels = await relsOf(main);
  const partOf = (type: string, fallback: string) => {
    const t = relOfType(rels, type);
    return (t && partPath(dir, t)) || fallback;
  };
  const styles = (await side(partOf("styles", "word/styles.xml"), (sc) => Styles.read(sc))) ?? new Styles();
  const numbering = (await side(partOf("numbering", "word/numbering.xml"), (sc) => Numbering.read(sc))) ?? new Numbering();

  const xml = await text(main);
  if (xml === undefined) throw notDocx();
  const ctx = new Ctx(styles, numbering, { left: DOC_PREVIEW_MAX_EVENTS }, DOC_PREVIEW_MAX_IMAGES);
  ctx.cut = sideCut;
  ctx.rels = rels;
  ctx.dir = dir;
  let blocks: Block[];
  try {
    blocks = readBody(ctx, new Scanner(xml, ctx.events));
  } catch (e) {
    if (e instanceof Damaged) throw notDocx();
    throw e;
  }

  // The notes the body mentioned: footnotes and endnotes, each from its own part, with its own relationships.
  const bodies = new Map<string, Block[]>();
  for (const [kind, type, tag] of [["footnote", "footnotes", "w:footnote"], ["endnote", "endnotes", "w:endnote"]] as const) {
    const wanted = new Set(ctx.noteOrder.filter((n) => n.kind === kind).map((n) => n.id));
    if (!wanted.size || ctx.events.left <= 0) continue;
    const part = partOf(type, `word/${type}.xml`);
    ctx.fields = [];
    ctx.fieldOverflow = 0;
    try {
      const noteXml = await text(part);
      if (noteXml === undefined) continue;
      ctx.rels = await relsOf(part);
      for (const [id, got] of readNotes(ctx, new Scanner(noteXml, ctx.events), tag, wanted)) bodies.set(`${kind}:${id}`, got);
    } catch (e) {
      // A notes part past a cap, or damaged, costs the document its notes: it says so.
      if (e instanceof Damaged || e instanceof SheetFileError) ctx.cut = true;
      else if (e instanceof Cut) ctx.cut = true;
      else throw e;
    }
  }
  const notes = ctx.noteOrder.map((n, i) => ({ n: i + 1, blocks: bodies.get(`${n.kind}:${n.id}`) ?? [] }));

  // The images the document uses, each read once, each only if it is a picture a browser draws safely.
  const images: DocImage[] = [];
  let spent = 0;
  for (const [part, uses] of ctx.imageUses) {
    const { image, what } = await loadImage(zip, part, spent);
    if (image) {
      spent += image.bytes.length;
      images.push(image);
      for (const use of uses) use.at = images.length - 1;
    } else for (const use of uses) toPlaceholder(use, what);
  }
  return { blocks, notes, images, cut: ctx.cut };
}
