// `cast image` — upload a screenshot (local file or remote image URL) to
// codecast storage and print a stable URL that renders inline for the human.
// A video file (.mp4, .webm, .mov, .m4v) goes to media hosting instead, and its
// markdown line plays in the cast player inline.
//
// Why this exists: agents kept "sharing" screenshots as links to local temp
// paths (/var/folders/...), which are dead in the web UI — the viewer's browser
// can't reach files on the agent's machine. Storage URLs are on the web app's
// trusted-image-origin list, so `![alt](url)` renders immediately in message
// markdown, and the canvas sanitizer allows the same origin for `<img>`.
//
// Same deps pattern as publish.ts: index.ts hands in config access, this module
// stays importable by tests.

import * as fs from "node:fs";
import * as path from "node:path";
import type { Command } from "commander";
import { apiPost, apiUpload, type PublishDeps } from "./castApi.js";
import { withTimeout } from "./syncService.js";
import { MAX_IMAGE_SIZE, downscaleWithSips } from "./imageDownscale.js";
import { forgetUpload, lookupByHash, storeUpload } from "./imageCache.js";
import { detectImageMediaType, hashImageBytes } from "./imagePayload.js";
import { fmt, icons } from "./colors.js";
import { commandGroup } from "./commandGroupLookup.js";
import { UPLOADABLE_IMAGE_TYPES, pictureTypeOf } from "@codecast/shared/files";
import { CLOSED_PICTURE_REMOVE_PATH, CLOSED_PICTURE_UPLOAD_PATH, DEFAULT_PICTURE_KIND, closedPictureToken } from "@codecast/shared/contracts/closedPictures";
import { fetchClosedPicture } from "@codecast/shared/contracts/picturePass";
import { cliFetchRead } from "./cliHttp.js";
import { webBaseUrl } from "./config/readLocalConfig.js";
import { isVideoSrc } from "@codecast/shared/contracts/castPlayer";

const FETCH_TIMEOUT_MS = 20_000;

export function isRemoteTarget(target: string): boolean {
  return /^https?:\/\//i.test(target);
}

export function altTextFor(target: string): string {
  if (isRemoteTarget(target)) {
    try {
      const base = new URL(target).pathname.split("/").pop() ?? "";
      const cleaned = decodeURIComponent(base).replace(/\.[a-z0-9]+$/i, "");
      return cleaned || "image";
    } catch {
      return "image";
    }
  }
  return path.basename(target).replace(/\.[a-z0-9]+$/i, "") || "image";
}

export function markdownFor(img: { source: string; url: string; alt?: string }): string {
  return `![${img.alt ?? altTextFor(img.source)}](${img.url})`;
}

export interface SharedImage {
  source: string;
  url: string;
  /** Absent for a closed picture: its storage id never leaves the server. */
  storageId?: string;
  closed?: true;
  /** An open upload of the same file this machine made earlier, which stays open. */
  openCopy?: string;
  mediaType: string;
  bytes: number;
  markdown: string;
  deduped?: boolean;
  downscaledFrom?: number;
}

async function loadTargetBytes(target: string): Promise<Buffer> {
  if (isRemoteTarget(target)) {
    const response = await withTimeout(fetch(target), FETCH_TIMEOUT_MS, "image fetch");
    if (!response.ok) throw new Error(`fetch failed: HTTP ${response.status}`);
    return Buffer.from(await withTimeout(response.arrayBuffer(), FETCH_TIMEOUT_MS, "image download"));
  }
  const absPath = path.resolve(target);
  if (!fs.existsSync(absPath)) throw new Error(`no such file: ${target}`);
  return fs.readFileSync(absPath);
}

/** The bytes of one image ready to upload: read, shrunk past the size cap
 *  where it can be, and refused unless it is a raster type the inline image
 *  pipeline renders. The half of the upload every sharer runs. */
