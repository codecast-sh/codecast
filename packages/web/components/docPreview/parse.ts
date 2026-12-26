// A Word document as the preview shows it. Pure bytes in, plain data out, so it
// runs the same in the worker and on the main thread (where a browser has no
// workers). Only the parts a reader needs are inflated (the document, its
// styles, numbering, notes and relationships), under the zip limits; an image is
// inflated only when the document uses it and its size and header allow it.
import { failureOf } from "../filePreview/failureOf";
import { SheetFileError, openZip } from "../sheets/xlsxZip";
import { readBody, readNotes } from "./body";
import { Ctx, partPath, readRels, type NoteKind, type Rel } from "./context";
import { imageKindByName, sniffImage } from "./images";
import { holdsContent, readNoteFormats } from "./omitted";
import {
  DOC_PREVIEW_MAX_EVENTS,
  DOC_PREVIEW_MAX_IMAGE_BYTES,
  DOC_PREVIEW_MAX_IMAGE_PIXELS,
  DOC_PREVIEW_MAX_IMAGES,
  DOC_PREVIEW_MAX_IMAGES_TOTAL_BYTES,
  DOC_PREVIEW_MAX_IMAGES_TOTAL_PIXELS,
  DOC_PREVIEW_MAX_SIDE_PARTS,
  DOC_PREVIEW_MAX_SIDE_EVENTS,
  DOC_PREVIEW_ZIP,
} from "./limits";
import { LEFT_KINDS, type Block, type DocImage, type DocPreviewData, type Inline, type Placeholder } from "./model";
import { Numbering } from "./numbering";
import { Styles } from "./styles";
import { Cut, Damaged, Scanner } from "./xml";

export { failureOf };

const notDocx = () => new SheetFileError("This file isn't a valid .docx", "invalid");

/** The relationship of a type: officeDocument, styles, numbering, footnotes. */
const relOfType = (rels: Map<string, Rel>, type: string): string | undefined => {
  for (const rel of rels.values()) if (!rel.external && rel.type.endsWith(`/${type}`)) return rel.target;
  return undefined;
};

/** The targets of every relationship of a type, each once. */
const relsOfType = (rels: Map<string, Rel>, type: string): string[] => {
  const targets = new Set<string>();
  for (const rel of rels.values()) if (!rel.external && rel.type.endsWith(`/${type}`)) targets.add(rel.target);
  return [...targets];
};

/** A part's text by its byte order mark: UTF-16 as Word's older tools and some converters write it, else UTF-8. */
function decode(data: Uint8Array): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data.subarray(2));
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder("utf-16be").decode(data.subarray(2));
  return new TextDecoder().decode(data);
}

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
    return data ? decode(data) : undefined;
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
  const formats = await side(partOf("settings", "word/settings.xml"), readNoteFormats);
  if (formats) for (const kind of ["footnote", "endnote"] as NoteKind[]) ctx.noteFormat[kind] = formats[kind] ?? ctx.noteFormat[kind];
  ctx.rels = rels;
  ctx.dir = dir;
  let blocks: Block[];
  try {
    blocks = readBody(ctx, new Scanner(xml, ctx.events));
  } catch (e) {
    if (e instanceof Damaged) throw notDocx();
    throw e;
  }

  // A body with no block that held text (deleted, or hidden) is not an empty document: what it holds is not shown, and the page says so.
  if (!blocks.length && ctx.seen > 0) ctx.omit();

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
  // A note the file does not hold (no such part, or no such note in it) would be listed blank: the document says it is not all shown.
  if (ctx.noteOrder.some((n) => !bodies.has(`${n.kind}:${n.id}`))) ctx.omit();
  // Footnotes are listed before endnotes, each in the order it was mentioned; a note's `n` is its place in the order of mention.
  const notes = ctx.noteOrder
    .map((n, i) => ({ n: i + 1, label: n.label, kind: n.kind, blocks: bodies.get(`${n.kind}:${n.id}`) ?? [] }))
    .sort((a, b) => (a.kind === b.kind ? a.n - b.n : a.kind === "footnote" ? -1 : 1))
    .map(({ n, label, blocks }) => ({ n, label, blocks }));

  // Headers, footers and comments are not drawn: each kind the file really has something in is named on the page.
  for (const [kind, type] of [["headers", "header"], ["footers", "footer"], ["comments", "comments"]] as const) {
    const targets = relsOfType(rels, type);
    if (targets.length > DOC_PREVIEW_MAX_SIDE_PARTS) ctx.omit(kind);
    for (const target of targets.slice(0, DOC_PREVIEW_MAX_SIDE_PARTS)) {
      if (ctx.left.has(kind)) break;
      let holds: boolean;
      try {
        const partXml = await text(partPath(dir, target));
        holds = partXml !== undefined && holdsContent(new Scanner(partXml, { left: DOC_PREVIEW_MAX_SIDE_EVENTS }), kind === "comments");
      } catch (e) {
        // A part that cannot be read may hold anything.
        if (!(e instanceof Cut || e instanceof Damaged || e instanceof SheetFileError)) throw e;
        holds = true;
      }
      if (holds) ctx.omit(kind);
    }
  }

  // The images the document uses, each read once, each only if it is a picture a browser draws safely.
  const images: DocImage[] = [];
  let spent = 0;
  let pixels = 0;
  for (const [part, uses] of ctx.imageUses) {
    let what: Placeholder = imageKindByName(part);
    let found: DocImage | undefined;
    try {
      let data = zip.has(part) ? await zip.read(part, Math.min(DOC_PREVIEW_MAX_IMAGE_BYTES, DOC_PREVIEW_MAX_IMAGES_TOTAL_BYTES - spent)) : undefined;
      const sniff = data && sniffImage(data);
      if (data && sniff) {
        // Each part counts once, in the order the document first uses it, against what all the pictures together may ask a browser to decode.
        if (sniff.w * sniff.h > DOC_PREVIEW_MAX_IMAGE_PIXELS) what = "tooLarge";
        else if (pixels + sniff.w * sniff.h > DOC_PREVIEW_MAX_IMAGES_TOTAL_PIXELS) {
          what = "tooLarge";
          ctx.omit("images");
        } else {
          pixels += sniff.w * sniff.h;
          // A stored part is a view of the whole file: the image keeps only its own bytes.
          if (data.byteLength !== data.buffer.byteLength) data = data.slice();
          spent += data.length;
          found = { bytes: data, type: sniff.type, w: sniff.w, h: sniff.h };
        }
      }
    } catch (e) {
      if (e instanceof SheetFileError && e.code === "too-large") what = "tooLarge";
    }
    if (found) {
      images.push(found);
      for (const use of uses) use.at = images.length - 1;
    } else for (const use of uses) toPlaceholder(use, what);
  }
  return { blocks, notes, images, cut: ctx.cut || styles.lost || numbering.lost, left: LEFT_KINDS.filter((k) => ctx.left.has(k)) };
}
