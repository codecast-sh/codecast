// How loud one AAC frame is, read without decoding its sound.
//
// A transcriber handed a stretch where nobody speaks invents words for it, and
// a Convex action has no audio decoder to measure the stretch with. The size
// of a frame says nothing: the recorder's encoder holds its bit rate, so it
// spends as many bytes on silence as on speech. But an AAC-LC frame opens with
// the scale of every frequency band it carries (section_data and
// scale_factor_data, ISO 14496-3 4.4.2.7), ahead of the sound itself, and
// those scales bound how loud the frame can be. This reads just them.
//
// Only the first channel is read. A room's file is one mix on both channels.

/** Scale factor deltas are Huffman coded: the code for delta `i - 60` is
 *  CODES[i], LENGTHS[i] bits long (ISO 14496-3 table 4.A.1). */
const LENGTHS = [
  18, 18, 18, 18, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 18, 19, 18, 17, 17, 16, 17, 16, 16, 16, 16, 15, 15,
  14, 14, 14, 14, 14, 14, 13, 13, 12, 12, 12, 11, 12, 11, 10, 10, 10, 9, 9, 8, 8, 8, 7, 6, 6, 5, 4, 3, 1, 4, 4, 5,
  6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 10, 11, 11, 11, 11, 12, 12, 13, 13, 13, 14, 14, 16, 15, 16, 15, 18, 19, 19, 19, 19, 19,
  19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19, 19,
];
const CODES = [
  0x3ffe8, 0x3ffe6, 0x3ffe7, 0x3ffe5, 0x7fff5, 0x7fff1, 0x7ffed, 0x7fff6, 0x7ffee, 0x7ffef, 0x7fff0, 0x7fffc, 0x7fffd, 0x7ffff, 0x7fffe, 0x7fff7,
  0x7fff8, 0x7fffb, 0x7fff9, 0x3ffe4, 0x7fffa, 0x3ffe3, 0x1ffef, 0x1fff0, 0x0fff5, 0x1ffee, 0x0fff2, 0x0fff3, 0x0fff4, 0x0fff1, 0x07ff6, 0x07ff7,
  0x03ff9, 0x03ff5, 0x03ff7, 0x03ff3, 0x03ff6, 0x03ff2, 0x01ff7, 0x01ff5, 0x00ff9, 0x00ff7, 0x00ff6, 0x007f9, 0x00ff4, 0x007f8, 0x003f9, 0x003f7,
  0x003f5, 0x001f8, 0x001f7, 0x000fa, 0x000f8, 0x000f6, 0x00079, 0x0003a, 0x00038, 0x0001a, 0x0000b, 0x00004, 0x00000, 0x0000a, 0x0000c, 0x0001b,
  0x00039, 0x0003b, 0x00078, 0x0007a, 0x000f7, 0x000f9, 0x001f6, 0x001f9, 0x003f4, 0x003f6, 0x003f8, 0x007f5, 0x007f4, 0x007f6, 0x007f7, 0x00ff5,
  0x00ff8, 0x01ff4, 0x01ff6, 0x01ff8, 0x03ff8, 0x03ff4, 0x0fff0, 0x07ff4, 0x0fff6, 0x07ff5, 0x3ffe2, 0x7ffd9, 0x7ffda, 0x7ffdb, 0x7ffdc, 0x7ffdd,
  0x7ffde, 0x7ffd8, 0x7ffd2, 0x7ffd3, 0x7ffd4, 0x7ffd5, 0x7ffd6, 0x7fff2, 0x7ffdf, 0x7ffe7, 0x7ffe8, 0x7ffe9, 0x7ffea, 0x7ffeb, 0x7ffe6, 0x7ffe0,
  0x7ffe1, 0x7ffe2, 0x7ffe3, 0x7ffe4, 0x7ffe5, 0x7ffd7, 0x7ffec, 0x7fff4, 0x7fff3,
];
const DELTA = new Map(CODES.map((code, i) => [LENGTHS[i] * 2 ** 20 + code, i - 60]));

/** The largest quantized value each spectral codebook can hold; 11 can hold
 *  more by escape, rarely. */
const LARGEST = [0, 1, 1, 2, 2, 4, 4, 7, 7, 12, 12, 16];
const NOISE_BOOK = 13;

class Bits {
  at = 0;
  constructor(private b: Uint8Array) {}
  read(n: number): number {
    let v = 0;
    for (; n > 0; n--, this.at++) {
      if (this.at >> 3 >= this.b.length) throw new RangeError("frame ended");
      v = v * 2 + ((this.b[this.at >> 3] >> (7 - (this.at & 7))) & 1);
    }
    return v;
  }
  delta(): number {
    let code = 0;
    for (let n = 1; n <= 19; n++) {
      code = code * 2 + this.read(1);
      const d = DELTA.get(n * 2 ** 20 + code);
      if (d !== undefined) return d;
    }
    throw new RangeError("no such scale factor code");
  }
}

function window(b: Bits): { bands: number; groups: number; short: boolean } {
  b.read(1);
  const short = b.read(2) === 2;
  b.read(1);
  if (short) {
    const bands = b.read(4);
    let groups = 1;
    for (let i = 0; i < 7; i++) if (!b.read(1)) groups++;
    return { bands, groups, short };
  }
  const bands = b.read(6);
  if (b.read(1)) throw new RangeError("prediction is not AAC-LC");
  return { bands, groups: 1, short };
}

/** -Infinity for a frame that carries no sound at all; null for one that
 *  cannot be read, which says nothing about how loud it is. Otherwise about
 *  the level in dBFS (calibrated against measured files in the test). */
export function aacFrameLevel(frame: Uint8Array): number | null {
  try {
    const b = new Bits(frame);
    for (;;) {
      const element = b.read(3);
      if (element === 7) return -Infinity;
      if (element === 6) {
        let n = b.read(4);
        if (n === 15) n += b.read(8) - 1;
        b.at += n * 8;
        continue;
      }
      if (element > 1) return null;
      b.read(4);
      const shared = element === 1 && b.read(1) === 1 ? window(b) : null;
      if (shared && b.read(2) === 1) b.at += shared.bands * shared.groups;
      return channelLevel(b, shared);
    }
  } catch (err) {
    if (err instanceof RangeError) return null;
    throw err;
  }
}

/** What the sum below reads for a full scale signal: measured, against noise
 *  and speech of known levels through two encoders (aacLevel.test.ts). */
const FULL_SCALE_DB = 152;

function channelLevel(b: Bits, shared: ReturnType<typeof window> | null): number {
  let scale = b.read(8);
  const { bands, groups, short } = shared ?? window(b);
  const books: number[] = [];
  const lenBits = short ? 3 : 5;
  for (let g = 0; g < groups; g++) {
    for (let k = 0; k < bands; ) {
      const book = b.read(4);
      let len = 0;
      let part;
      do len += part = b.read(lenBits);
      while (part === 2 ** lenBits - 1);
      if (!len) throw new RangeError("empty section");
      for (; len > 0; len--, k++) books.push(book);
    }
  }
  let energy = 0;
  let noise: number | null = null;
  for (const book of books) {
    if (!book) continue;
    if (book === NOISE_BOOK) noise = noise === null ? b.read(9) : noise + b.delta();
    else if (book > NOISE_BOOK) b.delta();
    else {
      scale += b.delta();
      energy += (LARGEST[book] ** (4 / 3) * 2 ** ((scale - 100) / 4)) ** 2;
    }
  }
  return energy ? 10 * Math.log10(energy) - FULL_SCALE_DB : -Infinity;
}

