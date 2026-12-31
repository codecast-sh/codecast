// What the recap draws from a call's lines: who held the floor, and where in
// the call each line number falls. Plain .ts so the component module exports
// only components.

import { formatCallTime } from "@codecast/shared/entities";
import type { CallNotes } from "@codecast/shared/contracts/callNotes";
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

export type SeqClock = ReturnType<typeof seqClock>;

/** Format a line span on the call's clock (`1:00–3:43`, or `1:00` for one line). */
export function formatSpanClock(clock: SeqClock, from?: number, to?: number): string | null {
  if (from === undefined) return null;
  const end = to ?? from;
  return end !== from ? `${formatCallTime(clock.start(from))}–${formatCallTime(clock.end(end))}` : formatCallTime(clock.start(from));
}

/** Format one topic section of the call's full notes for copying to the clipboard. */
export function formatTopicText(
  topic: Pick<CallNotes["topics"][number], "title" | "gist" | "points">,
  timeRange?: string | null,
): string {
  const head = timeRange ? `### ${topic.title} (${timeRange})` : `### ${topic.title}`;
  const blocks: string[] = [head];
  const gist = topic.gist.trim();
  if (gist) blocks.push(gist);
  const points = topic.points.map((p) => p.trim()).filter(Boolean);
  if (points.length > 0) blocks.push(points.map((p) => `- ${p}`).join("\n"));
  return blocks.join("\n\n");
}
