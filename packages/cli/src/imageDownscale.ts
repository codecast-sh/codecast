/**
 * The image size cap and the one way to get under it, in a module with no
 * imports beyond node. Screenshot writers (browser and computer) reach this on
 * every capture, and through imageCommand.ts or syncService.ts they used to
 * load the sync client, the redaction tables and convex with it.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileAsync, spawnSync } from "./proc.js";

/** The largest image the conversation accepts; anything bigger is dropped on its way to the thread. */
export const MAX_IMAGE_SIZE = 5_000_000;

// Formats sips can safely re-encode when a file is over the size cap. GIFs are
// excluded (resampling flattens animation), webp/avif are already compressed.
const DOWNSCALABLE_TYPES = new Set(["image/png", "image/jpeg", "image/tiff", "image/bmp"]);

// Oversized image rescue: Retina PNG captures routinely exceed the 5MB upload
// cap. On macOS, sips (built-in) re-encodes to a bounded JPEG; two passes,
// progressively smaller, before giving up. The ladder is one generator: it
// yields each sips argument list and is told whether that run succeeded, so
// the blocking driver (a CLI command, a capture) and the non-blocking one (the
// daemon's transcript sync, which must not stall its event loop for the
// second a 20 MB PNG takes) walk the same steps.
function* sipsLadder(bytes: Buffer, mediaType: string): Generator<string[], Buffer | null, boolean> {
  if (process.platform !== "darwin" || !DOWNSCALABLE_TYPES.has(mediaType)) return null;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cast-image-"));
  const src = path.join(scratch, "in");
  fs.writeFileSync(src, new Uint8Array(bytes));
  try {
    for (const [maxDim, quality] of [[2400, 80], [1600, 65]] as const) {
      const out = path.join(scratch, `out-${maxDim}.jpg`);
      const ok: boolean = yield ["-Z", String(maxDim), "-s", "format", "jpeg", "-s", "formatOptions", String(quality), src, "--out", out];
      if (!ok || !fs.existsSync(out)) return null;
      const scaled = fs.readFileSync(out);
      if (scaled.length <= MAX_IMAGE_SIZE) return scaled;
    }
    return null;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Exported so screenshot capture can shrink an oversized frame with the same
 *  ladder the upload path uses, instead of growing a second one. */
export function downscaleWithSips(bytes: Buffer, mediaType: string): Buffer | null {
  const ladder = sipsLadder(bytes, mediaType);
  let step = ladder.next();
  while (!step.done) step = ladder.next(spawnSync("sips", step.value, { stdio: "ignore" }).status === 0);
  return step.value;
}

/** The same ladder without blocking: for the daemon, where a sync sips run
 *  would freeze every other tick while it re-encodes. */
export async function downscaleWithSipsAsync(bytes: Buffer, mediaType: string): Promise<Buffer | null> {
  const ladder = sipsLadder(bytes, mediaType);
  let step = ladder.next();
  while (!step.done) {
    const ok = await execFileAsync("sips", step.value).then(() => true, () => false);
    step = ladder.next(ok);
  }
  return step.value;
}

/** An image as it can be uploaded: itself when under the cap, else re-encoded
 *  under it by the non-blocking ladder (sips always writes JPEG), else null.
 *  The daemon's transcript sync uses it, so an agent's Read of an 8-20 MB
 *  Retina screenshot reaches the thread instead of being dropped. */
export async function fitUnderImageCap(data: Buffer, mediaType: string): Promise<{ data: Buffer; mediaType: string } | null> {
  if (data.length <= MAX_IMAGE_SIZE) return { data, mediaType };
  const scaled = await downscaleWithSipsAsync(data, mediaType);
  return scaled ? { data: scaled, mediaType: "image/jpeg" } : null;
}
