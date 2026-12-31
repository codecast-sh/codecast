// pictures.codecast.sh: sends the bytes of a closed picture
// (packages/convex/convex/closedPictures.ts) to a reader the backend has
// checked, so that no backend function carries them.
//
// GET / with the pass and the reader's proof in headers
// (packages/shared/contracts/picturePass.ts). The pass names the file; it is
// read from the backend's file storage and nowhere else.
//
// Nothing here is logged or kept: no console line, no cache, and the storage
// address appears in no answer. Every reason to refuse gets the same answer.
import { PICTURE_PASS_HEADER, PICTURE_READER_HEADER, PICTURE_STORAGE_BUSY, openPicturePass } from "../../packages/shared/contracts/picturePass";

export type Env = {
  /** Where the files are: the backend's own origin (wrangler.toml). */
  STORAGE_ORIGIN: string;
  PICTURE_PASS_SECRET?: string;
  /** The one before it, while the secret is being changed (wrangler.toml). */
  PICTURE_PASS_SECRET_PREVIOUS?: string;
};

// The app reads from its own origin and no cookie is read, so any origin may ask.
const HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const PREFLIGHT = {
  ...HEADERS,
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": `${PICTURE_PASS_HEADER}, ${PICTURE_READER_HEADER}`,
  "Access-Control-Max-Age": "86400",
};
const refused = () => new Response("Not found", { status: 404, headers: HEADERS });
const busy = () => new Response("Try again", { status: PICTURE_STORAGE_BUSY, headers: HEADERS });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: PREFLIGHT });
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: HEADERS });
    const file = await openPicturePass(
      [env.PICTURE_PASS_SECRET, env.PICTURE_PASS_SECRET_PREVIOUS],
      request.headers.get(PICTURE_PASS_HEADER), request.headers.get(PICTURE_READER_HEADER), Date.now(),
    );
    if (!file) return refused();
    let stored: Response;
    try {
      stored = await fetch(`${env.STORAGE_ORIGIN}/api/storage/${file.file}`, { redirect: "manual", cache: "no-store" });
    } catch {
      return busy();
    }
    if (stored.status !== 200) {
      await stored.body?.cancel();
      return stored.status >= 500 || stored.status === 429 ? busy() : refused();
    }
    // Written new: the storage answer's own headers let anyone cache it for a year.
    const length = stored.headers.get("Content-Length");
    return new Response(stored.body, { status: 200, headers: { ...HEADERS, "Content-Type": file.type, ...(length ? { "Content-Length": length } : {}) } });
  },
};
