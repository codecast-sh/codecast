// The orchestration of one `cast read`: which lines a read covers, and the
// scan-then-fetch steps it drives through the conversations read queries
// (scanConversationLines, readConversationLines). Pure over the steps it is
// handed, so the HTTP route can run it without importing conversations.ts,
// which sits in the big import cycle (ct-92432).
import { countMatches } from "@codecast/shared/search";
import { isCompactionSummaryMessage } from "@codecast/shared/contracts";
import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { approxMessageBytes } from "../userMessagesFilter";
import { lineMarks, MARK_AFTER_STEPS, markBefore, type LineMark } from "./lineMarks";

/**
 * A row a compaction writes: its boundary, its summary, and Claude Code's
 * idle-compaction notice. None is anyone's words, and after an idle compaction
 * all three sit after the session's final answer.
 */
export function isCompactionRow(m: { role?: string; subtype?: string; content?: string }): boolean {
  if (m.role === "system") return m.subtype === "compact_boundary" || (m.subtype === "informational" && /^Compacted while idle\b/.test(m.content ?? ""));
  return m.role === "user" && isCompactionSummaryMessage(m.content);
}

/** How many of the newest rows (indexes 0.. of a newest-first scan) are one trailing compaction. */
export function trailingCompaction(compaction: readonly number[], scanned: number): number {
  const rows = new Set(compaction);
  let n = 0;
  while (n < scanned && rows.has(n)) n++;
  return n;
}

/** Messages one readConversationLines call returns at most. */
export const READ_PAGE_SIZE = 50;

/**
 * Bytes of message documents one step of a read deserializes before it hands
 * back a cursor. Rows carry inline image data, thinking and embeddings, so a
 * row count says nothing about memory: loading every row of a long session in
 * one query ran out of Convex's 64 MB heap (`cast read`, `cast summary` and
 * `cast diff` all failed on such a session, 2026-09-23).
 */
export const READ_STEP_BYTES = 4_000_000;

/**
 * The lines a read covers.
 *
 * An explicit range means every line in it, and a start with no end reads to
 * the last message, as `cast read` documents. With no range at all a read is
 * the first twenty lines, and an anchored read is a window of `context` lines
 * on each side of the anchor. Pass `Infinity` as the count to learn how many
 * lines the scan must reach before the true count is known.
 */
export function readRange(
  nonEmptyCount: number,
  args: { start_line?: number; end_line?: number; context?: number },
  targetLine: number | undefined,
): { startLine: number; lastLine: number } {
  let startLine: number;
  let endLine: number;
  if (targetLine !== undefined && args.start_line === undefined && args.end_line === undefined) {
    const ctxN = Math.min(Math.floor((READ_PAGE_SIZE - 1) / 2), Math.max(0, args.context ?? 10));
    startLine = Math.max(1, targetLine - ctxN);
    endLine = targetLine + ctxN;
  } else if (args.start_line === undefined && args.end_line === undefined) {
    startLine = 1;
    endLine = 20;
  } else {
    startLine = Math.max(1, args.start_line ?? 1);
    endLine = args.end_line ?? Infinity;
  }
  return { startLine, lastLine: Math.min(endLine, nonEmptyCount) };
}

type ReadRangeArgs = {
  api_token: string;
  conversation_id: string;
  start_line?: number;
  end_line?: number;
  full_content?: boolean;
  around_message_id?: string;
  context?: number;
  include_file_changes?: boolean;
  // The last N messages, found by scanning newest first.
  tail?: number;
  // Only the messages holding this text (in their words, tool calls or tool
  // results), with their true line numbers; a range narrows where to look.
  grep?: string;
};

/**
 * A message's place in a scan: its key in messages.by_conversation_timestamp,
 * which orders by `timestamp` and then, as every Convex index does, by
 * `_creationTime`.
 */
export type ScanPosition = { timestamp: number; creation_time: number };

/** Negative when `a` comes before `b` in an oldest-first scan. */
export function comparePosition(a: ScanPosition, b: ScanPosition): number {
  return a.timestamp - b.timestamp || a.creation_time - b.creation_time;
}