export async function prepareImage(target: string): Promise<{ bytes: Buffer; mediaType: string; downscaledFrom?: number }> {
  let bytes = await loadTargetBytes(target);
  let mediaType = detectImageMediaType(bytes);
  let downscaledFrom: number | undefined;
  if (bytes.length > MAX_IMAGE_SIZE && mediaType) {
    const scaled = downscaleWithSips(bytes, mediaType);
    if (scaled) {
      downscaledFrom = bytes.length;
      bytes = scaled;
      mediaType = detectImageMediaType(bytes);
    }
  }
  if (bytes.length > MAX_IMAGE_SIZE) {
    throw new Error(`too large: ${(bytes.length / 1e6).toFixed(1)}MB > ${MAX_IMAGE_SIZE / 1e6}MB — downscale or re-encode as jpg/webp first`);
  }
  if (!mediaType || !UPLOADABLE_IMAGE_TYPES.has(mediaType)) {
    throw new Error(`not an uploadable image (${mediaType ?? "unrecognized bytes"}) — png, jpg, gif, webp, avif, or bmp`);
  }
  return { bytes, mediaType, downscaledFrom };
}

/** `cast call snap --share`: a frame becomes a public image the server
 *  stores itself, tied to the recording file it came from so deleting the
 *  recording deletes it. Not uploadOne: its upload cache hands back the
 *  storage id of any earlier upload with the same bytes, and a recording's
 *  delete must only ever remove an object made for it. */
export async function shareCallFrame(
  post: (route: string, body: Record<string, unknown>) => Promise<any>,
  file: string,
  recordingId: string,
  alt: string,
  atMs?: number,
): Promise<{ url: string; markdown: string }> {
  const { bytes } = await prepareImage(file);
  const res = await post("/cli/calls/frame-share", {
    recording_id: recordingId,
    image_base64: bytes.toString("base64"),
    ...(atMs !== undefined ? { at_ms: atMs } : {}),
  });
  if (typeof res?.url !== "string") throw new Error("the server returned no image URL");
  return { url: res.url, markdown: markdownFor({ source: file, url: res.url, alt }) };
}

/** Exported so `cast browser shot --share` reuses the whole pipeline — hash
 *  dedupe, downscaling, upload, markdown — instead of growing a second one. */
export async function uploadOne(deps: PublishDeps, target: string, alt?: string): Promise<SharedImage> {
  const { bytes, mediaType, downscaledFrom } = await prepareImage(target);

  const absPath = isRemoteTarget(target) ? undefined : path.resolve(target);
  const hash = hashImageBytes(bytes);
  const base = { source: target, mediaType, bytes: bytes.length, downscaledFrom };
  const cached = lookupByHash(hash);
  // The daemon and older clients also write this cache. Reuse only a
  // live upload the current account can remove, even across machines.
  if (cached && await apiPost(deps, "/cli/images/owned", { url: cached.url }, { exitOnError: false, read: true })) {
    return { ...base, url: cached.url, storageId: cached.storageId, markdown: markdownFor({ source: target, url: cached.url, alt }), deduped: true };
  }

  const blob = new Blob([new Uint8Array(bytes)], { type: mediaType });
  const uploaded = await apiUpload(deps, "/cli/images/upload", blob, { exitOnError: false });
  if (!uploaded?.storageId || !uploaded.url) throw new Error("Image upload returned no storage ID or URL");
  const { storageId, url } = uploaded;
  storeUpload({ hash, absPath, storageId, url });
  return { ...base, url, storageId, markdown: markdownFor({ source: target, url, alt }) };
}

/** `cast image --closed`: only signed-in people of this session's workspace open
 *  it, checked by the server at every view. It neither reads nor writes the
 *  upload cache, whose entries are open addresses the daemon reuses. */
