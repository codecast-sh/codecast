// What a document preview will carry. A file an agent sends, or one sitting in a
// vault, is not trusted: every number here bounds a cost the file chooses. Past
// a cap that only cuts the end, the reader stops at the last whole block and the
// footer says so, with Download beside it; a cap on one thing (a nesting level,
// an image) leaves that thing out and reads on. The size of the file, the parse
// budget and the stall limit are shared by every preview: filePreview/limits.ts.

/**
 * A .docx is a zip. These bound what it may inflate to, whatever its directory claims: parts listed,
 * bytes of one part, bytes of all parts read together (the XML parts and the images). An ordinary
 * 10 MB document is mostly images, which are stored as they are, and inflates to little more.
 */
export const DOC_PREVIEW_ZIP = { entries: 2_000, entryBytes: 48 * 1024 * 1024, totalBytes: 96 * 1024 * 1024 } as const;
/** Tags the reader steps over, counted over every part it reads (attributes cost nothing extra): a few bytes can spell millions of empty elements. */
export const DOC_PREVIEW_MAX_EVENTS = 6_000_000;
/** The same, for one small part (styles, numbering, relationships), so a part of nothing cannot spend the document's. */
export const DOC_PREVIEW_MAX_SIDE_EVENTS = 400_000;
/** A tag longer than this is damage, not a tag. */
export const DOC_PREVIEW_MAX_TAG_CHARS = 16_384;
/** Blocks kept (paragraphs, tables, rules, boxes, at any depth) and characters of text across the document. */
export const DOC_PREVIEW_MAX_BLOCKS = 50_000;
export const DOC_PREVIEW_MAX_CHARS = 5_000_000;
/**
 * Inline items kept across the document (a piece of text, an image, a note mark, a placeholder: every one goes in through
 * `Ctx.inline`), table cells and rows kept (through `Ctx.cell` and `Ctx.spendCell`), and the items one paragraph may hold.
 * The item numbers are what a page can draw, measured in Chromium: one paragraph of 5,000 items is a 50 ms task and of 20,000
 * a 120 ms one (a paragraph is drawn whole), and a document of 100,000 items draws in the pieces the page draws everything in,
 * in about 2 s and under 1 GB, where 400,000 took 21 s and 2.4 GB. A real document holds a tenth of either.
 */
export const DOC_PREVIEW_MAX_RUNS = 100_000;
export const DOC_PREVIEW_MAX_CELLS = 30_000;
export const DOC_PREVIEW_MAX_PARA_ITEMS = 5_000;
/**
 * Characters and line breaks one paragraph may hold (a paragraph is drawn whole): every character goes in through `addText`,
 * which spends the document's characters and these. Measured in Chromium, a paragraph of 500,000 characters is a 60 ms task
 * and one of 10,000 line breaks a 45 ms one; a plain paragraph of a few hundred thousand characters stays whole.
 */
export const DOC_PREVIEW_MAX_PARA_CHARS = 500_000;
export const DOC_PREVIEW_MAX_PARA_LINES = 10_000;
/**
 * What one paragraph may cost to lay out, in ticks (layout.ts `ticksOf`: a plain character is a tick, a letter of Cyrillic,
 * Greek or Latin Extended two, a tab or a line break a hundred, and a character in a word past 64 characters, a mark or a
 * private-use character eighty). The characters and lines above cap what a plain paragraph holds, and this what text the
 * browser takes longer over holds: 12,000 tabs or 15,000 letters in one unbroken word, and the 500,000 characters of a paragraph of Russian words.
 * Measured in Chromium, none of those is more than about 150 ms.
 */
export const DOC_PREVIEW_MAX_PARA_TICKS = 1_200_000;
/** Columns a row may span in all (Word allows 63), however many cells and spans it says: a table of more is laid out again by every piece drawn after it, and 1,000 columns took 22 s where 64 took 2 s. */
export const DOC_PREVIEW_MAX_COLS = 64;
/** Text one run keeps; the rest is cut before it is unescaped. */
export const DOC_PREVIEW_MAX_RUN_CHARS = 200_000;
/** Footnotes and endnotes kept. */
export const DOC_PREVIEW_MAX_NOTES = 1_000;
/** Nesting the reader follows: a table in a cell in a table, a text box in a text box, fields inside fields, a style based on a style. */
export const DOC_PREVIEW_MAX_TABLE_DEPTH = 4;
export const DOC_PREVIEW_MAX_BOX_DEPTH = 2;
export const DOC_PREVIEW_MAX_FIELD_DEPTH = 8;
export const DOC_PREVIEW_MAX_STYLE_DEPTH = 16;
/** Styles, numbering definitions, numbering instances and relationships read from the small parts. */
export const DOC_PREVIEW_MAX_STYLES = 5_000;
export const DOC_PREVIEW_MAX_NUMBERINGS = 5_000;
export const DOC_PREVIEW_MAX_RELS = 20_000;
/** Cells one cell may span across, rows one may span down, and the deepest list level Word has (0 to 8). */
export const DOC_PREVIEW_MAX_SPAN = 64;
export const DOC_PREVIEW_MAX_ROWSPAN = 1_000;
export const DOC_PREVIEW_MAX_LIST_LEVEL = 8;
/** Pixels an indent may take (a larger one is a mistake, and would leave no room for the text). */
export const DOC_PREVIEW_MAX_INDENT_PX = 400;
/** Places the document draws an image (a part used many times is still one image, but each use is an element). */
export const DOC_PREVIEW_MAX_IMAGE_USES = 1_000;
/** Images kept, the bytes of each and of all of them, and the pixels of one (read from its header: a small file can decode to gigabytes). */
export const DOC_PREVIEW_MAX_IMAGES = 100;
export const DOC_PREVIEW_MAX_IMAGE_BYTES = 12 * 1024 * 1024;
export const DOC_PREVIEW_MAX_IMAGES_TOTAL_BYTES = 32 * 1024 * 1024;
export const DOC_PREVIEW_MAX_IMAGE_PIXELS = 50_000_000;
/**
 * The pixels of every image of a document together (each part once, however many places draw it, in the order the document first
 * uses them): the images past it are placeholders and the page says so. A small file can hold a hundred pictures of 49 megapixels
 * each, and 5 gigapixels of them is more than a tab should be asked to decode. 400 megapixels is 8 such pictures, or 45 pages of a
 * scan at 300 dpi, or 100 photos of 4 megapixels.
 */
export const DOC_PREVIEW_MAX_IMAGES_TOTAL_PIXELS = 400_000_000;
/** The size a document gives an image, in pixels, is clamped to this. */
export const DOC_PREVIEW_MAX_IMAGE_DIM = 20_000;
/** Longest address a link may have (what browsers and servers commonly take); a longer one is not a link. */
export const DOC_PREVIEW_MAX_HREF = 2_083;
/** Entries of a drop-down a form field keeps (Word allows 25), and the longest part of one. */
export const DOC_PREVIEW_MAX_FORM_ENTRIES = 64;
/** Header, footer and comment parts looked at to tell whether the document leaves something out (one past this counts as something). */
export const DOC_PREVIEW_MAX_SIDE_PARTS = 24;
/** Longest alt text kept, and the longest instruction of a field looked at for an address. */
export const DOC_PREVIEW_MAX_ALT = 500;
export const DOC_PREVIEW_MAX_INSTR = 2_400;