/**
 * Where a scan resumes: rows at this position, of which `skip` were already
 * scanned (two rows can share one). A cursor without `timestamp` comes from a
 * release that scanned in `_creationTime` order; streamMessageRows places it
 * at the row it names.
 */
export type ScanCursor = { timestamp?: number; creation_time: number; skip: number };

export const scanCursorValidator = v.object({ timestamp: v.optional(v.number()), creation_time: v.number(), skip: v.number() });
export const scanPositionValidator = v.object({ timestamp: v.number(), creation_time: v.number() });

/**
 * The scan position a cursor resumes at. A cursor from an older release
 * carries only the `_creationTime` of the last row it read; it resumes at that
 * row's place in timestamp order, found through the system creation-time
 * index (or at a timestamp equal to that creation time when the row is gone).
 */
export async function scanResumePosition(ctx: { db: any }, conversationId: Id<"conversations">, after: ScanCursor): Promise<ScanPosition> {
  if (after.timestamp !== undefined) return { timestamp: after.timestamp, creation_time: after.creation_time };
  const row = await ctx.db
    .query("messages")
    .withIndex("by_creation_time", (q: any) => q.eq("_creationTime", after.creation_time))
    .filter((q: any) => q.eq(q.field("conversation_id"), conversationId))
    .first();
  return { timestamp: row?.timestamp ?? after.creation_time, creation_time: after.creation_time };
}

/**
 * Stream a conversation's message rows from a resume point, so only one row
 * body is in the heap at a time, until READ_STEP_BYTES have been read or
 * `visit` returns true. Returns where the next step resumes, or undefined once
 * the last row is read.
 */
export async function streamMessageRows(
  ctx: QueryCtx,
  conversationId: Id<"conversations">,
  after: ScanCursor | undefined,
  order: "asc" | "desc",
  visit: (m: Doc<"messages">) => boolean | void,
): Promise<ScanCursor | undefined> {
  const from = after && (await scanResumePosition(ctx, conversationId, after));
  const asc = order === "asc";
  const range = (bound: (q: any) => any) =>
    ctx.db.query("messages").withIndex("by_conversation_timestamp", (q) => bound(q.eq("conversation_id", conversationId))).order(order);
  // by_conversation_timestamp orders by (timestamp, _creationTime): a resume
  // reads the rest of the cursor's timestamp from its creation time on, then
  // every later (or, newest first, earlier) timestamp.
  const segments = !from
    ? [range((q) => q)]
    : [
        range((q) => {
          const at = q.eq("timestamp", from.timestamp);
          return asc ? at.gte("_creationTime", from.creation_time) : at.lte("_creationTime", from.creation_time);
        }),
        range((q) => (asc ? q.gt("timestamp", from.timestamp) : q.lt("timestamp", from.timestamp))),
      ];
  let bytes = 0;
  let last: ScanPosition | undefined = from;
  let samePosition = after?.skip ?? 0;
  let toSkip = after?.skip ?? 0;
  for (const rows of segments) {
    for await (const m of rows) {
      const at: ScanPosition = { timestamp: m.timestamp, creation_time: m._creationTime };
      if (toSkip > 0 && from && comparePosition(at, from) === 0) {
        toSkip--;
        continue;
      }
      toSkip = 0;
      samePosition = last && comparePosition(at, last) === 0 ? samePosition + 1 : 1;
      last = at;
      bytes += approxMessageBytes(m as any);
      if (visit(m) === true || bytes >= READ_STEP_BYTES) return { ...at, skip: samePosition };
    }
  }
  return undefined;
}

/** The saved mark a read from `from` can start at: before that line, or before the window around the anchor. */
export async function markForRead(ctx: QueryCtx, conversationId: Id<"conversations">, from: number | "around", anchorId?: string): Promise<LineMark | undefined> {
  const marks = await lineMarks(ctx, conversationId);
  if (!marks.length) return undefined;
  const id = anchorId === undefined ? null : ctx.db.normalizeId("messages", anchorId);
  const anchor = id && (await ctx.db.get(id));
  // The scan must still meet the anchor, so it starts before it.
  const before = anchor?.conversation_id === conversationId ? anchor.timestamp : undefined;
  if (from !== "around") return markBefore(marks, from - 1, before);
  const nearest = before === undefined ? undefined : markBefore(marks, Infinity, before);
  return nearest && markBefore(marks, nearest.line - READ_PAGE_SIZE, before);
}