export async function uploadClosed(deps: PublishDeps, target: string, alt?: string): Promise<SharedImage> {
  if (isVideoSrc(target)) throw new Error("--closed takes pictures only, not videos");
  const session = deps.detectCurrentSessionId();
  if (!session) throw new Error("--closed files the picture under this session's workspace, so it works only inside a codecast session");
  const { bytes, mediaType, downscaledFrom } = await prepareImage(target);
  if (!pictureTypeOf(bytes)) throw new Error(`--closed takes png, jpg, webp and gif, and this is ${mediaType}`);
  const openCopy = lookupByHash(hashImageBytes(bytes))?.url;
  const { url } = await apiUpload(deps, CLOSED_PICTURE_UPLOAD_PATH, new Blob([new Uint8Array(bytes)], { type: mediaType }), {
    exitOnError: false,
    headers: { "X-Codecast-Session": session },
  });
  if (!url) throw new Error("the server returned no address for the picture");
  return { source: target, url, closed: true, mediaType, bytes: bytes.length, downscaledFrom, openCopy, markdown: markdownFor({ source: target, url, alt }) };
}

function closedToken(address: string): string {
  const token = closedPictureToken(address, webBaseUrl());
  if (!token) throw new Error(`not a closed picture's address: ${address}`);
  return token;
}

/** The bytes behind a closed picture's address, for someone who may open it. */
export async function fetchClosed(deps: PublishDeps, address: string): Promise<{ bytes: Buffer; mediaType: string }> {
  const { siteUrl, apiToken } = deps.getCliEndpoint();
  const response = await fetchClosedPicture(cliFetchRead, { api: siteUrl.replace(/\.convex\.site$/, ".convex.cloud"), site: siteUrl, token: closedToken(address), signIn: { apiToken } });
  if (process.env.CAST_DEBUG && response.url) console.error(`[cast] the picture's answer came from ${new URL(response.url).host}`);
  if (response.status === 401) throw new Error("this machine is not signed in to codecast; run cast login");
  if (!response.ok) throw new Error(response.status === 404 ? "no picture opens for you at this address: it is only for people in its workspace, or it was deleted" : `could not read the picture (HTTP ${response.status})`);
  return { bytes: Buffer.from(await response.arrayBuffer()), mediaType: response.headers.get("content-type") ?? "image/png" };
}

/** A local video file, uploaded to media hosting (publish.ts, the same upload
 *  `cast publish` uses), where it streams with range requests. */
async function shareVideo(deps: PublishDeps, target: string, alt?: string): Promise<SharedImage> {
  if (isRemoteTarget(target)) throw new Error("a video must be a local file; put a hosted video's URL in the markdown yourself");
  const absPath = path.resolve(target);
  if (!fs.existsSync(absPath)) throw new Error(`no such file: ${target}`);
  const { uploadMediaFile } = await import("./publish.js");
  const { url, bytes, existed } = await uploadMediaFile(deps, absPath, target);
  const ext = path.extname(absPath).slice(1).toLowerCase();
  return {
    source: target,
    url,
    storageId: url.split("/").pop()!,
    mediaType: ext === "mov" ? "video/quicktime" : `video/${ext === "m4v" ? "mp4" : ext}`,
    bytes,
    markdown: markdownFor({ source: target, url, alt }),
    ...(existed ? { deduped: true } : {}),
  };
}

/** One line per shared file for `--url` / `--markdown`, in argument order, so a
 *  script reads the value without filtering the human-facing lines. */
export function singleValueLines(images: Pick<SharedImage, "url" | "markdown">[], mode: "url" | "markdown"): string[] {
  return images.map((img) => (mode === "url" ? img.url : img.markdown));
}

