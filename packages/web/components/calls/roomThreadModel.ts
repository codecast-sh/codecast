// The room thread's reading model: what people SAID folded into passages,
// interleaved by wall clock with what people TYPED, what an agent answered,
// and who came and went. Pure data, plain .ts on purpose (component modules
// export only components), so the stage rail and the call page render one
// model and the unit test beside it pins the folding rules.
//
// Turn indices are GLOBAL across passages: the call page selects turns by
// index and slices a flat list, so the flat list must be exactly the
// passages' turns laid end to end (see flatTurns).

import {
  groupTurns,
  oneSegmentTurns,
  type TranscriptSegment as TurnSegment,
  type Turn,
} from "./transcriptTurnModel";
import { speakerShortName } from "./speakers";

/** A silence at least this long between two segments starts a new passage. */
export const PASSAGE_SILENCE_MS = 20_000;
/** A passage never runs longer than this from its first segment's t0. */
export const PASSAGE_MAX_MS = 120_000;
/** The preview keeps about this many characters of "Name: words · Name: words". */
export const PASSAGE_PREVIEW_CHARS = 160;

/**
 * A transcript segment as the call queries return it: the turn model's
 * segment plus `at`, the row's creation time on the server clock. Chat rows
 * sort by that same clock, so passages and typed lines interleave without
 * mixing the scribe's clock (t0/t1) into the order.
 */
export type TranscriptSegment = TurnSegment & { at: number };

export type Speaker = { id: string; name: string };

/** The one promise the thread makes about an agent, worded once: on the
 *  Add button, in the empty card, on the event line and in the picker. */
export const HEARS = "hears the room and answers here";

export type Passage = {
  kind: "passage";
  index: number;
  /** Transcript clock (ms from the start) of the first and last segment. */
  t0: number;
  t1: number;
  /** Wall clock of the first segment: what the timeline sorts by. */
  at: number;
  /** Unique, in order of first appearance. */
  speakers: Speaker[];
  /** Global indices: passage n's first turn follows passage n-1's last. */
  turns: Turn[];
  segments: TranscriptSegment[];
  wordCount: number;
  /** "Name: words · Name: words", clamped to PASSAGE_PREVIEW_CHARS. */
  preview: string;
};

export type RoomEventKind =
  | "agent_joined"
  | "agent_left"
  | "agent_failed"
  | "transcribe_on"
  | "transcribe_off"
  | "record_on"
  | "record_off"
  | "record_lost"
  | "record_deleted"
  | "frame_shared"
  | "video_shared"
  | "video_unshared"
  | "link_on"
  | "link_off"
  | "guest_admitted"
  | "guest_removed"
  | "stage_pinned";

export type AgentRef = {
  conversation_id: string;
  short_id: string | null;
  title: string;
  agent_type: string;
  /** What the room calls it (its character); absent on rows cached before
   *  the server sent it, when the title stands in. */
  name?: string;
  character_avatar?: string | null;
  character_name?: string | null;
};

/** A row of callChat.list. An event row has `event` set and an empty text. */
export type ThreadRow = {
  _id: string;
  user_id: string;
  user_name: string;
  user_image?: string;
  text: string;
  attachments?: { storage_id: string; [k: string]: unknown }[] | null;
  at: number;
  mine: boolean;
  agent: AgentRef | null;
  event?: string | null;
  /** Why a recording ended (record_off), a CallRecordingStopReason:
   *  "pressed", "huddle_ended", "room_empty", "limit", "ended" or "failed";
   *  a failure's plain words ride in `text`. */
  event_reason?: string | null;
  /** The guest who pressed Stop, when a guest did: the row is owned by the
   *  presser then, and `user_name` already carries this name. */
  event_guest_name?: string | null;
  /** The recording run a record_on / record_off / record_lost / record_deleted line is
   *  about; absent on lines written before runs were named. */
  event_run_id?: string | null;
  /** record_deleted: what the deleted run had filmed, in ms on the call's
   *  clock; video_shared: the stretch of the call the public link now
   *  shows. */
  event_span?: { from_ms: number; to_ms: number } | null;
  /** The huddle the line was said in (callChat.insertRoomRow); absent while
   *  it is still sending, or for a line typed with no huddle running. */
  transcript_id?: string | null;
};

