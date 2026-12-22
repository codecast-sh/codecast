// What a spreadsheet preview will carry. A file an agent sends, or one sitting
// in a vault, is not trusted: every number here bounds a cost the file chooses.
// Past a cap the grid shows the part that fits and says how much is missing
// (rows, columns), or declines the file (bytes) and leaves Download.

/** Bytes of the file itself, refused before anything is fetched or parsed. */
export const SHEET_PREVIEW_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Rows and columns the grid keeps; the rest is counted so the footer can say how many. */
export const SHEET_PREVIEW_MAX_ROWS = 5_000;
export const SHEET_PREVIEW_MAX_COLS = 100;
/** Text one cell keeps. */
export const SHEET_PREVIEW_MAX_CELL_CHARS = 5_000;
/**
 * What a whole workbook keeps, whatever its parts claim. Rows, columns and
 * cell text are capped one by one, which still lets 500 sheets of full
 * 5,000-char cells through, so the total is capped too: cells with text, the
 * characters in them, the sheets listed, the links. A sheet that runs past the
 * budget stops at its last whole row and the footer says what was left out.
 */
export const SHEET_PREVIEW_MAX_CELLS = 500_000;
export const SHEET_PREVIEW_MAX_CHARS = 10_000_000;
export const SHEET_PREVIEW_MAX_SHEETS = 50;
export const SHEET_PREVIEW_MAX_LINKS = 5_000;
/**
 * A workbook is a zip. These bound what it may inflate to, whatever the
 * directory claims: parts in the file, bytes of one part, bytes of all parts
 * read together. An ordinary 10 MB workbook inflates to a few times that.
 */
export const SHEET_PREVIEW_ZIP = { entries: 1_000, entryBytes: 48 * 1024 * 1024, totalBytes: 96 * 1024 * 1024 } as const;
/** A parse that runs this long is cut off; the tab never waits on a file. */
export const SHEET_PREVIEW_PARSE_TIMEOUT_MS = 30_000;
/** A download that sends no byte for this long is given up on. */
export const SHEET_PREVIEW_STALL_MS = 30_000;