type ReadSteps = {
  scan: (args: {
    api_token: string;
    conversation_id: string;
    after?: ScanCursor;
    newest_first?: boolean;
    around_message_id?: string;
    include_file_changes?: boolean;
    grep?: string;
    from_line?: number | "around";
  }) => Promise<any>;
  /** Save line marks along a conversation whose read took a long scan. */
  mark?: (conversationId: string) => Promise<unknown>;
  fetch: (args: {
    api_token: string;
    conversation_id: string;
    ids: string[];
    first_line: number;
    lines?: number[];
    full_content?: boolean;
  }) => Promise<any>;
};

/** Messages a tail read returns at most. */
export const READ_TAIL_MAX = 500;

/** Matching messages a --grep read returns at most; the next read starts past the last one. */
export const READ_GREP_MAX = 30;

/** Whether a message holds any of the find terms: in its words, its tool calls' input, or its tool results. */
export function messageHasFindTerms(
  m: { content?: string; tool_calls?: Array<{ input?: string }>; tool_results?: Array<{ content?: string }> },
  terms: string[],
): boolean {
  if (m.content && countMatches(m.content, terms) > 0) return true;
  if (m.tool_calls?.some((tc) => tc.input && countMatches(tc.input, terms) > 0)) return true;
  return !!m.tool_results?.some((tr) => typeof tr.content === "string" && countMatches(tr.content, terms) > 0);
}

/**
 * Scan steps until `enough` says the ids cover what the read needs, or the
 * last row is read. The first step carries the header and the file changes.
 * `offset` is how many lines a saved mark let the scan pass over: ids[0] is
 * line offset + 1. A long scan asks for marks, so the next read starts nearer.
 */
async function scanLines(
  steps: ReadSteps,
  args: ReadRangeArgs,
  newestFirst: boolean,
  enough: (ids: string[], anchorIndex: number | undefined, matches: number[], compaction: number[], offset: number) => boolean,
  fromLine?: number | "around",
) {
  const ids: string[] = [];
  // Indexes into `ids` of the rows holding args.grep.
  const matches: number[] = [];
  // Indexes into `ids` of a compaction's rows (newest-first scans only).
  const compaction: number[] = [];
  let head: any;
  let anchorIndex: number | undefined;
  let after: ScanCursor | undefined;
  let offset = 0;
  for (let taken = 1; ; taken++) {
    const step = await steps.scan({
      api_token: args.api_token,
      // Every step after the first names the conversation the first one
      // resolved, so a short id shared by several cannot switch mid-read.
      conversation_id: head?.conversation?.id ?? args.conversation_id,
      after,
      newest_first: newestFirst || undefined,
      around_message_id: anchorIndex === undefined ? args.around_message_id : undefined,
      include_file_changes: head ? undefined : args.include_file_changes,
      grep: args.grep,
      from_line: head ? undefined : fromLine,
    });
    if (step?.error) return { error: step };
    if (!head) offset = step.line_offset ?? 0;
    head ??= step;
    if (step.anchor_index !== undefined && anchorIndex === undefined) anchorIndex = ids.length + step.anchor_index;
    for (const i of step.matches ?? []) matches.push(ids.length + i);
    for (const i of step.compaction ?? []) compaction.push(ids.length + i);
    ids.push(...step.ids);
    after = step.cursor;
    if (!after || enough(ids, anchorIndex, matches, compaction, offset)) {
      if (!newestFirst && taken >= MARK_AFTER_STEPS) await steps.mark?.(head.conversation.id);
      return { ids, head, anchorIndex, matches, compaction, offset, complete: !after };
    }
  }
}

