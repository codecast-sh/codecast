// What one read of a document keeps track of: the budgets it spends, the looks
// it resolves, the fields and notes and images it meets along the way. Every
// budget is spent as the reader goes, never counted afterwards, and spending
// past one throws `Cut`, which the reader catches at a whole block.
import { safeLink } from "../filePreview/safeLink";
import { unescape } from "../filePreview/unescape";
import {
  DOC_PREVIEW_MAX_BLOCKS,
  DOC_PREVIEW_MAX_CELLS,
  DOC_PREVIEW_MAX_CHARS,
  DOC_PREVIEW_MAX_HREF,
  DOC_PREVIEW_MAX_IMAGE_USES,
  DOC_PREVIEW_MAX_NOTES,
  DOC_PREVIEW_MAX_PARA_ITEMS,
  DOC_PREVIEW_MAX_RELS,
  DOC_PREVIEW_MAX_RUNS,
} from "./limits";
import { isIgnored } from "./ignored";
import type { Cell, Inline, Left, Row } from "./model";
import { formatNumber, type Numbering } from "./numbering";
import type { Styles } from "./styles";
import { Cut, type Events, type Scanner } from "./xml";

export type Rel = { target: string; external: boolean; type: string };
/** An open complex field: its instruction, the address it names, what `ctx.seen` stood at when its result began, and the answer a legacy form field holds. */
export type Field = { phase: "instr" | "result"; instr: string; href?: string; seen: number; answer?: string };
export type NoteKind = "footnote" | "endnote";

/** The relationships of a part, and whether some were left out for want of room (a lookup that finds none then says the document was cut). */
export type Rels = Map<string, Rel> & { over?: boolean };

/** The relationships of a part: id to target. Only as many as a document can use are kept. */
export function readRels(sc: Scanner): Rels {
  const rels: Rels = new Map<string, Rel>();
  while (sc.next()) {
    if (sc.type !== 1 || sc.name !== "Relationship") continue;
    const id = sc.attr("Id");
    const target = sc.attr("Target");
    if (id === undefined || target === undefined) continue;
    if (rels.size >= DOC_PREVIEW_MAX_RELS) {
      rels.over = true;
      continue;
    }
    if (target.length > DOC_PREVIEW_MAX_HREF * 2) continue;
    rels.set(id, { target: unescape(target), external: sc.attr("TargetMode") === "External", type: sc.attr("Type") ?? "" });
  }
  return rels;
}

/** The path in the zip a relationship of a part points to, or undefined for one that points out of the zip. */
export function partPath(dir: string, target: string): string | undefined {
  const segments = target.startsWith("/") ? [] : dir.split("/").filter(Boolean);
  for (const s of target.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (!segments.pop()) return undefined;
    } else segments.push(s);
    if (segments.length > 32) return undefined;
  }
  return segments.join("/");
}

