// What one read of a deck spends. Every budget is spent as the reader goes, never counted afterwards, and
// spending past one throws `Cut`, which the reader catches at a whole shape (inside a slide) or a whole slide.
// Everything a file can repeat goes through one of these doors: shapes (own and shown from a master or a
// layout), characters, runs, paragraphs, table cells, picture uses and the places a deck uses a picture.
import { Cut, type Events } from "../filePreview/xml";
import {
  DECK_MAX_CELLS,
  DECK_MAX_CHARS,
  DECK_MAX_DRAWN,
  DECK_MAX_IMAGE_USES,
  DECK_MAX_NEST,
  DECK_MAX_NOTES_TOTAL,
  DECK_MAX_PARAS,
  DECK_MAX_RUNS,
  DECK_MAX_SHAPES,
} from "./limits";

export class Spend {
  /** Something was cut short: a shape, some text, a slide, the rest of the deck. */
  cut = false;
  nest = 0;
  private drawn = DECK_MAX_DRAWN;
  private chars = DECK_MAX_CHARS;
  private runs = DECK_MAX_RUNS;
  private paras = DECK_MAX_PARAS;
  private cells = DECK_MAX_CELLS;
  private uses = DECK_MAX_IMAGE_USES;
  private notes = DECK_MAX_NOTES_TOTAL;
  /** Shapes the slide being read may still keep, and the budget of tags it may still step over. */
  private shapes = DECK_MAX_SHAPES;

  constructor(readonly events: Events) {}

  /** A new slide, layout or master starts: its own shapes are counted from `cap`. */
  begin(cap: number): void {
    this.shapes = cap;
    this.nest = 0;
  }
  /** The door a shape goes through: the part's own cap and the deck's draws. */
  shape(): void {
    if (--this.shapes < 0 || --this.drawn < 0) throw new Cut();
  }
  /** What a slide draws of a master or a layout it shows: `n` shapes, spent from the deck's draws. Returns false when there is no room, and the slide shows none of it. */
  show(n: number): boolean {
    if (this.drawn < n) return false;
    this.drawn -= n;
    return true;
  }
  run(): void {
    if (--this.runs < 0) throw new Cut();
  }
  para(): void {
    if (--this.paras < 0) throw new Cut();
  }
  cell(): void {
    if (--this.cells < 0) throw new Cut();
  }
  /** One place a picture is drawn. A use past the cap is not kept, and the deck says so. */
  use(): boolean {
    if (--this.uses < 0) {
      this.cut = true;
      return false;
    }
    return true;
  }
  /** Room left for text; spending it all ends the read. */
  room(): number {
    if (this.chars <= 0) throw new Cut();
    return this.chars;
  }
  spendChars(n: number): void {
    this.chars -= n;
  }
  /** Characters of speaker notes left in the deck's allowance. */
  noteRoom(): number {
    return Math.max(0, this.notes);
  }
  spendNotes(n: number): void {
    this.notes -= n;
  }
  /** Whether a deck-wide budget is spent, so that no more slides are read. */
  get exhausted(): boolean {
    return this.drawn <= 0 || this.chars <= 0 || this.runs <= 0 || this.paras <= 0 || this.cells <= 0 || this.events.left <= 0;
  }
  /** Whether a nesting level may be entered: past the limit the element is stepped over. */
  enter(): boolean {
    if (this.nest >= DECK_MAX_NEST) return false;
    this.nest++;
    return true;
  }
  leave(): void {
    this.nest--;
  }
}