export type ChatRow = ThreadRow & { event?: null | undefined };
export type EventRow = ThreadRow & { event: RoomEventKind };

export type TimelineItem =
  | Passage
  | { kind: "chat"; at: number; row: ChatRow }
  | { kind: "event"; at: number; row: EventRow };

export type BuildPassagesOptions = {
  /**
   * A recording has one microphone and no room chat: split by time only
   * (breakpoints are ignored) and keep one segment per turn, so the page's
   * audio seek still lands on a single line.
   */
  recording?: boolean;
};

export function isEventRow(row: ThreadRow): row is EventRow {
  return typeof row.event === "string" && row.event.length > 0;
}

/** Cut to `max` characters with an ellipsis; shorter text is returned as is. */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

export function countWords(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

/**
 * Fold segments into passages. A new passage starts when the silence before
 * a segment is at least PASSAGE_SILENCE_MS, when adding it would carry the
 * passage past PASSAGE_MAX_MS from its first t0, or when a breakpoint (the
 * `at` of a typed, agent or event row) falls between the previous segment
 * and this one on the wall clock.
 */
export function buildPassages(
  segments: TranscriptSegment[],
  breakAts: number[] = [],
  opts: BuildPassagesOptions = {},
): Passage[] {
  const ordered = [...segments].sort((a, b) => a.seq - b.seq);
  const breaks = opts.recording ? [] : [...breakAts].sort((a, b) => a - b);
  const runs: TranscriptSegment[][] = [];
  let bi = 0;
  for (const s of ordered) {
    const run = runs[runs.length - 1];
    if (!run) {
      runs.push([s]);
      continue;
    }
    const prev = run[run.length - 1];
    const first = run[0];
    const silence = s.t0 - (prev.t1 ?? prev.t0) >= PASSAGE_SILENCE_MS;
    const tooLong = (s.t1 ?? s.t0) - first.t0 > PASSAGE_MAX_MS;
    // Breakpoints are sorted, so skip the ones already behind the previous
    // segment; the first remaining one splits if it lands at or before this
    // segment's wall clock.
    while (bi < breaks.length && breaks[bi] <= prev.at) bi++;
    const typedBetween = bi < breaks.length && breaks[bi] <= s.at;
    if (silence || tooLong || typedBetween) runs.push([s]);
    else run.push(s);
  }
  const toTurns = opts.recording ? oneSegmentTurns : groupTurns;
  let offset = 0;
  return runs.map((run, index) => {
    const turns = toTurns(run).map((t) => ({ ...t, index: offset + t.index }));
    offset += turns.length;
    const speakers: Speaker[] = [];
    const seen = new Set<string>();
    for (const s of run) {
      if (seen.has(s.speaker_id)) continue;
      seen.add(s.speaker_id);
      speakers.push({ id: s.speaker_id, name: s.speaker_name });
    }
    return {
      kind: "passage",
      index,
      t0: run[0].t0,
      t1: run.reduce((m, s) => Math.max(m, s.t1 ?? s.t0), run[0].t0),
      at: run[0].at,
      speakers,
      turns,
      segments: run,
      wordCount: run.reduce((n, s) => n + countWords(s.text), 0),
      preview: previewOf(turns, speakers.length === 1),
    };
  });
}

/** The passages' turns laid end to end: the list the call page selects in. */
export function flatTurns(passages: Passage[]): Turn[] {
  return passages.flatMap((p) => p.turns);
}

/**
 * The room in time order. Ties on `at` put rows before passages: a passage
 * that starts at the same instant a line was typed was split by that line,
 * so the line reads first. Equal kinds keep their input order.
 */
export function mergeTimeline(passages: Passage[], rows: ThreadRow[]): TimelineItem[] {
  const items: TimelineItem[] = [...passages];
  for (const row of rows) {
    items.push(isEventRow(row) ? { kind: "event", at: row.at, row } : { kind: "chat", at: row.at, row: row as ChatRow });
  }
  return items.sort((a, b) => a.at - b.at || rank(a) - rank(b));
}

function rank(item: TimelineItem): number {
  return item.kind === "passage" ? 1 : 0;
}

/** The name before the words earns its place only when the preview changes
 *  speaker: a passage with one speaker (a recording's microphone, one person
 *  talking) has the name in its head already. */
function previewOf(turns: Turn[], single: boolean): string {
  let out = "";
  for (const t of turns) {
    const words = t.segments.map((s) => s.text.trim()).filter(Boolean).join(" ");
    if (!words) continue;
    const piece = single ? words : `${speakerShortName(t.speaker_name, t.speaker_id)}: ${words}`;
    out = out ? `${out} · ${piece}` : piece;
    if (out.length > PASSAGE_PREVIEW_CHARS) break;
  }
  return clip(out, PASSAGE_PREVIEW_CHARS);
}

/** Which huddle a thread shows: its record's id and start, the viewer's join
 *  time when there is no record yet, and its end once it ended. */
export type ThreadAnchor = { callId?: string; anchorAt?: number; sinceAt?: number; endedAt?: number };

/** The rows that belong to one huddle. A line belongs to the huddle the
 *  server stamped it with (callChat.insertRoomRow). One with no stamp yet
 *  (still sending, or typed before the huddle's record started) is this
 *  huddle's when it came after the record started, or after the viewer
 *  joined when there is no record. A room outlives its huddles and its key
 *  names who opened it, not who was on each call, so another huddle's lines
 *  never show here. With nothing to anchor on, typed lines cannot be set
 *  apart and stay; an event row is always one huddle's log. */
export function callThreadRows<R extends ThreadRow & { pending?: boolean }>(rows: R[], a: ThreadAnchor): R[] {
  const since = a.anchorAt ?? a.sinceAt;
  return rows.filter((r) => ofCallThread(r, a) || (!r.event && since === undefined && !a.callId));
}

/** The row was written in this huddle (callThreadRows has the rule). */
export function ofCallThread(r: ThreadRow & { pending?: boolean }, a: ThreadAnchor): boolean {
  const since = a.anchorAt ?? a.sinceAt;
  return r.transcript_id
    ? r.transcript_id === a.callId
    : !!r.pending || (since !== undefined && r.at >= since && (a.endedAt === undefined || r.at <= a.endedAt));
}

/** An event row as one plain line, for a surface that draws text only (the
 *  phone). `actor` is who did it as the reader should see them ("You",
 *  "Ana"). Null for a kind this build does not know: nothing beats
 *  something untrue. */
export function roomEventText(row: EventRow, actor: string): string | null {
  const agent = row.agent ? (row.agent.name ?? row.agent.title) : "an agent";
  switch (row.event) {
    case "agent_joined":
      return `${actor} added ${agent}`;
    case "agent_left":
      return `${agent} left the room`;
    case "agent_failed":
      return row.text ? `${agent} could not answer · ${row.text}` : `${agent} could not answer`;
    case "transcribe_on":
      return `${actor} switched transcription on`;
    case "transcribe_off":
      return `${actor} switched transcription off`;
    case "record_on":
      return `${actor} started recording`;
    case "record_off":
      return row.event_reason === "failed" ? "The recording stopped by itself" : `${actor} stopped recording`;
    case "record_lost":
      return "The recording was lost";
    case "record_deleted":
      return `${actor} deleted a recording`;
    case "frame_shared":
      return `${actor} shared a frame`;
    case "video_shared":
      return `${actor} shared the video by link`;
    case "video_unshared":
      return `${actor} stopped sharing the video`;
    case "link_on":
      return `${actor} opened the call's public link`;
    case "link_off":
      return `${actor} closed the call's public link`;
    case "guest_admitted":
      return `${actor} let ${row.event_guest_name ?? "a guest"} in`;
    case "guest_removed":
      return `${actor} removed ${row.event_guest_name ?? "a guest"}`;
    case "stage_pinned":
      return `${row.agent ? agent : actor} put ${row.text || "something"} on the stage`;
    default:
      return null;
  }
}
