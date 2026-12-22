// The sound of a video, as an audio-only m4a, without decoding anything.
//
// A phone screen recording is tens to hundreds of MB, the transcription
// endpoint refuses anything over 25 MB, and a Convex action has no ffmpeg. But
// the audio in an MP4 or a QuickTime MOV (what iOS writes) is already AAC in
// its own track, and its samples sit in the file as byte runs ("chunks") the
// sample tables point at. So the audio file can be assembled by copying: read
// the `moov` box (the tables), read only the audio chunks, and write a new file
// whose one track is the original audio track, its chunk offsets rewritten to
// point into a new `mdat`. Nothing is decoded or re-encoded, the bytes read
// are the sound plus the tables, and each read is a Range request, so a 200 MB
// video costs a few MB of transfer and memory.
//
// `readAudioPiece` cuts one stretch out the same way, for a call whose sound
// is too long for one request: whole frames are copied under new tables.
//
// Covered: MP4 and MOV with a regular (non-fragmented) `moov`, wherever it
// sits, 32 or 64 bit chunk offsets. A fragmented file (`mvex`) or a compressed
// movie header (`cmov`) is refused by name; neither is what a phone or a
// browser's recorder writes.

import { aacFrameLevel } from "./aacLevel";

/** Somewhere bytes can be read from at an offset: a file, a buffer, a URL. */
export type ByteSource = {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
};

export type ExtractedAudio = {
  /** The m4a: ftyp, moov with one audio track, mdat. */
  bytes: Uint8Array;
  /** The audio track's length, from its media header. */
  durationMs: number;
};

export class Mp4AudioError extends Error {
  constructor(
    readonly reason: "not_mp4" | "fragmented" | "compressed_header" | "no_moov" | "too_large" | "malformed",
    message: string,
  ) {
    super(message);
  }
}

type Box = { type: string; start: number; headerSize: number; size: number };

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const u64 = (b: Uint8Array, o: number) => u32(b, o) * 2 ** 32 + u32(b, o + 4);
const fourcc = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

/** The child boxes of `b[from, to)`. */
function boxesIn(b: Uint8Array, from: number, to: number): Box[] {
  const out: Box[] = [];
  let o = from;
  while (o + 8 <= to) {
    let size = u32(b, o);
    const type = fourcc(b, o + 4);
    let headerSize = 8;
    if (size === 1) {
      size = u64(b, o + 8);
      headerSize = 16;
    } else if (size === 0) {
      size = to - o;
    }
    if (size < headerSize || o + size > to) break;
    out.push({ type, start: o, headerSize, size });
    o += size;
  }
  return out;
}

const child = (b: Uint8Array, parent: Box, type: string) =>
  boxesIn(b, parent.start + parent.headerSize, parent.start + parent.size).find((x) => x.type === type) ?? null;

function path(b: Uint8Array, root: Box, types: string[]): Box | null {
  let cur: Box | null = root;
  for (const t of types) {
    if (!cur) return null;
    cur = child(b, cur, t);
  }
  return cur;
}

/** Bounds on what an uploaded file may claim. Every number below comes from
 *  bytes the uploader chose, so each one is checked before it is used. */
/** Top-level boxes walked before giving up: a real file has a handful. */
const MAX_TOP_BOXES = 4096;
/** The movie header read into memory: an hour of 60 fps video's tables are a
 *  few MB. */
export const MAX_MOOV_BYTES = 64 * 1024 * 1024;

const malformed = (what: string) => new Mp4AudioError("malformed", `malformed file: ${what}`);

/** How many fixed-size entries a full box's table can hold after `skip`
 *  bytes of its payload: what a count it declares must not exceed. */
function tableRoom(box: Box, skip: number, entryBytes: number): number {
  return Math.max(0, Math.floor((box.size - box.headerSize - 4 - skip) / entryBytes));
}

