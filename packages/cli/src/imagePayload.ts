import { createHash } from "node:crypto";
import { pictureTypeOf } from "@codecast/shared/files";

export function detectImageMediaType(data: Buffer): string | null {
  const picture = pictureTypeOf(data);
  if (picture) return picture;
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) {
    return "image/bmp";
  }
  if (
    data.length >= 4 &&
    (
      (data[0] === 0x49 && data[1] === 0x49 && data[2] === 0x2a && data[3] === 0x00) ||
      (data[0] === 0x4d && data[1] === 0x4d && data[2] === 0x00 && data[3] === 0x2a)
    )
  ) {
    return "image/tiff";
  }
  if (
    data.length >= 12 &&
    data.subarray(4, 8).toString("ascii") === "ftyp" &&
    ["avif", "avis"].includes(data.subarray(8, 12).toString("ascii"))
  ) {
    return "image/avif";
  }
  const textPrefix = data.subarray(0, Math.min(data.length, 1024)).toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (/^(?:<\?xml[\s\S]*?\?>\s*)?<svg(?:\s|>)/i.test(textPrefix)) {
    return "image/svg+xml";
  }
  return null;
}

export function decodeImageBase64(base64Data: string): { data: Buffer; mediaType: string } | null {
  const normalized = base64Data.replace(/\s/g, "");
  if (
    normalized.length === 0 ||
    normalized.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)
  ) {
    return null;
  }
  const data = Buffer.from(normalized, "base64");
  const roundTrip = data.toString("base64").replace(/=+$/, "");
  if (roundTrip !== normalized.replace(/=+$/, "")) return null;
  const mediaType = detectImageMediaType(data);
  return mediaType ? { data, mediaType } : null;
}

export function hashImageBytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
