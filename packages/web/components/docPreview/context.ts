// What one read of a document keeps track of: the budgets it spends, the looks
// it resolves, the fields and notes and images it meets along the way. Every
// budget is spent as the reader goes, never counted afterwards, and spending
// past one throws `Cut`, which the reader catches at a whole block.
import { PREVIEW_MAX_HREF } from "../filePreview/limits";
import { decodedTarget, partPath, type Rel } from "../filePreview/parts";
import { safeLink } from "../filePreview/safeLink";
import { Cut, type Events } from "../filePreview/xml";
import {
  DOC_PREVIEW_MAX_BLOCKS,
  DOC_PREVIEW_MAX_CELLS,
  DOC_PREVIEW_MAX_CHARS,
  DOC_PREVIEW_MAX_IMAGE_USES,
  DOC_PREVIEW_MAX_NOTES,
  DOC_PREVIEW_MAX_PARA_ITEMS,
  DOC_PREVIEW_MAX_RUNS,
} from "./limits";
import type { Cell, Inline, Row } from "./model";
import type { Numbering } from "./numbering";
import type { Styles } from "./styles";

export type Field = { phase: "instr" | "result"; instr: string; href?: string };
export type NoteKind = "footnote" | "endnote";

export class Ctx {
  /** The read stopped short, or cut a run's text. */
  cut = false;
  nest = 0;
  private blocks = DOC_PREVIEW_MAX_BLOCKS;
  private chars = DOC_PREVIEW_MAX_CHARS;
  private runs = DOC_PREVIEW_MAX_RUNS;
  private imageUseCount = 0;
  private cells = DOC_PREVIEW_MAX_CELLS;
  /** Open fields, innermost last; one nested past the limit is counted, not kept. */
  fields: Field[] = [];
  fieldOverflow = 0;
  /** Notes in the order they are first mentioned. */
  notes = new Map<string, number>();
  noteOrder: Array<{ kind: NoteKind; id: string }> = [];
  /** The inline images that point at each image part, so a part that cannot be shown turns all of them into placeholders. */
  imageUses = new Map<string, Array<Extract<Inline, { k: "img" }>>>();
  /** The relationships of the part being read, and the folder it sits in. */
  rels = new Map<string, Rel>();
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

  /** Whether a nesting level may be entered: past the limit the element is stepped over. */
  enter(): boolean {
    if (this.nest >= 48) return false;
    this.nest++;
    return true;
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
    return rel?.external && rel.target.length <= PREVIEW_MAX_HREF ? safeLink(rel.target) : undefined;
  }

  /** The number a note is shown with, giving it the next when it is new (`first`); undefined once a document has more notes than are kept. */
  noteNumber(kind: NoteKind, id: string): { n: number; first: boolean } | undefined {
    const key = `${kind}:${id}`;
    const known = this.notes.get(key);
    if (known !== undefined) return { n: known, first: false };
    if (this.noteOrder.length >= DOC_PREVIEW_MAX_NOTES) return undefined;
    this.noteOrder.push({ kind, id });
    this.notes.set(key, this.noteOrder.length);
    return { n: this.noteOrder.length, first: true };
  }

  /** The path of the image part a relationship names, and whether the image is kept: a document with more images than are kept shows the rest as placeholders. */
  imagePart(id: string | undefined): { part?: string; linked?: boolean } {
    const rel = id === undefined ? undefined : this.rels.get(id);
    if (!rel) return {};
    if (rel.external) return { linked: true };
    const part = partPath(this.dir, decodedTarget(rel.target));
    if (!part) return {};
    if (!this.imageUses.has(part) && this.imageUses.size >= this.maxImages) return {};
    // Each place an image is drawn is an element of the page, so the places are capped as well as the parts.
    if (++this.imageUseCount > DOC_PREVIEW_MAX_IMAGE_USES) return {};
    return { part };
  }
}