export function registerImageCommand(program: Command, deps: PublishDeps): void {
  const image = program
    .command("image <target...>")
    .description(commandGroup("image").description)
    .option("--closed", "Only signed-in people of this session's workspace can open it. Not for a pull request, a public page or anyone outside")
    .option("--open", "Anyone with the address can open it (the default)")
    .option("--alt <text>", "Alt text for the printed markdown (defaults to the file name)")
    .option("--json", 'Machine-readable output: {"images": [{source, url, markdown, mediaType, bytes}], "failures": [{source, error}]}')
    .option("--url", "Print only the URL, one line per file")
    .option("--markdown", "Print only the markdown line, one per file")
    .action(async (targets: string[], options: { alt?: string; closed?: boolean; open?: boolean; json?: boolean; url?: boolean; markdown?: boolean }) => {
      if ([options.json, options.url, options.markdown].filter(Boolean).length > 1) {
        console.error(fmt.error("Pick one of --json, --url and --markdown."));
        process.exit(1);
      }
      if (options.closed && options.open) {
        console.error(fmt.error("Pick one of --closed and --open."));
        process.exit(1);
      }
      const closed = !options.open && (options.closed || DEFAULT_PICTURE_KIND === "closed");
      const shared: SharedImage[] = [];
      const failures: { source: string; error: string }[] = [];
      for (const target of targets) {
        try {
          shared.push(await (closed ? uploadClosed : isVideoSrc(target) ? shareVideo : uploadOne)(deps, target, options.alt));
        } catch (err) {
          failures.push({ source: target, error: err instanceof Error ? err.message : String(err) });
        }
      }
      if (options.json) {
        console.log(JSON.stringify({ images: shared, failures }, null, 2));
      } else if (options.url || options.markdown) {
        for (const line of singleValueLines(shared, options.url ? "url" : "markdown")) console.log(line);
        for (const failure of failures) console.error(`${fmt.error(icons.cross)} ${failure.source}: ${failure.error}`);
      } else {
        for (const img of shared) {
          const notes = [
            `${img.mediaType}, ${img.bytes >= 1e6 ? `${(img.bytes / 1e6).toFixed(1)}MB` : `${(img.bytes / 1000).toFixed(0)}KB`}`,
            ...(img.downscaledFrom ? [`downscaled from ${(img.downscaledFrom / 1e6).toFixed(1)}MB`] : []),
            ...(img.closed ? ["only for people in this session's workspace"] : []),
            ...(img.deduped ? ["already uploaded, same link"] : []),
          ];
          console.log(`${fmt.success(icons.check)} ${fmt.highlight(img.source)} ${fmt.muted(`(${notes.join(", ")})`)}`);
          console.log(`  ${img.url}`);
          console.log(`  ${fmt.muted("markdown:")} ${img.markdown}`);
        }
        for (const failure of failures) {
          console.error(`${fmt.error(icons.cross)} ${failure.source} — ${failure.error}`);
        }
      }
      for (const img of shared) {
        if (img.openCopy) console.error(fmt.warning(`${img.source} was uploaded openly before, and that copy still opens for anyone who has it: ${img.openCopy}. To delete it: cast image rm ${img.openCopy}`));
      }
      if (failures.length > 0) process.exit(1);
    });

  image.command("get <url>")
    .description("Download a closed picture you may open, checked against your account")
    .option("-o, --output <file>", "Where to save it (default: its id, in the current folder)")
    .allowExcessArguments(false)
    .action(async (url: string, options: { output?: string }) => {
      const { bytes, mediaType } = await fetchClosed(deps, url);
      const file = path.resolve(options.output ?? `${closedToken(url).slice(0, 8)}.${mediaType.split("/")[1].replace("jpeg", "jpg")}`);
      fs.writeFileSync(file, bytes);
      console.log(file);
    });

  image.command("rm <url>")
    .description("Permanently delete an image you uploaded with cast image")
    .allowExcessArguments(false)
    .action(async (url: string) => {
      if (closedPictureToken(url, webBaseUrl())) {
        const gone = await apiPost(deps, CLOSED_PICTURE_REMOVE_PATH, { token: closedToken(url) });
        if (!gone?.removed) throw new Error("Server did not confirm image deletion");
        console.log("Image deleted.");
        return;
      }
      const removed = await apiPost(deps, "/cli/images/remove", { url });
      if (!removed?.storageId) throw new Error("Server did not confirm image deletion");
      forgetUpload(removed.storageId);
      console.log("Image deleted.");
    });
}