/** Fetch the messages behind `ids` in steps, numbered from `firstLine`, or by `lines` when they are not consecutive. */
async function fetchLines(steps: ReadSteps, args: ReadRangeArgs, ids: string[], firstLine: number, lines?: number[]) {
  const messages: any[] = [];
  let done = 0;
  while (done < ids.length) {
    const page = await steps.fetch({
      api_token: args.api_token,
      conversation_id: args.conversation_id,
      // One step reads at most READ_PAGE_SIZE rows, so it is handed no more:
      // a long range's whole remainder overruns Convex's 8192-element argument cap.
      ids: ids.slice(done, done + READ_PAGE_SIZE),
      first_line: firstLine + done,
      ...(lines ? { lines: lines.slice(done, done + READ_PAGE_SIZE) } : {}),
      full_content: args.full_content,
    });
    if (page?.error) return { error: page };
    messages.push(...page.messages);
    done += page.consumed;
  }
  return { messages };
}

/** The read's args, naming the conversation the scan resolved rather than the ref the caller typed. */
function pinnedTo(args: ReadRangeArgs, head: any): ReadRangeArgs {
  const id = head?.conversation?.id;
  return typeof id === "string" && id ? { ...args, conversation_id: id } : args;
}

/**
 * Read a range of a conversation in steps that each stay under a byte budget.
 *
 * Line numbers count only non-empty messages, so the lines cannot be found
 * without reading the rows before them, back to the nearest saved mark. The
 * scan steps return just the ids of the non-empty rows, and stop as soon as
 * the range (and the anchor) is reached. The fetch steps then load only the rows in the range.
 *
 * A tail read scans newest first and stops after N messages. When that scan
 * reaches the first row the lines carry their true numbers; otherwise the
 * true numbers are unknown without reading the whole session, so the lines
 * count back from the end: -1 is the last message.
 */
export async function readConversationRange(steps: ReadSteps, args: ReadRangeArgs): Promise<any> {
  if (args.tail !== undefined) {
    const n = Math.max(1, Math.min(Math.floor(args.tail), READ_TAIL_MAX));
    // A compaction at the very end (an idle one writes its boundary, summary
    // and notice after the final answer) is skipped, so the tail ends on what
    // the session last said; the reply names the rows it stepped over.
    const scan = await scanLines(steps, { ...args, around_message_id: undefined, grep: undefined }, true,
      (ids, _a, _m, compaction) => ids.length >= n + trailingCompaction(compaction, ids.length));
    if ("error" in scan) return scan.error;
    let skipped = trailingCompaction(scan.compaction, scan.ids.length);
    if (skipped === scan.ids.length) skipped = 0;
    const ids = scan.ids.slice(skipped, skipped + n).reverse();
    const count = scan.complete ? scan.ids.length : Math.max(scan.ids.length, scan.head.conversation.message_count ?? 0);
    const fetched = await fetchLines(steps, pinnedTo(args, scan.head), ids, scan.complete ? count - skipped - ids.length + 1 : -(skipped + ids.length));
    if ("error" in fetched) return fetched.error;
    return {
      conversation: { ...scan.head.conversation, message_count: count, message_count_exact: scan.complete },
      messages: fetched.messages,
      ...(skipped ? { skipped_compaction: skipped } : {}),
    };
  }

  if (args.grep !== undefined) {
    // Scan from the start (line numbers need every row before them) until one
    // match past the page is found, so the reply can say more follow.
    const start = Math.max(1, args.start_line ?? 1);
    const end = args.end_line ?? Infinity;
    const inRange = (matches: number[], offset: number) => matches.filter((i) => offset + i + 1 >= start && offset + i + 1 <= end);
    const scan = await scanLines(steps, { ...args, around_message_id: undefined }, false, (ids, _a, matches, _c, offset) =>
      offset + ids.length >= end || inRange(matches, offset).length > READ_GREP_MAX, start > 1 ? start : undefined);
    if ("error" in scan) return scan.error;
    const { offset } = scan;
    const scanned = offset + scan.ids.length;
    const hits = inRange(scan.matches, offset);
    const shown = hits.slice(0, READ_GREP_MAX);
    const fetched = await fetchLines(steps, pinnedTo(args, scan.head), shown.map((i) => scan.ids[i]), 0, shown.map((i) => offset + i + 1));
    if ("error" in fetched) return fetched.error;
    const count = scan.complete ? scanned : Math.max(scanned, scan.head.conversation.message_count ?? 0);
    return {
      conversation: { ...scan.head.conversation, message_count: count, message_count_exact: scan.complete },
      messages: fetched.messages,
      grep: { matches: shown.length, searched: Math.max(0, Math.min(scanned, end) - start + 1), more: hits.length > shown.length },
    };
  }

  const anchorPending = (anchorIndex: number | undefined) => args.around_message_id !== undefined && anchorIndex === undefined;
  const noRange = args.start_line === undefined && args.end_line === undefined;
  const fromLine = args.start_line !== undefined && args.start_line > 1 ? args.start_line : noRange && args.around_message_id !== undefined ? "around" : undefined;
  const scan = await scanLines(steps, args, false, (ids, anchorIndex, _m, _c, offset) =>
    offset + ids.length >= readRange(Infinity, args, anchorIndex === undefined ? undefined : offset + anchorIndex + 1).lastLine && !anchorPending(anchorIndex), fromLine);
  if ("error" in scan) return scan.error;
  const { ids, head, anchorIndex, offset, complete } = scan;
  const scanned = offset + ids.length;

  // An anchor on an empty row snaps to the next visible line, or the last one.
  const targetLine = anchorIndex === undefined || scanned === 0 ? undefined : Math.min(offset + anchorIndex + 1, scanned);
  // The stored count includes empty rows; it stands in only when the scan stopped early.
  const count = complete ? scanned : Math.max(scanned, head.conversation.message_count ?? 0);
  const { startLine, lastLine } = readRange(count, args, targetLine);
  const fetched = await fetchLines(steps, pinnedTo(args, head), ids.slice(startLine - 1 - offset, Math.max(0, Math.min(lastLine, scanned) - offset)), startLine);
  if ("error" in fetched) return fetched.error;

  const { file_changes, file_changes_truncated } = head;
  return {
    conversation: { ...head.conversation, message_count: count, message_count_exact: complete },
    messages: fetched.messages,
    ...(args.include_file_changes ? { file_changes, file_changes_truncated } : {}),
    // Line of the anchored message (1-based) so callers can highlight it.
    target_line: targetLine,
    target_message_id: targetLine !== undefined ? args.around_message_id : undefined,
    target_missing: (args.around_message_id !== undefined && targetLine === undefined) || undefined,
  };
}