/** The top-level boxes of the whole source, read header by header. */
async function topLevel(src: ByteSource): Promise<Box[]> {
  const out: Box[] = [];
  let o = 0;
  while (o + 8 <= src.size) {
    if (out.length >= MAX_TOP_BOXES) throw malformed("too many top-level boxes");
    const h = await src.read(o, Math.min(16, src.size - o));
    let size = u32(h, 0);
    const type = fourcc(h, 4);
    let headerSize = 8;
    if (size === 1) {
      size = u64(h, 8);
      headerSize = 16;
    } else if (size === 0) {
      size = src.size - o;
    }
    if (size < headerSize) break;
    out.push({ type, start: o, headerSize, size });
    o += size;
  }
  return out;
}

/** The full box (header included), from the bytes of its parent. */
const slice = (b: Uint8Array, box: Box) => b.subarray(box.start, box.start + box.size);

/** Full-box payload start: after the header and the version/flags word. */
const fullPayload = (box: Box) => box.start + box.headerSize + 4;

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function boxBytes(type: string, ...payload: Uint8Array[]): Uint8Array {
  const body = concat(payload);
  const out = new Uint8Array(8 + body.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

const ascii = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** Reads closer than this are fetched as one: a recorder interleaves audio
 *  and video in runs well under a second long, so every audio chunk sits a
 *  few hundred KB of video from the next, and one read per chunk would be
 *  hundreds of round trips for a minute of recording. */
const COALESCE_GAP = 256 * 1024;
/** Upper bound on one read, and the reads in flight at once. A recording in
 *  1080p fills every read, and a Convex action has 64 MB for all its buffers:
 *  these, the sound gathered so far and the copies made to send it. */
const MAX_READ = 4 * 1024 * 1024;
const READ_CONCURRENCY = 3;

/** The audio track's tables, read out of the movie header: where each chunk of
 *  sound sits in the file, and what its samples (AAC frames) weigh. */
type AudioTables = {
  moov: Uint8Array;
  mvhd: Box;
  trak: Box;
  stbl: Box;
  stco: Box;
  wide: boolean;
  timescale: number;
  duration: number;
  /** Chunk offsets and lengths in the source. */
  offsets: number[];
  lengths: number[];
  /** Samples each chunk holds, and every sample's size. */
  perChunk: number[];
  sampleCount: number;
  sizeOf: (i: number) => number;
};

async function readAudioTables(src: ByteSource): Promise<AudioTables | null> {
  const top = await topLevel(src);
  if (!top.some((b) => b.type === "ftyp" || b.type === "moov" || b.type === "mdat" || b.type === "wide")) {
    throw new Mp4AudioError("not_mp4", "not an MP4 or QuickTime file");
  }
  const moovBox = top.find((b) => b.type === "moov");
  if (!moovBox) throw new Mp4AudioError("no_moov", "the file has no movie header (was it cut off mid-upload?)");
  if (moovBox.size > MAX_MOOV_BYTES) throw malformed(`movie header of ${moovBox.size} bytes`);
  if (moovBox.start + moovBox.size > src.size) throw malformed("movie header runs past the end of the file");
  const moov = await src.read(moovBox.start, moovBox.size);
  const root: Box = { ...moovBox, start: 0 };
  if (child(moov, root, "cmov")) throw new Mp4AudioError("compressed_header", "compressed movie headers are not supported");
  if (child(moov, root, "mvex")) throw new Mp4AudioError("fragmented", "fragmented MP4 is not supported");
  const mvhd = child(moov, root, "mvhd");
  if (!mvhd) throw new Mp4AudioError("no_moov", "the movie header has no mvhd");

  const traks = boxesIn(moov, root.headerSize, root.size).filter((b) => b.type === "trak");
  const audio = traks.find((t) => {
    const hdlr = path(moov, t, ["mdia", "hdlr"]);
    return hdlr && fourcc(moov, fullPayload(hdlr) + 4) === "soun";
  });
  if (!audio) return null;

  const mdhd = path(moov, audio, ["mdia", "mdhd"])!;
  const mdhdVersion = moov[mdhd.start + mdhd.headerSize];
  const timescale = mdhdVersion === 1 ? u32(moov, fullPayload(mdhd) + 16) : u32(moov, fullPayload(mdhd) + 8);
  const duration = mdhdVersion === 1 ? u64(moov, fullPayload(mdhd) + 20) : u32(moov, fullPayload(mdhd) + 12);

  const stbl = path(moov, audio, ["mdia", "minf", "stbl"]);
  if (!stbl) throw new Mp4AudioError("not_mp4", "the audio track has no sample table");
  const stsc = child(moov, stbl, "stsc");
  const stsz = child(moov, stbl, "stsz");
  const stco = child(moov, stbl, "stco") ?? child(moov, stbl, "co64");
  if (!stsc || !stsz || !stco) throw new Mp4AudioError("not_mp4", "the audio track's sample table is incomplete");
  const wide = stco.type === "co64";

  // Chunk offsets, as the source has them. Each declared count is held to
  // what its own box can carry.
  const chunkCount = u32(moov, fullPayload(stco));
  if (chunkCount > tableRoom(stco, 4, wide ? 8 : 4)) throw malformed("chunk table longer than its box");
  const offsets: number[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const at = fullPayload(stco) + 4 + i * (wide ? 8 : 4);
    offsets.push(wide ? u64(moov, at) : u32(moov, at));
  }

  // Sample sizes: one size for all, or a table.
  const constantSize = u32(moov, fullPayload(stsz));
  const sampleCount = u32(moov, fullPayload(stsz) + 4);
  if (!constantSize && sampleCount > tableRoom(stsz, 8, 4)) throw malformed("sample size table longer than its box");
  const sizeOf = (i: number) => (constantSize ? constantSize : u32(moov, fullPayload(stsz) + 8 + i * 4));

  // Samples per chunk, from stsc's runs.
  const runs: Array<{ first: number; perChunk: number }> = [];
  const stscCount = u32(moov, fullPayload(stsc));
  if (stscCount > tableRoom(stsc, 4, 12)) throw malformed("chunk run table longer than its box");
  for (let i = 0; i < stscCount; i++) {
    const at = fullPayload(stsc) + 4 + i * 12;
    runs.push({ first: u32(moov, at), perChunk: u32(moov, at + 4) });
  }
  // One pass over the runs (sorted by first chunk, as the format requires),
  // bounded by the samples there are, not by what a run claims per chunk.
  const lengths: number[] = [];
  const held: number[] = [];
  let sample = 0;
  let run = -1;
  for (let c = 0; c < chunkCount; c++) {
    const chunkNo = c + 1;
    while (run + 1 < runs.length && runs[run + 1].first <= chunkNo) run++;
    const perChunk = run >= 0 ? runs[run].perChunk : 0;
    let len = 0;
    const first = sample;
    for (let k = 0; k < perChunk && sample < sampleCount; k++, sample++) len += sizeOf(sample);
    if (len > 0 && (offsets[c] < 0 || offsets[c] + len > src.size)) throw malformed("a chunk lies outside the file");
    lengths.push(len);
    held.push(sample - first);
  }
  return { moov, mvhd, trak: audio, stbl, stco, wide, timescale, duration, offsets, lengths, perChunk: held, sampleCount, sizeOf };
}

/** Byte runs of the source, back to back in the order given. */
async function readRuns(src: ByteSource, offsets: number[], lengths: number[]): Promise<Uint8Array> {
  const total = lengths.reduce((n, l) => n + l, 0);
  const data = new Uint8Array(total);
  // Plan reads in source order, coalescing near chunks.
  const order = offsets.map((o, i) => ({ o, i })).filter((x) => lengths[x.i] > 0).sort((a, b) => a.o - b.o);
  const dest: number[] = [];
  let acc = 0;
  for (let i = 0; i < offsets.length; i++) {
    dest.push(acc);
    acc += lengths[i];
  }
  type Read = { from: number; to: number; chunks: number[] };
  const reads: Read[] = [];
  for (const { o, i } of order) {
    const last = reads[reads.length - 1];
    const end = o + lengths[i];
    if (last && o - last.to <= COALESCE_GAP && end - last.from <= MAX_READ) {
      last.to = Math.max(last.to, end);
      last.chunks.push(i);
    } else {
      reads.push({ from: o, to: end, chunks: [i] });
    }
  }
  let next = 0;
  const worker = async () => {
    while (next < reads.length) {
      const r = reads[next++];
      const bytes = await src.read(r.from, r.to - r.from);
      for (const i of r.chunks) data.set(bytes.subarray(offsets[i] - r.from, offsets[i] - r.from + lengths[i]), dest[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, reads.length) }, worker));
  return data;
}

const MDAT_HEADER = 8;
const m4aType = () => boxBytes("ftyp", ascii("M4A "), new Uint8Array(4), ascii("M4A "), ascii("mp42"), ascii("isom"));

/** The header of an `mdat` holding `total` bytes. */
function mdatHeaderOf(total: number): Uint8Array {
  const h = new Uint8Array(MDAT_HEADER);
  new DataView(h.buffer).setUint32(0, MDAT_HEADER + total);
  h.set(ascii("mdat"), 4);
  return h;
}

/**
 * The audio track of an MP4 or MOV as an m4a, or null when the file has no
 * audio track (a screen recording made with the microphone off).
 *
 * `maxBytes` bounds the output: a recording whose sound alone is larger than
 * that is refused before any of it is read.
 */
export async function extractAudioTrack(src: ByteSource, opts: { maxBytes?: number } = {}): Promise<ExtractedAudio | null> {
  const tables = await readAudioTables(src);
  if (!tables) return null;
  const { moov, mvhd, trak: audio, stco, wide, timescale, duration, offsets, lengths } = tables;
  const total = lengths.reduce((n, l) => n + l, 0);
  if (opts.maxBytes && total > opts.maxBytes) {
    throw new Mp4AudioError("too_large", `the sound alone is ${Math.round(total / 1024 / 1024)} MB, over the ${Math.round(opts.maxBytes / 1024 / 1024)} MB limit`);
  }

  // The new file: ftyp, then a moov holding mvhd and the audio trak (stco
  // patched in place, so no box changes size), then the chunks back to back.
  const ftyp = m4aType();
  const trak = slice(moov, audio).slice();
  const newMoov = boxBytes("moov", slice(moov, mvhd), trak);
  const dataStart = ftyp.length + newMoov.length + MDAT_HEADER;
  // Where the trak sits inside newMoov, and its stco inside the trak.
  const trakAt = 8 + mvhd.size;
  const stcoInTrak = stco.start - audio.start;
  let cursor = dataStart;
  for (let i = 0; i < offsets.length; i++) {
    const at = trakAt + stcoInTrak + (stco.headerSize + 4) + 4 + i * (wide ? 8 : 4);
    const dv = new DataView(newMoov.buffer, newMoov.byteOffset);
    if (wide) {
      dv.setUint32(at, Math.floor(cursor / 2 ** 32));
      dv.setUint32(at + 4, cursor >>> 0);
    } else {
      dv.setUint32(at, cursor);
    }
    cursor += lengths[i];
  }

  return {
    bytes: concat([ftyp, newMoov, mdatHeaderOf(total), await readRuns(src, offsets, lengths)]),
    durationMs: timescale ? Math.round((duration / timescale) * 1000) : 0,
  };
}

/** One stretch of a file's sound, as a file of its own. */
export type AudioPiece = {
  /** The m4a, its long silences left out. Empty when nothing is heard. */
  bytes: Uint8Array;
  /** How long the piece plays. */
  durationMs: number;
  /** The sound between two moments of the piece, as where it starts and ends
   *  in the whole file (ms from the file's start). Null when there is too
   *  little of it to be somebody speaking. */
  heard(fromMs: number, toMs: number): { t0: number; t1: number } | null;
  /** Where the next piece starts (a frame number), null at the end. */
  next: number | null;
};

/** What counts as sound: at least this loud (dBFS), for at least this long. A
 *  voice in a call sits 30 dB and more above it; a muted room far below. */
const AUDIBLE_DB = -60;
const AUDIBLE_MS = 100;
/** The quiet kept on each side of a stretch of sound. A longer silence is cut
 *  out of the piece: handed one, a transcriber fills it with invented words
 *  and goes on inventing over the speech that follows. */
const QUIET_KEPT_MS = 1_000;
/** A line's edge may reach this far into the next stretch of sound without
 *  being taken to belong to it: the transcriber's times are that loose. */
const EDGE_MS = 300;
/** A piece ends at the quietest moment in its last stretch, so that a cut
 *  falls between words. */
const CUT_SEARCH_MS = 60_000;
const CUT_QUIET_MS = 400;

/**
 * The next piece of a file's sound from frame `from`: at most `maxMs` long and
 * `maxBytes` big, ending where the sound is quietest. Frames of a kind that
 * cannot be measured (not AAC-LC) count as sound. Null when the file has
 * no audio track, or no frames from there on.
 */
export async function readAudioPiece(src: ByteSource, from: number, opts: { maxMs: number; maxBytes: number }): Promise<AudioPiece | null> {
  const tables = await readAudioTables(src);
  if (!tables || from >= tables.sampleCount || !tables.timescale) return null;
  const { moov, stbl, trak, mvhd, timescale, sizeOf } = tables;
  const stsd = child(moov, stbl, "stsd");
  const stts = child(moov, stbl, "stts");
  if (!stsd || !stts) throw new Mp4AudioError("not_mp4", "the audio track's sample table is incomplete");
  const starts = frameTimes(moov, stts, tables.sampleCount);
  const shift = editShiftMs(moov, tables);
  const ticks = starts.ticks;
  const frameMs = (ticks / timescale) * 1000;
  if (!(frameMs > 0)) throw malformed("frames with no length");

  // The frames that fit, and where each sits in the file.
  const offsets: number[] = [];
  const sizes: number[] = [];
  // Room for the tables a frame needs, beside its sound.
  let room = opts.maxBytes - 64 * 1024;
  const most = Math.max(1, Math.floor(opts.maxMs / frameMs));
  let first = 0;
  for (let c = 0; c < tables.offsets.length && sizes.length < most && room > 0; c++) {
    let at = tables.offsets[c];
    for (let k = 0; k < tables.perChunk[c]; k++) {
      const i = first + k;
      const size = sizeOf(i);
      if (i >= from && sizes.length < most) {
        room -= size + 4;
        if (room <= 0) break;
        offsets.push(at);
        sizes.push(size);
      }
      at += size;
    }
    first += tables.perChunk[c];
  }
  if (!sizes.length) return null;
  const data = await readRuns(src, offsets, sizes);

  const aac = fourcc(moov, fullPayload(stsd) + 8) === "mp4a";
  const levels: Array<number | null> = [];
  for (let i = 0, o = 0; i < sizes.length; o += sizes[i++]) levels.push(aac ? aacFrameLevel(data.subarray(o, o + sizes[i])) : null);
  const loud = levels.map((l) => l === null || l >= AUDIBLE_DB);

  let count = sizes.length;
  if (from + count < tables.sampleCount) count = quietestCut(levels, Math.ceil(CUT_SEARCH_MS / frameMs), Math.ceil(CUT_QUIET_MS / frameMs));
  const next = from + count < tables.sampleCount ? from + count : null;

  // The stretches of sound, and the frames that play them with a little quiet
  // around each.
  const quiet = Math.ceil(QUIET_KEPT_MS / frameMs);
  const stretches: Array<{ first: number; last: number; loud: number }> = [];
  for (let i = 0; i < count; i++) {
    if (!loud[i]) continue;
    const s = stretches.at(-1);
    if (s && i - s.last <= 2 * quiet) Object.assign(s, { last: i, loud: s.loud + 1 });
    else stretches.push({ first: i, last: i, loud: 1 });
  }
  const spoken = stretches.filter((s) => s.loud * frameMs >= AUDIBLE_MS);
  const frames: number[] = [];
  const stretchOf: number[] = [];
  spoken.forEach((s, n) => {
    for (let i = Math.max(s.first - quiet, (frames.at(-1) ?? -1) + 1); i <= Math.min(s.last + quiet, count - 1); i++) {
      frames.push(i);
      stretchOf.push(n);
    }
  });

  const kept = frames.map((i) => sizes[i]);
  const total = kept.reduce((n, l) => n + l, 0);
  const sound: Uint8Array[] = [];
  for (let i = 0, o = 0, f = 0; i < count; o += sizes[i++]) if (frames[f] === i && ++f) sound.push(data.subarray(o, o + sizes[i]));
  const head = m4aType();
  const movie = (dataAt: number) => pieceMovie(moov, { mvhd, trak, stbl, stsd }, kept, ticks, timescale, dataAt);
  const dataAt = head.length + movie(0).length + MDAT_HEADER;
  const fileMs = (i: number) => Math.max(0, Math.round((starts.at(from + i) / timescale) * 1000 + shift));
  return {
    bytes: frames.length ? concat([head, movie(dataAt), mdatHeaderOf(total), ...sound]) : new Uint8Array(0),
    durationMs: Math.round(frames.length * frameMs),
    heard: (fromMs, toMs) => {
      const parts = new Map<number, { first: number; last: number; ms: number }>();
      const end = Math.min(frames.length, Math.max(Math.floor(fromMs / frameMs) + 1, Math.ceil(toMs / frameMs)));
      for (let f = Math.max(0, Math.floor(fromMs / frameMs)); f < end; f++) {
        if (!loud[frames[f]]) continue;
        const part = parts.get(stretchOf[f]) ?? { first: frames[f], last: 0, ms: 0 };
        parts.set(stretchOf[f], Object.assign(part, { last: frames[f], ms: part.ms + frameMs }));
      }
      const all = [...parts.values()];
      const most = Math.max(0, ...all.map((p) => p.ms));
      if (most < Math.min(AUDIBLE_MS, toMs - fromMs) || !most) return null;
      const own = all.filter((p) => p.ms >= Math.min(EDGE_MS, most));
      return { t0: fileMs(own[0].first), t1: Math.round(fileMs(own.at(-1)!.last) + frameMs) };
    },
    next,
  };
}

/** The frame to cut before: the middle of the quietest `quiet` frames among
 *  the last `search` ones, by their loudest frame. */
function quietestCut(levels: Array<number | null>, search: number, quiet: number): number {
  const n = levels.length;
  let best = n;
  let bestLevel = Infinity;
  for (let i = Math.max(1, n - Math.min(search, n >> 1)); i + quiet <= n; i++) {
    let loudest = -Infinity;
    for (let k = i; k < i + quiet; k++) loudest = Math.max(loudest, levels[k] ?? 0);
    if (loudest <= bestLevel) {
      bestLevel = loudest;
      best = i + (quiet >> 1);
    }
  }
  return best;
}

/** When each frame starts in the track's ticks (stts), and how long a frame
 *  lasts (the length most of them have). */
function frameTimes(moov: Uint8Array, stts: Box, sampleCount: number): { ticks: number; at(i: number): number } {
  const n = u32(moov, fullPayload(stts));
  if (n > tableRoom(stts, 4, 8)) throw malformed("time table longer than its box");
  const runs: Array<{ first: number; start: number; ticks: number; count: number }> = [];
  let first = 0;
  let start = 0;
  for (let r = 0; r < n && first < sampleCount; r++) {
    const count = u32(moov, fullPayload(stts) + 4 + r * 8);
    const ticks = u32(moov, fullPayload(stts) + 8 + r * 8);
    runs.push({ first, start, ticks, count });
    first += count;
    start += count * ticks;
  }
  const weight = new Map<number, number>();
  for (const r of runs) weight.set(r.ticks, (weight.get(r.ticks) ?? 0) + r.count);
  const ticks = [...weight].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  return {
    ticks,
    at: (i) => {
      let lo = 0;
      let hi = runs.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (runs[mid].first <= i) lo = mid;
        else hi = mid - 1;
      }
      return runs[lo].start + (i - runs[lo].first) * runs[lo].ticks;
    },
  };
}

/** How far the track's own clock is from the film's: its edit list, when it
 *  has one, delays the sound (an empty edit) or skips its start. */
function editShiftMs(moov: Uint8Array, t: AudioTables): number {
  const elst = path(moov, t.trak, ["edts", "elst"]);
  if (!elst) return 0;
  const movieScale = u32(moov, fullPayload(t.mvhd) + (moov[t.mvhd.start + t.mvhd.headerSize] === 1 ? 16 : 8));
  const wide = moov[elst.start + elst.headerSize] === 1;
  const bytes = wide ? 20 : 12;
  const n = Math.min(u32(moov, fullPayload(elst)), tableRoom(elst, 4, bytes));
  let delay = 0;
  for (let i = 0; i < n; i++) {
    const at = fullPayload(elst) + 4 + i * bytes;
    const length = wide ? u64(moov, at) : u32(moov, at);
    const empty = u32(moov, at + (wide ? 8 : 4)) === 0xffffffff;
    if (!empty) return delay - ((wide ? u64(moov, at + 8) : u32(moov, at + 4)) / t.timescale) * 1000;
    if (movieScale) delay += (length / movieScale) * 1000;
  }
  return delay;
}

/** The movie header of a piece: the source's own boxes with their lengths
 *  rewritten, over tables that describe one run of frames at `dataAt`. */
function pieceMovie(
  moov: Uint8Array,
  from: { mvhd: Box; trak: Box; stbl: Box; stsd: Box },
  sizes: number[],
  ticks: number,
  timescale: number,
  dataAt: number,
): Uint8Array {
  const movieScale = u32(moov, fullPayload(from.mvhd) + (moov[from.mvhd.start + from.mvhd.headerSize] === 1 ? 16 : 8));
  const trackTicks = sizes.length * ticks;
  const movieTicks = Math.round((trackTicks / timescale) * movieScale);
  /** The box with its duration, `v0` or `v1` bytes into its payload. */
  const lasting = (box: Box, value: number, v0: number, v1: number) => {
    const out = slice(moov, box).slice();
    const dv = new DataView(out.buffer);
    const payload = box.headerSize + 4;
    if (out[box.headerSize] === 1) {
      dv.setUint32(payload + v1, 0);
      dv.setUint32(payload + v1 + 4, value);
    } else dv.setUint32(payload + v0, value);
    return out;
  };
  const table = (type: string, ...words: number[]) => {
    const body = new Uint8Array(4 + words.length * 4);
    const dv = new DataView(body.buffer);
    words.forEach((w, i) => dv.setUint32(4 + i * 4, w));
    return boxBytes(type, body);
  };
  const need = (parent: Box, type: string) => {
    const box = child(moov, parent, type);
    if (!box) throw new Mp4AudioError("not_mp4", `the audio track has no ${type}`);
    return box;
  };
  const mdia = need(from.trak, "mdia");
  const minf = need(mdia, "minf");
  const stbl = boxBytes(
    "stbl",
    slice(moov, from.stsd),
    table("stts", 1, sizes.length, ticks),
    table("stsc", 1, 1, sizes.length, 1),
    table("stsz", 0, sizes.length, ...sizes),
    table("stco", 1, dataAt),
  );
  const rest = boxesIn(moov, minf.start + minf.headerSize, minf.start + minf.size).filter((b) => b.type !== "stbl");
  return boxBytes(
    "moov",
    lasting(from.mvhd, movieTicks, 12, 20),
    boxBytes(
      "trak",
      lasting(need(from.trak, "tkhd"), movieTicks, 16, 24),
      boxBytes(
        "mdia",
        lasting(need(mdia, "mdhd"), trackTicks, 12, 20),
        slice(moov, need(mdia, "hdlr")),
        boxBytes("minf", ...rest.map((b) => slice(moov, b)), stbl),
      ),
    ),
  );
}

/** The object's size, from a one-byte read (a HEAD would need its own signature). */
export async function urlSize(url: string): Promise<number | null> {
  const res = await fetch(url, { headers: { Range: "bytes=0-0" } });
  if (res.status === 404 || res.status === 403) return null;
  const total = res.headers.get("content-range")?.match(/\/(\d+)$/)?.[1];
  await res.body?.cancel();
  if (total) return Number(total);
  const len = res.headers.get("content-length");
  return res.status === 200 && len ? Number(len) : null;
}

/** A ByteSource over a URL that answers Range requests (a presigned R2 GET). */
export function urlByteSource(url: string, size: number, fetchFn: typeof fetch = fetch): ByteSource {
  return {
    size,
    async read(offset, length) {
      const res = await fetchFn(url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
      if (res.status !== 206 && res.status !== 200) throw new Error(`range read ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      // A server that ignores Range answers 200 with the whole file.
      return res.status === 200 ? buf.subarray(offset, offset + length) : buf;
    },
  };
}

/** A ByteSource over bytes in memory (tests, small files). */
export function bufferByteSource(bytes: Uint8Array): ByteSource {
  return { size: bytes.length, read: async (o, l) => bytes.subarray(o, o + l) };
}
