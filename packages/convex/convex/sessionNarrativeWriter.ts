// Writes one session overview (sessionNarratives.ts). It reads the messages
// after the last stretch already in notes, puts any stretch that no longer fits
// into notes of its own, and asks for the overview from what people typed, the
// notes and the messages since. Its own module so the row's reads and writes do
// not load the conversations graph the scan needs.
import { v } from "convex/values";
import { internalAction, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { ActionCtx } from "./_generated/server";
import { streamMessageRows } from "./lib/conversationRead";
import { callModelMetered, estimatedUsage, type SurfaceRequest } from "./lib/anthropic";
import { isNonEmptyMessage } from "./lib/conversationBasics";
import { scanCursorValidator, type ScanCursor } from "./lib/conversationRead";
import { CHAPTER_CHARS, MAX_CHAPTERS, RECENT_CHARS, boundRecord, chapterRequest, costOf, costOfLines, cutChapter, lineOf, narrativeRequest, readChapter, readNarrative, type ChapterNote, type NarrativeLine, type NarrativeRecord, type RecordLine } from "./lib/sessionNarrative";
import { toldInFull, UNREACHED } from "./lib/sessionNarrativeTrigger";
import { isProgramLaunched } from "./lib/userSend";
import { clipText } from "./lib/wellFormed";

const MODEL_MS = 240_000;
/** A call dropped this soon is made once more, after a pause; one that ran longer leaves the action no time for a second. */
const DROPPED_MS = 30_000;
const PAUSE_MS = 2_000;
/** Notes are taken this many stretches at a time: all a first read holds, so its reader waits for one round. */
const AT_ONCE = MAX_CHAPTERS;
/** Lines one first read covers; a longer session keeps its opening and its newest lines. */
const FIRST_READ_CHARS = CHAPTER_CHARS * MAX_CHAPTERS + RECENT_CHARS;
/** Rows one scan step reads at most, beside its byte bound: tool-heavy stretches hold thousands of small rows. */
const STEP_ROWS = 1500;

/** A line and the row to resume after it. */
type ScannedLine = RecordLine & { created: number };
type Step = { lines: ScannedLine[]; rows: number; cursor?: ScanCursor; last_at?: number };

/** One step of the session as lines. `n` numbers the rows from the end `order` starts at. */
export const scan = internalQuery({
  args: { conversation_id: v.id("conversations"), after: v.optional(scanCursorValidator), n: v.number(), newest_first: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<Step | null> => {
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return null;
    const launched = isProgramLaunched(conversation);
    const lines: ScannedLine[] = [];
    let rows = 0;
    let lastAt: number | undefined;
    const cursor = await streamMessageRows(ctx, args.conversation_id, args.after, args.newest_first ? "desc" : "asc", (m) => {
      lastAt = m.timestamp;
      if (!isNonEmptyMessage(m)) return;
      const n = args.newest_first ? args.n - rows : args.n + rows + 1;
      rows++;
      const line = lineOf(m as any, n, launched);
      if (line) lines.push({ ...line, created: m._creationTime });
      return rows >= STEP_ROWS;
    });
    return { lines, rows, cursor, last_at: lastAt };
  },
});

const withoutRow = ({ created: _created, ...line }: ScannedLine): RecordLine => line;
const after = (l: ScannedLine): ScanCursor => ({ timestamp: l.at, creation_time: l.created, skip: 1 });

/** Every line after the notes. A first read that runs past its budget keeps the opening and fills up from the newest end; a later one takes what one write may and says there is `more`. */
async function readLines(ctx: ActionCtx, id: Id<"conversations">, from: { after?: ScanCursor; n: number }, count: number): Promise<{ lines: ScannedLine[]; skipped?: { from: number; to: number }; more?: boolean }> {
  const step = (args: { after?: ScanCursor; n: number; newest_first?: boolean }): Promise<Step | null> =>
    ctx.runQuery((internal as any).sessionNarrativeWriter.scan, { conversation_id: id, ...args });
  const lines: ScannedLine[] = [];
  const first = !from.after;
  let cost = 0;
  let n = from.n;
  let cursor = from.after;
  do {
    const s = await step({ after: cursor, n });
    if (!s) return { lines: [] };
    lines.push(...s.lines);
    cost += costOfLines(s.lines);
    n += s.rows;
    cursor = s.cursor;
  } while (cursor && cost < (first ? FIRST_READ_CHARS / 2 : FIRST_READ_CHARS + CHAPTER_CHARS));
  if (!first) return { lines, more: !!cursor };
  if (!cursor && cost <= FIRST_READ_CHARS) return { lines };
  const opening = lines.slice(0, 40);
  const newest: ScannedLine[] = [];
  const reached = opening[opening.length - 1]?.at ?? 0;
  let room = FIRST_READ_CHARS - costOfLines(opening);
  // Numbers only order the lines and tie a sentence to its message, so the newest end counts back from the session's size.
  n = Math.max(count, n) + STEP_ROWS;
  cursor = undefined;
  do {
    const s: Step | null = await step({ after: cursor, n, newest_first: true });
    if (!s) return { lines: [] };
    for (const l of s.lines) {
      room -= costOf(l);
      if (l.at <= reached) return { lines: [...opening, ...newest.reverse()] };
      if (room < 0) return { skipped: { from: reached, to: newest.at(-1)?.at ?? l.at }, lines: [...opening, ...newest.reverse()] };
      newest.push(l);
    }
    n -= s.rows;
    cursor = s.cursor;
  } while (cursor);
  return { lines: [...opening, ...newest.reverse()] };
}

type Start = { owner: Id<"users">; count: number; previous: Doc<"session_narratives">["narrative"] | null; record: Doc<"session_narrative_records"> | null } | null;

/** The overview on the row as the model wrote it, for the next write to keep what still holds. */
const asWritten = (o: NonNullable<Doc<"session_narratives">["narrative"]>) => ({
  about: o.goal,
  steps: o.steps.map((s) => ({ ask: s.ask, story: s.story?.map((l) => l.text), end: s.end })),
  left: o.left?.map((l) => l.text),
  headline: o.headline,
  detail: o.detail,
  needs: o.needs,
});

export const write = internalAction({
  args: { conversation_id: v.id("conversations"), ask: v.number() },
  handler: async (ctx, { conversation_id, ask }): Promise<void> => {
    const settle = (result: object) => ctx.runMutation((internal as any).sessionNarratives.settle, { conversation_id, ask, ...result });
    // Every call is counted on the session's owner, failed ones too, so what overviews cost a person in a day can be read in PostHog.
    const model = async (owner: Id<"users">, kind: "notes" | "overview", request: SurfaceRequest, again = true): Promise<string> => {
      const began = Date.now();
      const answer = await callModelMetered({ ...request, label: "Session overview", timeout_ms: MODEL_MS, gate: { ctx, scope: { conversationId: conversation_id } } });
      // A call that timed out or dropped may have been billed without saying so: its prompt stands in.
      const usage = answer.usage ?? (answer.transient ? estimatedUsage(request.system, request.prompt) : { input_tokens: 0, output_tokens: 0 });
      await ctx.scheduler.runAfter(0, internal.analytics.capture, {
        event: "session_overview_model_call",
        distinctId: owner.toString(),
        properties: { kind, model: request.model, ok: !!answer.reply, estimated: !answer.usage, ...(answer.error ? { error: clipText(answer.error, 120) } : {}), ...usage },
      });
      if (!answer.reply && answer.transient && again && Date.now() - began < DROPPED_MS) {
        await new Promise((r) => setTimeout(r, PAUSE_MS));
        return model(owner, kind, request, false);
      }
      if (!answer.reply) throw new Error(answer.transient ? UNREACHED : "MODEL_FAILED");
      return answer.reply.text;
    };
    try {
      const from: Start = await ctx.runQuery((internal as any).sessionNarratives.start, { conversation_id, ask });
      if (!from) return;
      let { said, notes }: { said: RecordLine[]; notes: ChapterNote[] } = from.record ?? { said: [], notes: [] };
      const read = await readLines(ctx, conversation_id, { after: from.record?.after, n: from.record?.n ?? 0 }, from.count);
      let lines = read.lines;
      const skipped = from.record?.skipped ?? read.skipped;

      const chapters: ScannedLine[][] = [];
      for (let c = cutChapter(lines); c && chapters.length < MAX_CHAPTERS; c = cutChapter(lines)) {
        chapters.push(c as ScannedLine[]);
        lines = lines.slice(c.length);
      }
      for (let i = 0; i < chapters.length; i += AT_ONCE) {
        const asked = chapters.slice(i, i + AT_ONCE);
        const taken: ChapterNote[][] = [];
        let failed: { reason: unknown } | undefined;
        for (const t of await Promise.allSettled(asked.map(async (c) => readChapter(await model(from.owner, "notes", chapterRequest(c)), c)))) {
          if (t.status === "rejected") failed = t;
          else if (!t.value) failed = { reason: new Error("NOTES_UNREADABLE") };
          else { taken.push(t.value); continue; }
          break;
        }
        // The stretches before one that failed are kept, so the next write goes on from there. Not from before the part a long session skips: that write would start to read it.
        const batch = asked.slice(0, taken.length);
        if (failed && (!batch.length || (skipped && batch.at(-1)!.at(-1)!.at <= skipped.from))) throw failed.reason;
        ({ said, notes } = boundRecord([...said, ...batch.flat().filter((l) => l.from === "person" || l.n === 1).map(withoutRow)], [...notes, ...taken.flat()]));
        const last = batch[batch.length - 1].at(-1)!;
        const kept: boolean = await ctx.runMutation((internal as any).sessionNarratives.saveRecord, { conversation_id, ask, after: after(last), n: last.n, said, notes, skipped });
        if (!kept) return;
        if (failed) throw failed.reason;
      }
      // More than one write's share came since: the notes so far are kept, and the next write goes on from them.
      if (read.more || cutChapter(lines)) return void (await settle({ unfinished: true }));

      const record: NarrativeRecord = { said, notes, recent: lines.map(withoutRow) };
      // A line in full wins over the note taken from it.
      const shown = new Map<number, RecordLine | ChapterNote>([...notes, ...said, ...record.recent].map((l) => [l.n, l]));
      if (!shown.size) return void (await settle({ error_code: "EMPTY" }));
      const written = readNarrative(await model(from.owner, "overview", narrativeRequest({ ...record, previous: from.previous && toldInFull(from.previous) ? asWritten(from.previous) : null })), record);
      if (!written) throw new Error("UNREADABLE");
      const ref = (n: number) => ({ message_id: shown.get(n)!.id, at: shown.get(n)!.at });
      const line = (l: NarrativeLine) => ({ text: l.text, ...ref(l.n) });
      await settle({
        narrative: {
          goal: written.about,
          steps: written.steps.map((s) => {
            const asked = shown.get(s.ask_n)!;
            const pictured = s.story.flatMap(({ n }) => { const m = shown.get(n)!; return "image" in m && m.image ? [{ image: m.image, pictured: ref(n) }] : []; }).at(-1);
            return { ask: s.ask, asked: { ...ref(s.ask_n), from: asked.from, ...(asked.by ? { by: asked.by } : {}) }, story: s.story.map(line), outcome: s.story.map((l) => l.text).join(" "), shown: ref(s.story.at(-1)?.n ?? s.ask_n), end: s.end, ...pictured };
          }),
          left: written.left.map(line),
          headline: written.headline,
          detail: written.detail,
          needs: written.needs,
          now: ref(written.now_n),
        },
        written_count: from.count,
        skipped,
        covered_at: Math.max(...[...shown.values()].map((l) => l.at)),
      });
    } catch (error) {
      console.error("Session overview failed:", error);
      await settle({ error_code: error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "FAILED" });
    }
  },
});
