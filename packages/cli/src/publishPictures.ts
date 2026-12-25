// The pictures of a publish: each one the page shows from Codecast's own storage
// (a `cast image` upload) becomes a file of the page, so whatever locks the page
// locks its pictures too (shared/contracts/pagePictures). The original stays
// where it is. Runs for every publish, since a lock can be added later.
import * as path from "node:path";
import { hashImageBytes } from "./imagePayload.js";
import { fmt } from "./colors.js";
import type { PublishDeps } from "./castApi.js";
import { bundleSizeError, formatBytes, PUBLISH_MAX_BYTES } from "./publishCommand.js";
import type { PublishPayload } from "./publish.js";
import { movePagePictures, pagePicturePath, storedPictureUrls } from "@codecast/shared/contracts/pagePictures";

/** Bundle files that can name a picture. A script's or data file's relative address resolves against the page, the others' against themselves. */
const FILE_RELATIVE = /\.(html?|css|svg)$/i;
const PAGE_RELATIVE = /\.(m?js|json)$/i;

type Picture = { bytes: Buffer; mediaType: string };
// A storage address never changes what it holds, so a --watch republish fetches nothing again.
const fetched = new Map<string, Picture>();

/** The origins this server hands out storage addresses on. */
function storageOrigins(siteUrl: string): string[] {
  const { origin } = new URL(siteUrl);
  return [origin, origin.replace(/\.convex\.site$/, ".convex.cloud")];
}

async function fetchPicture(url: string): Promise<Picture> {
  const held = fetched.get(url);
  if (held) return held;
  // Loaded only for a page that has such a picture: it reaches the sync client.
  const { prepareImage } = await import("./imageCommand.js");
  const { bytes, mediaType } = await prepareImage(url);
  fetched.set(url, { bytes, mediaType });
  return { bytes, mediaType };
}

/** Copy the page's stored pictures into its files and point the page at the
 * copies. One that cannot be copied keeps its address and is named on stderr;
 * it never stops the publish. */
export async function takePictures(deps: PublishDeps, payload: PublishPayload): Promise<void> {
  const origins = storageOrigins(deps.getCliEndpoint().siteUrl);
  const bundle = (payload.files ?? []).filter((f) => f.content_b64 !== undefined).map((f) => ({ file: f, bytes: Buffer.from(f.content_b64!, "base64") }));
  const texts = bundle.filter(({ file }) => FILE_RELATIVE.test(file.path) || PAGE_RELATIVE.test(file.path)).map(({ file, bytes }) => ({ file, text: bytes.toString("utf-8") }));
  const urls = new Set([payload.content ?? "", ...texts.map((t) => t.text)].flatMap((text) => storedPictureUrls(text, origins)));
  if (!urls.size) return;

  const sizes = bundle.map(({ file, bytes }) => ({ path: file.path, size: bytes.byteLength }));
  if (payload.content !== undefined) sizes.push({ path: "", size: Buffer.byteLength(payload.content) });
  const moved = new Map<string, string>();
  const added = new Map<string, { path: string; content_b64: string; from: string[] }>();
  for (const url of urls) {
    try {
      const { bytes, mediaType } = await fetchPicture(url);
      const at = pagePicturePath(hashImageBytes(bytes), mediaType);
      const same = added.get(at);
      if (same) same.from.push(url);
      else if (!sizes.some((s) => s.path === at)) {
        if (bundleSizeError([...sizes, { path: at, size: bytes.byteLength }])) {
          throw new Error(`its ${formatBytes(bytes.byteLength)} would take the page past the ${formatBytes(PUBLISH_MAX_BYTES)} limit`);
        }
        sizes.push({ path: at, size: bytes.byteLength });
        added.set(at, { path: at, content_b64: bytes.toString("base64"), from: [url] });
      }
      moved.set(url, at);
    } catch (err) {
      process.stderr.write(fmt.warning(`picture not copied into the page: ${url} (${err instanceof Error ? err.message : String(err)}). It keeps that address, which opens for anyone who has it, also when the page is locked\n`));
    }
  }
  if (!moved.size) return;
  for (const { file, text } of texts) {
    const up = FILE_RELATIVE.test(file.path) ? "../".repeat(path.posix.normalize(file.path).split("/").length - 1) : "";
    const out = movePagePictures(text, moved, up);
    if (out !== text) file.content_b64 = Buffer.from(out, "utf-8").toString("base64");
  }
  // A single page's text goes as written, and the server points it at the copies
  // it stored (`from`): one too old to store them publishes the page as it was.
  payload.files = [...(payload.files ?? []), ...added.values()];
}
