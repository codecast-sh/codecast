// The pictures a published page carries as its own files. `cast image` gives a
// picture an address that opens for anyone who holds it, so a page that shows
// one leaves it readable after the page is locked. `cast publish` copies each
// into the page's files under _pic/, named by its content. The server stores the
// page's text naming that path, and serves the path as an absolute address with
// the reader's gate keys, so the picture opens for exactly who the page does,
// from whichever file of a folder names it.
// A leaf module with no imports: the CLI, the page routes and the editor share it.

const DIR = "_pic";
// Not inside a longer path or word.
const START = "(?<![\\w./-])";
const PICTURE = `${DIR}\\/[0-9a-f]{32}\\.(?:png|jpeg|gif|webp|avif|bmp)`;
const PICTURE_PATH = new RegExp(`^${PICTURE}$`);
const STORED = new RegExp(
  `${START}((https?:\\/\\/[^\\s"'<>()\\/\\\\]+)\\/api\\/storage\\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?![\\w/-])(?:\\?[\\w=&%;.-]+)?`,
  "g",
);

/** A picture path in a page's text, as RegExp source (use with the "g" flag). */
export const PAGE_PICTURE_SOURCE = `${START}${PICTURE}`;

/** Where a page keeps a picture with this content hash (hex) and type (image/png). */
export function pagePicturePath(sha256: string, mediaType: string): string {
  return `${DIR}/${sha256.slice(0, 32)}.${mediaType.slice("image/".length)}`;
}

export function isPagePicturePath(path: string): boolean {
  return PICTURE_PATH.test(path);
}

/** The storage addresses under `origins` that `text` names, each once. */
export function storedPictureUrls(text: string, origins: readonly string[]): string[] {
  const urls = new Set<string>();
  for (const [, url, origin] of text.matchAll(STORED)) if (origins.includes(origin)) urls.add(url);
  return [...urls];
}

/** A folder's files whose text can name a picture. */
export function canNamePictures(path: string): boolean {
  return /\.(html?|css|svg|[cm]?js|json)$/i.test(path);
}

/** The picture paths `text` names, each once. */
export function pagePicturesIn(text: string): string[] {
  return [...new Set(text.match(new RegExp(PAGE_PICTURE_SOURCE, "g")))];
}

/** `text` naming the page's own copy of each address in `moved` (address to path). */
export function movePagePictures(text: string, moved: ReadonlyMap<string, string>): string {
  return text.replace(STORED, (whole, url: string) => (moved.has(url) ? moved.get(url)! : whole));
}

/** A page's text as served: each picture path as an address under `base` (ending in a slash), `query` carrying the gate keys. */
export function addressPagePictures(text: string, base: string, query: string): string {
  return text.replace(new RegExp(PAGE_PICTURE_SOURCE, "g"), (path) => `${base}${path}${query ? `?${query}` : ""}`);
}
