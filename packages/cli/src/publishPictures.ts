// The pictures of a publish: each one the page shows from Codecast's own storage
// (a `cast image` upload) becomes a file of the page, so whatever locks the page
// locks its pictures too (shared/contracts/pagePictures). The original stays
// where it is. Runs for every publish, since a lock can be added later.
import { hashImageBytes } from "./imagePayload.js";
import { fmt } from "./colors.js";
import type { PublishDeps } from "./castApi.js";
import { bundleSizeError, formatBytes, PUBLISH_MAX_BYTES } from "./publishCommand.js";
import type { PublishPayload } from "./publish.js";
import { entryPath, INLINE_BUDGET_BYTES } from "./publishBudget.js";
import { closedPictureAddresses } from "@codecast/shared/contracts/closedPictures";
import { webBaseUrl } from "./config/readLocalConfig.js";
import { canNamePictures, pagePicturePath, pagePicturesIn, storedPictureUrls, unmovedPictureUrls } from "@codecast/shared/contracts/pagePictures";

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

function warnKept(url: string, why: string): void {
  process.stderr.write(fmt.warning(`picture not copied into the page: ${url} (${why}). It keeps that address, which opens for anyone who has it, also when the page is locked\n`));
}

/** A page has no sign-in to check, so a closed picture cannot show on one. The
 *  publish stops before anything is sent, and says how the picture can go in. */
function refuseClosedPictures(texts: { path: string; text: string }[]): void {
  const named = texts.flatMap((t) => closedPictureAddresses(t.text, webBaseUrl()).map((address) => `  ${address}${t.path ? ` (in ${t.path})` : ""}`));
  if (!named.length) return;
  throw new Error(
    `not published: the page names ${named.length === 1 ? "a closed picture, which opens" : "closed pictures, which open"} only for signed-in people of a workspace:\n${named.join("\n")}\n` +
    `Put the picture's file into the page instead (cast image get <address> saves it). Everyone who can open the page then sees it, so set a password if they should not.`,
  );
}

/** Add the page's stored pictures to its files. The text goes as written: the
 * server points it at the copies it stored (`from`), so one too old to know
 * them publishes the page as it was. A picture that cannot be copied keeps its
 * address and is named on stderr; it never stops the publish. Returns the files
 * that name a copied picture, which must be sent inline for the server to edit. */
export async function takePictures(deps: PublishDeps, payload: PublishPayload): Promise<Set<string>> {
  const origins = storageOrigins(deps.getCliEndpoint().siteUrl);
  const files = (payload.files ?? []).filter((f) => f.content_b64 !== undefined).map((f) => ({ path: f.path, bytes: Buffer.from(f.content_b64!, "base64") }));
  const texts = files.filter((f) => canNamePictures(f.path)).map((f) => ({ path: f.path, size: f.bytes.byteLength, text: f.bytes.toString("utf-8") }));
  if (payload.content !== undefined) texts.push({ path: "", size: Buffer.byteLength(payload.content), text: payload.content });

  refuseClosedPictures(texts);

  const carried = new Set(files.map((f) => f.path));
  for (const at of new Set(texts.flatMap((t) => pagePicturesIn(t.text)))) {
    if (!carried.has(at)) process.stderr.write(fmt.warning(`the page names ${at}, a picture of an already published page that is not here, so it will not show. Put the picture's original address back and publish again\n`));
  }

  const unmoved = new Map(texts.flatMap((t) => unmovedPictureUrls(t.text, origins)).map((url) => [url, "it is not written as a plain https:// address"]));
  for (const f of files) {
    if (canNamePictures(f.path) || !f.bytes.includes("api/storage/")) continue;
    const text = f.bytes.toString("utf-8");
    for (const url of [...storedPictureUrls(text, origins), ...unmovedPictureUrls(text, origins)]) unmoved.set(url, `addresses in ${f.path} are left as written`);
  }
  for (const [url, why] of unmoved) warnKept(url, why);

  // The entry page is always sent inline; the others share what is left of the
  // inline budget, smallest first.
  const entry = entryPath(payload) ?? "";
  const inline = new Set<string>();
  const urls = new Set<string>();
  let room = INLINE_BUDGET_BYTES;
  for (const { path, size, text } of texts.sort((a, b) => Number(b.path === entry) - Number(a.path === entry) || a.size - b.size)) {
    const named = storedPictureUrls(text, origins);
    if (!named.length) continue;
    if (path !== entry && size > room) {
      for (const url of named) warnKept(url, `${path} is ${formatBytes(size)}, too large to point at a copy`);
      continue;
    }
    room -= size;
    inline.add(path);
    for (const url of named) urls.add(url);
  }

  const sizes = files.map((f) => ({ path: f.path, size: f.bytes.byteLength }));
  if (payload.content !== undefined) sizes.push({ path: "", size: Buffer.byteLength(payload.content) });
  const added = new Map<string, { path: string; content_b64: string; from: string[] }>();
  for (const url of urls) {
    try {
      const { bytes, mediaType } = await fetchPicture(url);
      const at = pagePicturePath(hashImageBytes(bytes), mediaType);
      const same = added.get(at) ?? payload.files?.find((f) => f.path === at);
      if (same) {
        (same.from ??= []).push(url);
        continue;
      }
      if (bundleSizeError([...sizes, { path: at, size: bytes.byteLength }])) {
        throw new Error(`its ${formatBytes(bytes.byteLength)} would take the page past the ${formatBytes(PUBLISH_MAX_BYTES)} limit`);
      }
      sizes.push({ path: at, size: bytes.byteLength });
      added.set(at, { path: at, content_b64: bytes.toString("base64"), from: [url] });
    } catch (err) {
      warnKept(url, err instanceof Error ? err.message : String(err));
    }
  }
  if (added.size) payload.files = [...(payload.files ?? []), ...added.values()];
  return inline;
}
