// The desktop recorder's per-input loudness log, as it is uploaded beside a
// recording. Written by packages/web/lib/calls/trackLevels.ts, read by
// packages/convex/convex/lib/trackLevels.ts.

/** Each input is one byte per hop, base64: 0 for a hop with no sample, else
 *  dBFS + LEVEL_OFFSET_DB (1 is -120 dBFS, 121 is 0 dBFS). */
export type TrackLevelsFile = { v: 1; hop_ms: number; mic: string; system: string | null };

export const LEVEL_UNSAMPLED = 0;
export const LEVEL_OFFSET_DB = 121;

/** A dBFS value as a level byte, clamped to the sampled range 1..121. */
export function dbToLevel(db: number): number {
  return Math.max(1, Math.min(LEVEL_OFFSET_DB, Math.round(db + LEVEL_OFFSET_DB)));
}
