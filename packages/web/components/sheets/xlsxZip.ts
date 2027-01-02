// Opening an .xlsx: a zip read by hand, with a cap on what it may inflate to.
// Split out of importFile.ts, which reads the parts it gives back.

/** What a zip may cost to open: a file is untrusted, and a few KB can inflate to gigabytes. */
export type ZipLimits = {
  /** Entries in the central directory. */
  entries: number;
  /** Bytes one entry may inflate to. */
  entryBytes: number;
  /** Bytes all read entries may inflate to together. */
  totalBytes: number;
};

/** A file refused for what it is (password protected, past a size cap), not for being damaged. */
export class SheetFileError extends Error {
  constructor(message: string, readonly code: "encrypted" | "too-large" | "invalid") {
    super(message);
  }
}

/** An Excel password protects a workbook by wrapping it in an OLE2 container, not a zip. */
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** Whether the bytes hold `word` written as UTF-16LE, the way an OLE directory names a stream. */
function hasUtf16(bytes: Uint8Array, word: string): boolean {
  const first = word.charCodeAt(0);
  for (let i = bytes.indexOf(first); i >= 0 && i + word.length * 2 <= bytes.length; i = bytes.indexOf(first, i + 1)) {
    let k = 1;
    while (k < word.length && bytes[i + k * 2] === word.charCodeAt(k) && bytes[i + k * 2 + 1] === 0) k++;
    if (k === word.length && bytes[i + 1] === 0) return true;
  }
  return false;
}

/** A zip whose directory is read and whose parts are inflated one at a time, as asked. */
export type OpenedZip = {
  /** The parts the caller asked for, in directory order. */
  names: string[];
  /** Whether the zip lists a part of this name that the caller asked for (`want`) or left to read one by one (`lazy`); any other part is not listed. */
  has: (name: string) => boolean;
  /** Inflates one part. `max` bounds it further than the limits do; a part claiming more than that is refused before a byte inflates. */
  read: (name: string, max?: number) => Promise<Uint8Array | undefined>;
  /** Every part asked for, inflated. */
  readAll: () => Promise<Map<string, Uint8Array>>;
};

/**
 * Opens a zip: the directory is read now, parts later. `want` names the parts a caller reads whole: their
 * claimed sizes are checked against the limits before anything inflates. `lazy` names parts that are only
 * listed here and read one by one with `read` (a document's images), each refused on its own claim.
 */
export function openZip(bytes: Uint8Array, limits: ZipLimits, want?: (name: string) => boolean, lazy?: (name: string) => boolean): OpenedZip {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // End of central directory: scan back for its signature.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    if (OLE_MAGIC.every((b, i) => bytes[i] === b)) {
      // Only a protected file is an OLE container with this stream; an old .xls or .doc renamed is not protected, just unreadable.
      if (hasUtf16(bytes, "EncryptedPackage")) throw new SheetFileError("This workbook is password protected", "encrypted");
      throw new SheetFileError("This file isn't a valid .xlsx", "invalid");
    }
    throw new SheetFileError("This file isn't a valid .xlsx", "invalid");
  }
  const count = view.getUint16(eocd + 10, true);
  if (count > limits.entries) throw new SheetFileError("This workbook holds too many parts to open", "too-large");
  let p = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  // What the directory claims first, so a bomb that admits its size is refused before a byte inflates;
  // the inflate counts what actually comes out, for one that lies.
  let claimed = 0;
  let used = 0;
  type Part = { name: string; method: number; flags: number; size: number; full: number; local: number };
  const parts: Part[] = [];
  const byName = new Map<string, Part>();
  for (let n = 0; n < count; n++) {
    if (p + 46 > bytes.length || view.getUint32(p, true) !== 0x02014b50) break;
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const size = view.getUint32(p + 20, true);
    const full = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const local = view.getUint32(p + 42, true);
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    const read = !want || want(name);
    if (!read && !lazy?.(name)) continue;
    const part: Part = { name, method, flags, size, full, local };
    byName.set(name, part);
    if (!read) continue;
    if (flags & 1) throw new SheetFileError("This workbook is password protected", "encrypted");
    if (full > limits.entryBytes) throw new SheetFileError("This workbook is too large to open", "too-large");
    claimed += full;
    if (claimed > limits.totalBytes) throw new SheetFileError("This workbook is too large to open", "too-large");
    parts.push(part);
  }
  const inflatePart = async (part: Part, cap: number): Promise<Uint8Array | undefined> => {
    if (part.flags & 1) throw new SheetFileError("This workbook is password protected", "encrypted");
    if (part.full > cap) throw new SheetFileError("This workbook is too large to open", "too-large");
    const start = part.local + 30 + view.getUint16(part.local + 26, true) + view.getUint16(part.local + 28, true);
    const raw = bytes.subarray(start, start + part.size);
    if (part.method === 0) {
      used += raw.length;
      if (used > limits.totalBytes) throw new SheetFileError("This workbook is too large to open", "too-large");
      return raw;
    }
    if (part.method === 8) {
      const data = await inflate(raw, Math.min(cap, limits.totalBytes - used));
      used += data.length;
      return data;
    }
    return undefined;
  };
  return {
    names: parts.map((x) => x.name),
    has: (name) => byName.has(name),
    read: async (name, max) => {
      const part = byName.get(name);
      return part ? inflatePart(part, Math.min(limits.entryBytes, max ?? Infinity)) : undefined;
    },
    readAll: async () => {
      const out = new Map<string, Uint8Array>();
      for (const part of parts) {
        const data = await inflatePart(part, limits.entryBytes);
        if (data) out.set(part.name, data);
      }
      return out;
    },
  };
}

export async function unzip(bytes: Uint8Array, limits: ZipLimits, want?: (name: string) => boolean): Promise<Map<string, Uint8Array>> {
  return openZip(bytes, limits, want).readAll();
}

/** Inflates a raw deflate stream, giving up the moment it passes `max` bytes instead of buffering a bomb. */
async function inflate(raw: Uint8Array, max: number): Promise<Uint8Array> {
  const reader = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      void reader.cancel().catch(() => {});
      throw new SheetFileError("This workbook is too large to open", "too-large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
