// The pictures a published page carries as its own files. `cast image` gives a
// picture an address that opens for anyone who holds it, so a page that shows
// one leaves it readable after the page is locked. `cast publish` copies each
// into the page's files under _pic/, named by its content. The server stores the
// page's text naming that path, and serves the path as an absolute address with
// the reader's gate keys, so the picture opens for exactly who the page does,
// from whichever file of a folder names it.
// A leaf module with no imports: the CLI, the page routes and the editor share it.

const DIR = "_pic";
// Not inside a longer path or word. The letter of an escape in a script's or
// JSON string ("Look:\nhttps://...") is no word.
const START = "(?:(?<![\\w./-])|(?<=\\\\(?:[bfnrtv]|u[0-9a-fA-F]{4})))";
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

/** Storage addresses under `origins` in forms movePagePictures leaves alone, as written: inside a longer address, without a scheme, or with escaped slashes. */
export function unmovedPictureUrls(text: string, origins: readonly string[]): string[] {
  const rest = text.replace(STORED, (whole, _url, origin: string) => (origins.includes(origin) ? " " : whole));
  const slash = "(?:\\\\?\\/|%2F)";
  const found = origins.flatMap((origin) => {
    const host = origin.replace(/^https?:\/\//, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return rest.match(new RegExp(`(?:https?(?::|%3A))?${slash}{2}${host}${slash}api${slash}storage${slash}[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}`, "gi")) ?? [];
  });
  return [...new Set(found)];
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

/** The end of the tag at `at`: the first ">" outside a quoted attribute value. */
function tagEnd(html: string, at: number): number {
  for (let i = at + 1; i < html.length; i++) {
    if (html[i] === ">") return i + 1;
    if (html[i] !== "=") continue;
    while (/\s/.test(html[i + 1] ?? "")) i++;
    const quote = html[i + 1];
    if (quote !== '"' && quote !== "'") continue;
    const close = html.indexOf(quote, i + 2);
    if (close < 0) return html.length;
    i = close;
  }
  return html.length;
}

/** Html or svg as served. A tag, script or style gets the address with the
 * reader's keys; words the reader sees get it without them, so a screenshot or
 * a copied paragraph of a locked page gives no key away. */
export function addressMarkupPictures(html: string, base: string, query: string): string {
  if (!query || !pagePicturesIn(html).length) return addressPagePictures(html, base, query);
  const parts: string[] = [];
  let at = 0;
  const take = (end: number, keys: string) => {
    parts.push(addressPagePictures(html.slice(at, end), base, keys));
    at = end;
  };
  const markup = /<!--|<(script|style)\b|<[a-z/!?]/gi;
  for (let m = markup.exec(html); m; m = markup.exec(html)) {
    take(m.index, "");
    let end = tagEnd(html, m.index);
    if (m[0] === "<!--") end = html.indexOf("-->", m.index + 4) + 3;
    else if (m[1]) {
      const close = new RegExp(`</${m[1]}`, "gi");
      close.lastIndex = end;
      end = close.exec(html)?.index ?? html.length;
    }
    if (end < at + 3) end = html.length; // a comment nothing closes
    take(end, query);
    markup.lastIndex = end;
  }
  take(html.length, "");
  return parts.join("");
}
