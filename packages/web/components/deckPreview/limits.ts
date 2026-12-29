// What a presentation preview will carry. A deck an agent sends, or one sitting in a vault, is not trusted:
// every number here bounds a cost the file chooses. Past a cap that only cuts the end, the reader stops at a
// whole slide (or a whole shape inside the slide) and the footer says so, with Download beside it; a cap on
// one thing (a nesting level, a picture) leaves that thing out and reads on. What a slide may DRAW counts
// too: a master shape is read once but drawn on every slide that shows it, so each use is spent as a shape.
// The size of the file, the parse budget and the stall limit are shared by every preview: filePreview/limits.ts.

/** A .pptx is a zip: parts listed, bytes of one part, bytes of all parts read together (XML and images). */
export const DECK_ZIP = { entries: 5_000, entryBytes: 48 * 1024 * 1024, totalBytes: 96 * 1024 * 1024 } as const;
/** Tags stepped over across the whole deck: a few bytes can spell millions of empty elements. */
export const DECK_MAX_EVENTS = 6_000_000;
/** The same for one slide, so one slide of nothing cannot spend the deck's; and for one small part (theme, master, layout, relationships). */
export const DECK_MAX_SLIDE_EVENTS = 300_000;
export const DECK_MAX_SIDE_EVENTS = 300_000;
/** Slides kept. Measured in Chromium, 1,000 slides draw in about a second because only those near the view are drawn in full. */
export const DECK_MAX_SLIDES = 1_000;
/** The highest number a deck may give its first slide (PowerPoint's own limit). */
export const DECK_MAX_FIRST_NUMBER = 9_999;
/** Shapes one slide keeps (a group's children count, a group does too), and shapes one layout or master keeps. */
export const DECK_MAX_SHAPES = 1_500;
export const DECK_MAX_LAYER_SHAPES = 300;
/** Units of drawing (see weight.ts) across the deck: each slide's own shapes plus every master and layout shape it shows, so inheritance cannot multiply past it. */
export const DECK_MAX_DRAWN = 1_000_000;
/** Units (see weight.ts) of text one shape keeps, one table row keeps, and one master or layout keeps in all its shapes: a piece of the page is never much over a frame because of text that cannot be cut. */
export const DECK_MAX_SHAPE_UNITS = 2_000;
export const DECK_MAX_ROW_UNITS = 2_000;
export const DECK_MAX_LAYER_UNITS = 1_000;
/** Layouts and masters read (each once, however many slides use it); a slide past this shows none of the rest. */
export const DECK_MAX_LAYOUTS = 100;
export const DECK_MAX_MASTERS = 10;
/** Times the layers of the deck are read again for a slide whose color map is not the one they were read with (a pair of a layer and a map is read once): a slide past it shows the layer as it was first read. */
export const DECK_MAX_LAYER_VARIANTS = 16;
/** Characters of text across the deck, runs and paragraphs across it, the paragraphs of one shape, the runs of one paragraph, and the characters of one run. */
export const DECK_MAX_CHARS = 3_000_000;
export const DECK_MAX_RUNS = 300_000;
export const DECK_MAX_PARAS = 100_000;
export const DECK_MAX_SHAPE_PARAS = 500;
export const DECK_MAX_PARA_RUNS = 1_000;
export const DECK_MAX_RUN_CHARS = 100_000;
/** Characters of speaker notes: of one slide's, and of all. */
export const DECK_MAX_NOTE_CHARS = 20_000;
export const DECK_MAX_NOTES_TOTAL = 400_000;
/** Table cells across the deck, columns and rows of one table (a span is clamped to the columns left). */
export const DECK_MAX_CELLS = 20_000;
export const DECK_MAX_COLS = 64;
export const DECK_MAX_ROWS = 300;
/** Nesting followed: groups in groups, tables in graphic frames, alternate content, text levels. */
export const DECK_MAX_NEST = 24;
export const DECK_MAX_GROUP_DEPTH = 8;
/** Gradient stops kept, and the list levels PowerPoint has (0 to 8). */
export const DECK_MAX_STOPS = 16;
export const DECK_MAX_LEVEL = 8;
/** Distinct pictures kept, and the places a deck uses one (a picture used ten thousand times is still one picture, but each use is an element). */
export const DECK_MAX_IMAGES = 300;
export const DECK_MAX_IMAGE_USES = 6_000;
/** The slide size is clamped to this (EMU: 914,400 to the inch) and every coordinate to a few slides either side of it. */
export const DECK_MIN_SIDE = 254_000;
export const DECK_MAX_SIDE = 60_000_000;
export const DECK_MAX_COORD = 200_000_000;
/** The largest font a deck may ask for, in points, and the widest outline, in EMU. */
export const DECK_MAX_FONT_PT = 1_000;
export const DECK_MAX_LINE_EMU = 2_000_000;
/** Longest outline text kept for a slide that is not drawn (screen readers and find in page read it). */
export const DECK_MAX_OUTLINE_CHARS = 2_000;
/** Pixels all the pictures of a deck may ask a browser to decode together (each part once): 8 pictures of 49 million pixels. A picture past it is a mark, and the page says pictures are left out. */
export const DECK_MAX_IMAGES_TOTAL_PIXELS = 400_000_000;
/** Comments parts looked into for something a person made. Past it the deck is said to have comments without reading them. */
export const DECK_MAX_SIDE_PARTS = 24;
