// A closed picture: uploaded with `cast image --closed`, it opens only for
// signed-in people of the workspace its session belongs to. Its address is a
// page of the web app, never a storage address, so holding it grants nothing.
// Server, CLI, web and phone recognise that address and spell the route it is
// read from here.

/** What `cast image` makes when neither --closed nor --open is given. The one switch for the default. */
export const DEFAULT_PICTURE_KIND: "open" | "closed" = "open";

/** The path of the page a closed picture's address opens. */
export const CLOSED_PICTURE_PAGE = "/i/";
/** The route its bytes come from: GET <prefix><token> with the reader's sign-in in a header. */
export const CLOSED_PICTURE_ROUTE = "/cli/pictures/";
export const CLOSED_PICTURE_UPLOAD_PATH = "/cli/closed-pictures/upload";
export const CLOSED_PICTURE_REMOVE_PATH = "/cli/closed-pictures/remove";

const TOKEN = /^[0-9a-f]{32}$/;
export const isClosedPictureToken = (token: string): boolean => TOKEN.test(token);

/** The hosts that serve the web app, so a look-alike path on another site stays an ordinary picture. */
const WEB_ORIGIN = /^https?:\/\/(?:(?:[a-z0-9-]+\.)?codecast\.sh|localhost|127\.0\.0\.1)(?::\d+)?$/i;
// Read by pattern: React Native's own URL class does not parse these reliably.
const ADDRESS = /^(https?:\/\/[^/?#\s@]+)?\/i\/([0-9a-f]{32})\/?(?:[?#]\S*)?$/i;

/**
 * The token in a closed picture's address, or null for any other address.
 * `origin` adds the web origin of a self-hosted server.
 */
export function closedPictureToken(address: string | null | undefined, origin?: string | null): string | null {
  const m = address?.trim().match(ADDRESS);
  if (!m) return null;
  const own = !m[1] || WEB_ORIGIN.test(m[1]) || m[1].toLowerCase() === origin?.replace(/\/+$/, "").toLowerCase();
  return own ? m[2].toLowerCase() : null;
}

// A whole address: a token that runs on, has a file's extension or a further
// path is some other address, and so is a bare /i/ with a path or host before it.
const IN_TEXT = /(https?:\/\/[^\s"'<>()\[\]\\]+)?\/i\/[0-9a-f]{32}(?![\w%-]|\.\w|\/[\w.%-])/gi;
const STARTS_A_PATH = /[\s"'`=(,;>\[]/;

/** Every closed picture address a text names, each once, as written. */
export function closedPictureAddresses(text: string, origin?: string | null): string[] {
  const found = [...text.matchAll(IN_TEXT)].filter((m) => m[1] || !m.index || STARTS_A_PATH.test(text[m.index - 1]));
  return [...new Set(found.map((m) => m[0]))].filter((address) => closedPictureToken(address, origin));
}
