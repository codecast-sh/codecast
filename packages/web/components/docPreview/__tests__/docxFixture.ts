// Test fixtures: a .docx built from XML strings, so a test can write the files a
// real writer never would (a part that inflates past what its directory claims,
// nesting a million deep, a hyperlink to a script). The zip writer is the
// spreadsheet tests'.
import { zipOf, type FixturePart } from "../../sheetPreview/__tests__/xlsxFixture";

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export type DocxParts = {
  styles?: string;
  numbering?: string;
  footnotes?: string;
  endnotes?: string;
  /** Relationships of the document: `<Relationship .../>` elements. */
  rels?: string;
  /** Extra parts by path (images under word/media). */
  parts?: Record<string, string | Uint8Array | FixturePart>;
};

/** A document whose body is the given XML (blocks), with the parts every reader needs around it. */
export function docxOf(body: string, extra: DocxParts = {}): Uint8Array {
  const rels = [
    extra.styles ? `<Relationship Id="rIdStyles" Type="${REL}/styles" Target="styles.xml"/>` : "",
    extra.numbering ? `<Relationship Id="rIdNum" Type="${REL}/numbering" Target="numbering.xml"/>` : "",
    extra.footnotes ? `<Relationship Id="rIdFoot" Type="${REL}/footnotes" Target="footnotes.xml"/>` : "",
    extra.endnotes ? `<Relationship Id="rIdEnd" Type="${REL}/endnotes" Target="endnotes.xml"/>` : "",
    extra.rels ?? "",
  ].join("");
  const parts: Record<string, string | Uint8Array | FixturePart> = {
    "_rels/.rels": `<Relationships><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/document.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${body}</w:body></w:document>`,
    "word/_rels/document.xml.rels": `<Relationships>${rels}</Relationships>`,
  };
  if (extra.styles) parts["word/styles.xml"] = `<w:styles ${W}>${extra.styles}</w:styles>`;
  if (extra.numbering) parts["word/numbering.xml"] = `<w:numbering ${W}>${extra.numbering}</w:numbering>`;
  if (extra.footnotes) parts["word/footnotes.xml"] = `<w:footnotes ${W}>${extra.footnotes}</w:footnotes>`;
  if (extra.endnotes) parts["word/endnotes.xml"] = `<w:endnotes ${W}>${extra.endnotes}</w:endnotes>`;
  return zipOf({ ...parts, ...extra.parts });
}

/** The same document with its document part's bytes replaced (a part too big to write as a string). */
export function docxWithBody(body: string | Uint8Array | FixturePart, extra: DocxParts = {}): Uint8Array {
  return docxOf("", { ...extra, parts: { ...extra.parts, "word/document.xml": body } });
}

export const NS = W;

// ── Small builders ──────────────────────────────────────────────────────────

/** A paragraph of plain runs. */
export const p = (...runs: string[]) => `<w:p>${runs.join("")}</w:p>`;
/** A paragraph with properties. */
export const pp = (props: string, ...runs: string[]) => `<w:p><w:pPr>${props}</w:pPr>${runs.join("")}</w:p>`;
/** A run of text, with run properties. */
export const r = (text: string, props = "") => `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`;
export const tbl = (...rows: string[]) => `<w:tbl><w:tblPr/><w:tblGrid/>${rows.join("")}</w:tbl>`;
export const tr = (...cells: string[]) => `<w:tr>${cells.join("")}</w:tr>`;
export const tc = (content: string, props = "") => `<w:tc>${props ? `<w:tcPr>${props}</w:tcPr>` : ""}${content}</w:tc>`;

// ── Image bytes: the smallest valid headers of each kind ────────────────────

const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
/** A PNG header that says it is w x h; the rest is not a picture a decoder would finish, which a size test does not need. */
export const pngOf = (w: number, h: number) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...be32(w), ...be32(h), 8, 6, 0, 0, 0, 0, 0, 0, 0]);
export const jpegOf = (w: number, h: number) => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);
export const gifOf = (w: number, h: number) => Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, w & 255, w >> 8, h & 255, h >> 8, 0, 0, 0]);
export const webpOf = (w: number, h: number) => Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0, 0, 0, 0, 0, (w - 1) & 255, ((w - 1) >> 8) & 255, ((w - 1) >> 16) & 255, (h - 1) & 255, ((h - 1) >> 8) & 255, ((h - 1) >> 16) & 255]);

/** A GIF whose logical screen says one size and whose first frame another (a decoder allocates for the frame). */
export const gifFramed = (screenW: number, screenH: number, frameW: number, frameH: number, at: [number, number] = [0, 0], comments = 0) =>
  Uint8Array.from([
    ...gifOf(screenW, screenH),
    // Empty comment extensions before the frame: a walk that gives up after some number of blocks never reaches it.
    ...Array.from({ length: comments }, () => [0x21, 0xfe, 0]).flat(),
    0x2c, at[0] & 255, at[0] >> 8, at[1] & 255, at[1] >> 8, frameW & 255, frameW >> 8, frameH & 255, frameH >> 8, 0, 2, 0,
  ]);
/** An animated WebP whose canvas says one size and whose frame (an `ANMF` chunk) another. */
export const webpFramed = (canvasW: number, canvasH: number, frameW: number, frameH: number, at: [number, number] = [0, 0], junk = 0) => {
  const le24 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255];
  // A frame's offsets are stored halved; empty chunks before it are padding a bounded walk would give up in.
  const padding = Array.from({ length: junk }, () => [0x4a, 0x55, 0x4e, 0x4b, 0, 0, 0, 0]).flat();
  return Uint8Array.from([...webpOf(canvasW, canvasH), ...padding, 0x41, 0x4e, 0x4d, 0x46, 16, 0, 0, 0, ...le24(at[0] / 2), ...le24(at[1] / 2), ...le24(frameW - 1), ...le24(frameH - 1), 0, 0, 0, 0]);
};

/** The XML of an inline picture that points at a relationship. */
export const picture = (rid: string, alt = "", cx = 952500, cy = 476250) =>
  `<w:r><w:drawing><wp:inline><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="1" name="Picture" descr="${alt}"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="${rid}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
export const imageRel = (id: string, target: string) => `<Relationship Id="${id}" Type="${REL}/image" Target="${target}"/>`;
export const linkRel = (id: string, target: string) => `<Relationship Id="${id}" Type="${REL}/hyperlink" Target="${target}" TargetMode="External"/>`;
