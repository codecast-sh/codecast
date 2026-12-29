import { hash53 } from "../../shared/contracts/inboxSplit";

// The height each canvas last settled at, so a row scrolled back into the
// virtualized transcript mounts at its real size and nothing under it jumps.
// Kept by a hash, for the newest few: a canvas can be large, and one still
// being written passes through here once per version.
const heights = new Map<string, number>();
const MAX_HEIGHTS = 200;

export function keepHeight(code: string, height: number) {
  const key = hash53(code);
  heights.delete(key);
  heights.set(key, height);
  if (heights.size > MAX_HEIGHTS) heights.delete(heights.keys().next().value!);
}

export const keptHeight = (code: string) => heights.get(hash53(code));
