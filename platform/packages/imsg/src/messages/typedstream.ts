// The body of a message on a modern macOS lives in `attributedBody`, an
// NSArchiver "typedstream" of the NSAttributedString, and `text` is often
// null. The stream is a class table followed by values; the string we want
// is the first NSString (or NSMutableString) payload: the class name, then a
// `+` marker, then a length, then that many UTF-8 bytes. Lengths under 128
// are one byte; 0x81 introduces a two byte length and 0x82 a four byte one,
// little endian. Everything after the string is attribute runs we do not
// need.

const MARKER = 0x2b;

function readLength(buf: Uint8Array, at: number): { length: number; next: number } | null {
  const b = buf[at];
  if (b === undefined) return null;
  if (b < 0x80) return { length: b, next: at + 1 };
  if (b === 0x81 && at + 2 < buf.length) return { length: buf[at + 1]! | (buf[at + 2]! << 8), next: at + 3 };
  if (b === 0x82 && at + 4 < buf.length) {
    return { length: (buf[at + 1]! | (buf[at + 2]! << 8) | (buf[at + 3]! << 16) | (buf[at + 4]! << 24)) >>> 0, next: at + 5 };
  }
  return null;
}

function indexOf(buf: Uint8Array, needle: string, from = 0): number {
  const n = new TextEncoder().encode(needle);
  outer: for (let i = from; i <= buf.length - n.length; i++) {
    for (let j = 0; j < n.length; j++) if (buf[i + j] !== n[j]) continue outer;
    return i;
  }
  return -1;
}

/** The text of an archived attributed string, or null when the bytes are
 *  not one. Attachment placeholders (U+FFFC) stay in, so a caller can put
 *  the file name where the picture was. */
export function decodeAttributedBody(body: Uint8Array | Buffer | null | undefined): string | null {
  if (!body || body.length === 0) return null;
  const buf = body instanceof Uint8Array ? body : new Uint8Array(body);
  let at = indexOf(buf, "NSString");
  if (at < 0) at = indexOf(buf, "NSMutableString");
  if (at < 0) return null;
  // The marker follows the class record within a few bytes.
  const marker = buf.indexOf(MARKER, at);
  if (marker < 0 || marker - at > 40) return null;
  const len = readLength(buf, marker + 1);
  if (!len || len.next + len.length > buf.length) return null;
  return new TextDecoder("utf-8").decode(buf.subarray(len.next, len.next + len.length));
}
