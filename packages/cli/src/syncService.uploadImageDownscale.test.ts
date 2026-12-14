import { describe, it, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { SyncService } from "./syncService.js";
import { MAX_IMAGE_SIZE } from "./imageDownscale.js";
import { detectImageMediaType } from "./imagePayload.js";

// A noise PNG compresses to about its raw size, so 1800x1200 RGB lands near
// 6.5 MB: over the cap, like the 8-20 MB Retina screenshots the daemon dropped.
function noisePng(width: number, height: number): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "upload-downscale-"));
  try {
    const row = Math.ceil((width * 3) / 4) * 4;
    const pixels = Buffer.alloc(row * height);
    for (let i = 0; i < pixels.length; i++) pixels[i] = (Math.random() * 256) | 0;
    const header = Buffer.alloc(54);
    header.write("BM", 0);
    header.writeUInt32LE(54 + pixels.length, 2);
    header.writeUInt32LE(54, 10);
    header.writeUInt32LE(40, 14);
    header.writeInt32LE(width, 18);
    header.writeInt32LE(height, 22);
    header.writeUInt16LE(1, 26);
    header.writeUInt16LE(24, 28);
    header.writeUInt32LE(pixels.length, 34);
    writeFileSync(join(dir, "in.bmp"), Buffer.concat([header, pixels]));
    const res = spawnSync("sips", ["-s", "format", "png", join(dir, "in.bmp"), "--out", join(dir, "out.png")]);
    if (res.status !== 0) throw new Error(`sips failed: ${res.stderr}`);
    return readFileSync(join(dir, "out.png"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform !== "darwin")("SyncService.uploadImage over the size cap", () => {
  it("uploads an oversized transcript image re-encoded under the cap instead of dropping it", async () => {
    const png = noisePng(1800, 1200);
    expect(png.length).toBeGreaterThan(MAX_IMAGE_SIZE);

    const sync = new SyncService({ convexUrl: "http://localhost:0", userId: "u", authToken: "t" });
    const uploaded: Array<{ bytes: Uint8Array; mediaType: string }> = [];
    (sync as any).uploadBytes = async (bytes: Uint8Array, mediaType: string) => {
      uploaded.push({ bytes, mediaType });
      return "sid";
    };

    expect(await sync.uploadImage(png.toString("base64"), "image/png")).toEqual({ storageId: "sid", mediaType: "image/jpeg" });
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0].bytes.length).toBeLessThanOrEqual(MAX_IMAGE_SIZE);
    expect(uploaded[0].mediaType).toBe("image/jpeg");
    expect(detectImageMediaType(Buffer.from(uploaded[0].bytes))).toBe("image/jpeg");
  }, 30_000);

  it("records the shrunk image on the message as the JPEG it was stored as", async () => {
    const png = noisePng(1800, 1200);
    const sync = new SyncService({ convexUrl: "http://localhost:0", userId: "u", authToken: "t" });
    (sync as any).uploadBytes = async () => "sid";
    const messages = [{ images: [{ mediaType: "image/png", data: png.toString("base64") }] }];
    await sync.offloadImages(messages);
    expect(messages[0].images).toEqual([{ mediaType: "image/jpeg", storageId: "sid" }] as any);
  }, 30_000);
});
