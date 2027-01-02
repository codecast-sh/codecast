// Saved line numbers along a long conversation.
//
// A line is a count of the non-empty messages before it, so finding line 6,800
// meant reading 6,800 messages, and every `cast read` deep in a long session
// did. A mark keeps the count at one position: a read resumes from the nearest
// mark before the lines it wants.
//
// A mark is true while no message at or before it is added, removed, emptied,
// filled or moved. makeLineMarksDb, which every wrapped mutation's db passes
// through (functions.ts), drops the marks such a write reaches, in the same
// transaction; the next long read lays them again (lineMarks.extend). Marks
// stop MARK_SETTLED_MS short of now, so writes to a session's newest messages,
// nearly all of them, have none to look for.
type MessageLike = {
  content?: string | null;
  tool_calls?: unknown[] | null;
  tool_results?: unknown[] | null;
};

/** Whether a message takes a line: `cast read` numbers the messages that hold words, tool calls or tool results. */
export function isNonEmptyMessage(m: MessageLike): boolean {
  const hasContent = m.content && m.content.trim();
  const hasToolCalls = m.tool_calls && m.tool_calls.length > 0;
  const hasToolResults = m.tool_results && m.tool_results.length > 0;
  return !!(hasContent || hasToolCalls || hasToolResults);
}

export type LineMark = { timestamp: number; creation_time: number; line: number };

/** Messages between two marks, unless a step's byte budget ends sooner. */
export const MARK_EVERY_ROWS = 500;
/** Only messages older than this are marked. */
export const MARK_SETTLED_MS = 10 * 60_000;
/** A read that took this many scan steps lays marks for the next one. */
export const MARK_AFTER_STEPS = 3;

const rowOf = (db: any, conversationId: any): Promise<any> =>
  db.query("line_marks").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conversationId)).first();

export async function lineMarks(ctx: { db: any }, conversationId: any): Promise<LineMark[]> {
  return (await rowOf(ctx.db, conversationId))?.marks ?? [];
}

export async function saveLineMarks(ctx: { db: any }, conversationId: any, marks: LineMark[]): Promise<void> {
  const row = await rowOf(ctx.db, conversationId);
  if (row) await ctx.db.patch(row._id, { marks });
  else await ctx.db.insert("line_marks", { conversation_id: conversationId, marks });
}

/** The newest mark with no more than `line` lines at or before it, and before `timestamp` when one is given. */
export function markBefore(marks: readonly LineMark[], line: number, timestamp = Infinity): LineMark | undefined {
  return marks.filter((m) => m.line <= line && m.timestamp < timestamp).at(-1);
}

/** The resume point just past a mark: every row at its position is behind it. */
export const pastMark = (m: LineMark) => ({ timestamp: m.timestamp, creation_time: m.creation_time, skip: Number.MAX_SAFE_INTEGER });

/** The fields that decide a message's line, its own and every later one's. */
const LINE_FIELDS = ["content", "tool_calls", "tool_results", "timestamp", "conversation_id"];

export function makeLineMarksDb(db: any, rawDb: any): any {
  if (typeof rawDb?.normalizeId !== "function") return db;
  const isMessage = (id: any) => !!rawDb.normalizeId("messages", String(id));

  // Conversations this mutation found without marks: none can appear while it runs.
  const unmarked = new Set<string>();
  /** A line came or went at this message: the marks at or after it no longer count right. */
  const lineMoved = async (m: any) => {
    if (m.timestamp >= Date.now() - MARK_SETTLED_MS || unmarked.has(String(m.conversation_id))) return;
    const row = await rowOf(rawDb, m.conversation_id);
    const kept = row?.marks.filter((mark: LineMark) => mark.timestamp < m.timestamp) ?? [];
    if (kept.length === 0) unmarked.add(String(m.conversation_id));
    if (!row || kept.length === row.marks.length) return;
    if (kept.length) await rawDb.patch(row._id, { marks: kept });
    else await rawDb.delete(row._id);
  };

  const changed = async (before: any, after: any) => {
    const had = !!before && isNonEmptyMessage(before);
    const has = !!after && isNonEmptyMessage(after);
    if (had && has && before.timestamp === after.timestamp && before.conversation_id === after.conversation_id) return;
    if (had) await lineMoved(before);
    if (has) await lineMoved(after);
  };

  return {
    ...db,
    get: (...args: any[]) => db.get(...args),
    query: (...args: any[]) => db.query(...args),
    normalizeId: (...args: any[]) => db.normalizeId(...args),
    system: db.system,
    async insert(table: string, doc: any) {
      const id = await db.insert(table, doc);
      if (table === "messages") await changed(null, doc);
      return id;
    },
    async patch(id: any, fields: any) {
      if (fields && LINE_FIELDS.some((f) => f in fields) && isMessage(id)) {
        const before = await rawDb.get(id);
        if (before) await changed(before, { ...before, ...fields });
      }
      return db.patch(id, fields);
    },
    async replace(id: any, doc: any) {
      if (isMessage(id)) await changed(await rawDb.get(id), doc);
      return db.replace(id, doc);
    },
    async delete(id: any) {
      if (isMessage(id)) await changed(await rawDb.get(id), null);
      return db.delete(id);
    },
  };
}
