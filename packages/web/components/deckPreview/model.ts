// A presentation as the preview draws it: a small typed tree of plain data, made in the worker and sent whole.
// Text is always a string the component puts in as a React text child; nothing here is markup, every number is
// clamped by the reader, and every color is a string the reader built from numbers (#rrggbb or rgba(...)).
// Positions and sizes are EMU in the slide's own coordinates (914,400 to the inch); the page scales them to the
// width it has. A master or layout shape is kept once in `layers` and shown by every slide that lists its layer.
import type { PreviewImage } from "../filePreview/images";

/** What a thing the preview cannot draw is called, for the placeholder that stands in for it. */
export type Placeholder = "chart" | "diagram" | "video" | "audio" | "equation" | "object" | "svg" | "emf" | "wmf" | "image" | "tooLarge" | "linked" | "ink";

export type Fill =
  | { k: "solid"; c: string }
  /** `deg` is the CSS angle; `radial` a circular gradient from the middle. Stops are positions 0 to 100. */
  | { k: "grad"; deg: number; radial?: true; stops: Array<[number, string]> }
  /** A picture that fills the shape; `at` indexes `DeckPreviewData.images`. */
  | { k: "pic"; at: number };

export type Line = { c: string; w: number; dash?: "dash" | "dot" };
export type Face = "sans" | "serif" | "mono";

export type Run = {
  t: string;
  b?: true;
  i?: true;
  u?: true;
  s?: true;
  /** Size in points when it is not the paragraph's, and color and face likewise. */
  sz?: number;
  c?: string;
  f?: Face;
  /** Only http, https and mailto addresses survive the reader. */
  href?: string;
  /** Raised (1) or lowered (-1). */
  v?: 1 | -1;
  /** A slide number field, on the slide or in its master or layout: the page shows the number of the slide it is drawn on. */
  n?: true;
  /** An equation, which is not drawn: the page shows a small mark in its place. */
  eq?: true;
};

export type Bullet = { t: string; c?: string; sz?: number };

export type Para = {
  runs: Run[];
  /** The size, color and face the paragraph's text has unless a run says otherwise. */
  sz: number;
  c: string;
  f: Face;
  algn?: "l" | "c" | "r" | "j";
  /** Left margin and first-line indent in EMU (the indent is negative for a hanging bullet). */
  marL?: number;
  ind?: number;
  bu?: Bullet;
  /** Space before and after in points, and the line height as a multiple of the size. */
  before?: number;
  after?: number;
  line?: number;
  /** The text of the shape or cell was cut after this paragraph: the page ends it with an ellipsis. */
  cut?: true;
};

export type TextBody = {
  paras: Para[];
  anchor: "t" | "c" | "b";
  /** Insets: left, top, right, bottom, in EMU. */
  ins: [number, number, number, number];
  nowrap?: true;
  /** Text that runs top to bottom: turned a quarter (90) or the other way (270), every character on its side, or `"ea"` (eaVert, and mongolianVert and wordArtVert, which are drawn like it) with East Asian characters upright. */
  vert?: 90 | 270 | "ea";
  /** The title of the slide: the page draws it as a heading. */
  head?: true;
};

export type Box = { x: number; y: number; w: number; h: number; rot?: number; fh?: true; fv?: true };

export type Cell = { paras: Para[]; span?: number; rowSpan?: number; fill?: string; head?: true; anchor?: "t" | "c" | "b"; line?: string };
export type Row = { h: number; cells: Cell[] };

export type Shape =
  | (Box & { k: "sp"; geom: "rect" | "round" | "ellipse" | "line"; radius?: number; fill?: Fill; ln?: Line; text?: TextBody })
  /** A picture; `crop` is the fractions cut from each side. */
  | (Box & { k: "pic"; at: number; alt: string; crop?: [number, number, number, number]; geom?: "ellipse" | "round"; ln?: Line })
  | (Box & { k: "tbl"; cols: number[]; rows: Row[] })
  | (Box & { k: "ph"; what: Placeholder; alt?: string });

export type Slide = {
  /** The title, for the label of the slide. */
  title: string;
  /** The number PowerPoint gives the slide, when it is not its place among `slides`. */
  number?: number;
  hidden?: true;
  bg?: Fill;
  /** Indexes into `DeckPreviewData.layers`, drawn first to last under the slide's own shapes. */
  layers: number[];
  shapes: Shape[];
  /** Speaker notes. */
  notes?: string;
};

/**
 * What a deck holds that the page does not show, by kind: comments made on slides, shapes the reader cannot draw, pictures it left out for
 * want of room, and anything else it has no reading for. `LEFT_KINDS` is the order the page names them in.
 */
export const LEFT_KINDS = ["comments", "shapes", "images", "other"] as const;
export type Left = (typeof LEFT_KINDS)[number];

export type DeckPreviewData = {
  /** The slide size in EMU. */
  cx: number;
  cy: number;
  slides: Slide[];
  layers: Shape[][];
  images: PreviewImage[];
  /** The reader stopped before the end (a cap), or cut a shape or some text. */
  cut: boolean;
  /** What the deck holds that is not shown, in the order of `LEFT_KINDS`; empty for an ordinary deck. */
  left: Left[];
  /** A shape is drawn as a plainer one than the deck names: a box for an arrow or a star, a straight line for a curved one. */
  simpler?: true;
  /** The reader stopped before the last slide: slides are missing, and not only a part of one. */
  stopped?: true;
};
