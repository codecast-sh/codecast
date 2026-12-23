// What every file preview shares, whatever the kind of file. A kind's own caps
// (rows, blocks, characters) sit in its limits file beside its reader.

/** Bytes of the file itself, refused before anything is fetched or parsed. */
export const PREVIEW_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** A parse that runs this long is cut off; the tab never waits on a file. */
export const PREVIEW_PARSE_TIMEOUT_MS = 30_000;
/** A download that sends no byte for this long is given up on. */
export const PREVIEW_STALL_MS = 30_000;
