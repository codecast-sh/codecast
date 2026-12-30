/** Where a compaction summary is filed (parser.ts) and what it covers, for a transcript rebuilt from stored rows (jsonlGenerator.ts). */
import { isCompactionSummaryMessage } from "@codecast/shared/contracts";
import type { ExportedMessage } from "./jsonlGenerator.js";
import { linesBefore } from "./transcriptLookBack.js";

/** The latest compaction summary, or -1. A rebuild starts there: Claude Code's
 *  own context after compacting was that summary and what followed it. */
export function latestCompactionSummaryIndex(messages: ExportedMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user" && isCompactionSummaryMessage(messages[i].content)) return i;
  }
  return -1;
}

/** Where the summary's coverage ends: the first row it does not cover. Usually
 *  the summary's own place; earlier when it was written ahead of its
 *  compaction, whose rows in between Claude Code keeps beside it. */
export function summaryCoverageEnd(messages: ExportedMessage[], summaryIndex: number): number {
  const coversUntil = messages[summaryIndex]?.covers_until;
  if (!coversUntil) return summaryIndex;
  const until = Date.parse(coversUntil);
  let end = summaryIndex;
  while (end > 0 && Date.parse(messages[end - 1].timestamp) > until) end -= 1;
  return end;
}

/** Claude Code can write a compaction summary ahead of time and insert it when
 *  it compacts, up to an hour later, still stamped with the time it was
 *  written. It is filed where it was inserted, right after its boundary, and
 *  covers nothing after it was written, so a rebuild keeps those rows. */
export function summaryTimes(writtenAt: number, latestEntryAt: number): { timestamp: number; coversUntil?: number } {
  return latestEntryAt > writtenAt ? { timestamp: latestEntryAt, coversUntil: writtenAt } : { timestamp: writtenAt };
}

const LOOK_BACK_ENTRIES = 20;

/** When the transcript stood just before `offset`: what summaryTimes needs for
 *  a summary whose boundary an earlier window already read. */
export async function entryTimeBefore(file: string, offset: number, maxLineBytes?: number): Promise<number> {
  let latest = 0;
  let seen = 0;
  await linesBefore(file, offset, (line) => {
    if (!line.includes('"timestamp"')) return false;
    let entry;
    try { entry = JSON.parse(line); } catch { return false; }
    const at = typeof entry?.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    if (!Number.isFinite(at)) return false;
    latest = Math.max(latest, at);
    return entry.subtype === "compact_boundary" || ++seen >= LOOK_BACK_ENTRIES;
  }, maxLineBytes);
  return latest;
}
