// What the recap draws from a call's lines: who held the floor, and where in
// the call each line number falls. Plain .ts so the component module exports
// only components.

import type { TranscriptSegment } from "./transcriptTurnModel";

export type TalkShare = { id: string; name: string; words: number; share: number };

/** Each speaker's share of the words spoken, largest first. */
export function talkShare(segments: ReadonlyArray<Pick<TranscriptSegment, "speaker_id" | "speaker_name" | "text">>): TalkShare[] {
  const by = new Map<string, TalkShare>();
  let total = 0;
  for (const s of segments) {
    const n = s.text.split(/\s+/).filter(Boolean).length;
    if (!n) continue;
    total += n;
    const row = by.get(s.speaker_id) ?? { id: s.speaker_id, name: s.speaker_name, words: 0, share: 0 };
    row.words += n;
    by.set(s.speaker_id, row);
  }
  return [...by.values()].map((r) => ({ ...r, share: r.words / total })).sort((a, b) => b.words - a.words);
}

/** Where line numbers sit in the call, in ms from its start. A number with no
 *  line of its own (a gap in the seq) takes the nearest line before it. */
export function seqClock(segments: ReadonlyArray<Pick<TranscriptSegment, "seq" | "t0" | "t1">>) {
  const sorted = [...segments].sort((a, b) => a.seq - b.seq);
  const find = (seq: number) => {
    let lo = 0;
    let hi = sorted.length - 1;
    let hit = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid].seq <= seq) {
        hit = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return sorted[Math.max(0, hit)];
  };
  const last = sorted[sorted.length - 1];
  const length = last ? Math.max(last.t1 ?? last.t0, last.t0) : 0;
  return {
    length,
    start: (seq: number) => find(seq)?.t0 ?? 0,
    end: (seq: number) => {
      const s = find(seq);
      return s ? Math.max(s.t1 ?? s.t0, s.t0) : 0;
    },
  };
}
