// A Word document as the preview draws it: a small typed tree of plain data,
// made in the worker and sent whole. Text is always a string the component puts
// in as a React text child; nothing here is markup, and every number is clamped
// by the reader. Breaks and tabs are characters of the text (the page draws it
// with `white-space: pre-wrap`), so a run is one string.
import type { PaletteColor } from "@codecast/shared/artifacts/sheets";

/** What an element the preview cannot draw is called, for the placeholder that stands in for it. */
export type Placeholder = "chart" | "equation" | "object" | "diagram" | "svg" | "emf" | "wmf" | "image" | "tooLarge" | "linked" | "nested" | "embedded" | "ink";

export type Inline =
  | {
      k: "t";
      text: string;
      b?: true;
      i?: true;
      u?: true;
      s?: true;
      /** Superscript or subscript. */
      v?: "sup" | "sub";
      /** Text color and highlight or shading, snapped to the sheet's palette (the theme decides what each looks like). */
      c?: PaletteColor;
      f?: PaletteColor;
      /** Only http, https and mailto addresses survive the reader. */
      href?: string;
      /** East Asian pronunciation guide over the text. */
      rt?: string;
    }
  /** An image: `at` indexes `DocPreviewData.images`; width and height are the size the document gave it, in px. */
  | { k: "img"; at: number; alt: string; w?: number; h?: number }
  | { k: "ph"; what: Placeholder; alt?: string }
  /** A footnote or endnote mark; `n` is the note's place among all the notes (what ties the mark to its note), `label` what the mark says (a footnote counts 1, 2, an endnote i, ii), and `first` marks the first mention of that note (the one the note links back to). */
  | { k: "fn"; n: number; label: string; first?: true };

export type ListInfo = { ordered: boolean; level: number; label: string };

export type Para = {
  k: "p";
  /** 1 to 6 for a heading. */
  h?: number;
  align?: "start" | "center" | "end" | "justify";
  /** Right to left (`w:bidi`). */
  rtl?: true;
  /** Indents in px: left, right, and the first line's (negative hangs). */
  ind?: { l?: number; r?: number; f?: number };
  list?: ListInfo;
  runs: Inline[];
};

export type Cell = { blocks: Block[]; span?: number; rowSpan?: number; fill?: PaletteColor };
export type Row = { head?: true; cells: Cell[] };

export type Block =
  | Para
  | { k: "table"; rows: Row[] }
  /** A page break, drawn as a rule. */
  | { k: "pb" }
  /** The content of a text box, drawn as a box after the paragraph it sat in. */
  | { k: "box"; blocks: Block[] }
  | { k: "ph"; what: Placeholder };

/** An image's bytes as the file holds them, and what they are (found by their first bytes, never their name). */
export type DocImage = { bytes: Uint8Array; type: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; w: number; h: number };

/** What a document holds that the page does not draw, by what to tell the reader: the page lists them in this order. */
export const LEFT_KINDS = ["headers", "footers", "comments", "shapes", "images", "other"] as const;
export type Left = (typeof LEFT_KINDS)[number];

export type DocPreviewData = {
  blocks: Block[];
  /** Footnotes then endnotes, each in the order they are first mentioned, each series counted on its own. */
  notes: Array<{ n: number; label: string; blocks: Block[] }>;
  images: DocImage[];
  /** The reader stopped before the end of the document (a cap), or cut a run's text. */
  cut: boolean;
  /** What the document holds that is not drawn and not a placeholder: the page says so, with Download beside it. Empty for an ordinary document. */
  left: Left[];
};