type EarlySummary = { message_id: Id<"messages">; timestamp: number };

/** What storing `row` adds to its conversation: a pointer to the newest summary written ahead of its compaction. */
export function earlySummaryPatch(
  current: EarlySummary | undefined,
  row: { _id: Id<"messages">; timestamp: number; covers_until?: number },
): { early_summary?: EarlySummary } {
  const ahead = row.covers_until !== undefined && row.covers_until < row.timestamp;
  return ahead && row.timestamp >= (current?.timestamp ?? 0) ? { early_summary: { message_id: row._id, timestamp: row.timestamp } } : {};
}

/**
 * Where an export hands out the newest summary written ahead of its compaction.
 * It is stored at the compaction, with the time it was written in
 * `covers_until`. A CLI before 1.1.735 does not know that field and drops the
 * rows between the two from a rebuilt session, so it goes out where it was
 * written: every CLI rebuilds right from that order, and a rebuild reads only
 * the newest one. One that arrives after the first page is left out, because
 * its place may have gone out already; the rows it covers all go out.
 */
export function earlySummaryPlacer(early: Doc<"messages"> | null, resumedAt: number | undefined) {
  const writtenAt = early?.covers_until ?? Infinity;
  let placed = (resumedAt ?? 0) > writtenAt;
  return (row: Doc<"messages">): Array<{ row: Doc<"messages">; timestamp: number; covers_until?: number }> => {
    const out: Array<{ row: Doc<"messages">; timestamp: number; covers_until?: number }> = [];
    if (early && !placed && row.timestamp > writtenAt) {
      placed = true;
      out.push({ row: early, timestamp: writtenAt });
    }
    const arrivedLater = row.covers_until !== undefined && row.timestamp >= (early?.timestamp ?? 0);
    if (row._id !== early?._id && !arrivedLater) out.push({ row, timestamp: row.timestamp, covers_until: row.covers_until });
    return out;
  };
}
