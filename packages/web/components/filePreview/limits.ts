// What every file preview shares, whatever the kind of file. A kind's own caps
// (rows, blocks, characters) sit in its limits file beside its reader.

/** Bytes of the file itself, refused before anything is fetched or parsed. */
export const PREVIEW_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** A parse that runs this long is cut off; the tab never waits on a file. */
export const PREVIEW_PARSE_TIMEOUT_MS = 30_000;
/** A download that sends no byte for this long is given up on. */
export const PREVIEW_STALL_MS = 30_000;

// What every Office preview (document, presentation) bounds the same way.

/** A tag longer than this is damage, not a tag. */
export const PREVIEW_MAX_TAG_CHARS = 16_384;
/** Relationships read from one part. */
export const PREVIEW_MAX_RELS = 20_000;
/** Longest address a link may have (what browsers and servers commonly take); a longer one is not a link. */
export const PREVIEW_MAX_HREF = 2_083;
/** Longest alt text kept. */
export const PREVIEW_MAX_ALT = 500;
/** The bytes of one image and of all of them, and the pixels of one (read from its header: a small file can decode to gigabytes). */
export const PREVIEW_MAX_IMAGE_BYTES = 12 * 1024 * 1024;
export const PREVIEW_MAX_IMAGES_TOTAL_BYTES = 32 * 1024 * 1024;
export const PREVIEW_MAX_IMAGE_PIXELS = 50_000_000;
/** The size a file gives an image, in pixels, is clamped to this. */
export const PREVIEW_MAX_IMAGE_DIM = 20_000;