/** A target as the zip names its part: a percent-encoded address (a space is `%20`) is decoded; one that is not valid encoding is left as it is. */
function decoded(target: string): string {
  if (!target.includes("%")) return target;
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

export class Ctx {
  /** The read stopped short, or cut a run's text. */
  cut = false;
  /** What the document holds that is not drawn and not a placeholder (see `omit`). */
  readonly left = new Set<Left>();
  /**
   * Counts what the document holds in what has been read: everything shown, and everything that is there and shows nothing (text a
   * tracked change deleted, text a run hides). Two readings of it with the same number between them held nothing, and nothing
   * more: content that shows nothing is not content that holds nothing.
   */
  seen = 0;
  nest = 0;
  private blocks = DOC_PREVIEW_MAX_BLOCKS;
  private chars = DOC_PREVIEW_MAX_CHARS;
  private runs = DOC_PREVIEW_MAX_RUNS;
  private imageUseCount = 0;
  private cells = DOC_PREVIEW_MAX_CELLS;
  /** Open fields, innermost last; one nested past the limit is counted, not kept. */
  fields: Field[] = [];
  fieldOverflow = 0;
  /** Notes in the order they are first mentioned, each with the number it is given and the mark that says it. */
  notes = new Map<string, { n: number; label: string }>();
  noteOrder: Array<{ kind: NoteKind; id: string; label: string }> = [];
  /** How many notes of each kind are numbered so far, and the format each kind counts in. */
  private noteCount: Record<NoteKind, number> = { footnote: 0, endnote: 0 };
  noteFormat: Record<NoteKind, string> = { footnote: "decimal", endnote: "lowerRoman" };
  /** The inline images that point at each image part, so a part that cannot be shown turns all of them into placeholders. */
  imageUses = new Map<string, Array<Extract<Inline, { k: "img" }>>>();
  /** The relationships of the part being read, and the folder it sits in. */
  rels: Rels = new Map<string, Rel>();
  dir = "word";

  constructor(readonly styles: Styles, readonly numbering: Numbering, readonly events: Events, readonly maxImages: number) {}

  spendBlock() { if (--this.blocks < 0) throw new Cut(); }
  spendCell() { if (--this.cells < 0) throw new Cut(); }
  /**
   * The one door an inline item goes through into a paragraph (or any list of them): it spends the budget of items, and a
   * paragraph past its own cap drops the rest of its items and says so. Nothing else pushes to `runs`.
   */
  inline(into: Inline[], item: Inline): void {
    if (into.length >= DOC_PREVIEW_MAX_PARA_ITEMS) {
      this.cut = true;
      return;
    }
    if (--this.runs < 0) throw new Cut();
    into.push(item);
  }
  /** The one door a cell goes through into a row: it spends the budget of cells. Nothing else pushes to `cells`. */
  cell(row: Row, cell: Cell): void {
    this.spendCell();
    row.cells.push(cell);
  }
  /** Room left for text; spending it all ends the read. */
  room(): number {
    if (this.chars <= 0) throw new Cut();
    return this.chars;
  }
  spendChars(n: number) { this.chars -= n; }
  /** Spends characters that are not text (a list label, the alt text of an image, an address) and ends the read when none are left. */
  spend(n: number): void {
    this.chars -= n;
    if (this.chars < 0) throw new Cut();
  }

  /** Whether a nesting level may be entered: past the limit the element is stepped over, and the document says it was cut. */
  enter(): boolean {
    if (this.nest >= 48) {
      this.cut = true;
      return false;
    }
    this.nest++;
    return true;
  }

  /** Notes that something is in the document that the page does not draw. */
  omit(kind: Left = "other"): void {
    this.left.add(kind);
  }
  /**
   * An element the reader reached and has no reading for. Those it leaves out on purpose (`ignored.ts`) pass; any other is
   * something a person could have wanted, and the page says that something is left out.
   */
  unknown(name: string): void {
    if (!isIgnored(name)) this.left.add("other");
  }
  leave() { this.nest--; }

  /** Whether what is being read is a field's instruction, which is never shown. */
  get inInstruction(): boolean {
    return this.fieldOverflow > 0 || this.fields.some((f) => f.phase === "instr");
  }
  get fieldHref(): string | undefined {
    for (let i = this.fields.length - 1; i >= 0; i--) if (this.fields[i].href) return this.fields[i].href;
    return undefined;
  }

  /** The address a relationship gives a link, when it is one a person may be sent to. */
  linkOf(id: string | undefined): string | undefined {
    const rel = id === undefined ? undefined : this.rels.get(id);
    if (!rel && id !== undefined && this.rels.over) this.cut = true;
    return rel?.external && rel.target.length <= DOC_PREVIEW_MAX_HREF ? safeLink(rel.target) : undefined;
  }

  /**
   * The mark a note is shown with, giving it the next of its own kind when it is new (`first`): footnotes count on their own, and so do
   * endnotes. Undefined once a document has more notes than are kept, and the document says it was cut.
   */
  noteNumber(kind: NoteKind, id: string, custom = false): { n: number; label: string; first: boolean } | undefined {
    const key = `${kind}:${id}`;
    const known = this.notes.get(key);
    if (known !== undefined) return { ...known, first: false };
    if (this.noteOrder.length >= DOC_PREVIEW_MAX_NOTES) {
      this.cut = true;
      return undefined;
    }
    // A reference that carries a mark of its own (`w:customMarkFollows`) is neither counted nor numbered: its mark is set when it is read.
    const label = custom ? "" : formatNumber(++this.noteCount[kind], this.noteFormat[kind]);
    this.noteOrder.push({ kind, id, label });
    const got = { n: this.noteOrder.length, label };
    this.notes.set(key, got);
    return { ...got, first: true };
  }

  /** The mark a note with a mark of its own is shown with. */
  setNoteLabel(kind: NoteKind, id: string, label: string): void {
    const known = this.notes.get(`${kind}:${id}`);
    if (!known) return;
    known.label = label;
    const entry = this.noteOrder[known.n - 1];
    if (entry) entry.label = label;
  }

  /** The path of the image part a relationship names, and whether the image is kept: a document with more images than are kept shows the rest as placeholders. */
  imagePart(id: string | undefined): { part?: string; linked?: boolean } {
    const rel = id === undefined ? undefined : this.rels.get(id);
    if (!rel) {
      if (id !== undefined && this.rels.over) this.cut = true;
      return {};
    }
    if (rel.external) return { linked: true };
    const part = partPath(this.dir, decoded(rel.target));
    if (!part) return {};
    if (!this.imageUses.has(part) && this.imageUses.size >= this.maxImages) return {};
    // Each place an image is drawn is an element of the page, so the places are capped as well as the parts.
    if (++this.imageUseCount > DOC_PREVIEW_MAX_IMAGE_USES) return {};
    return { part };
  }
}
