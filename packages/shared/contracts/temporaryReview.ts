// What Delete now looks at before it asks (store/temporaryReview): the newest page of the session as the server holds it, against the
// window the person is looking at. Both the window's rows and the server's are compared here by what they say, never by lengths or
// counts, and the server signs the same content (convex lib/temporaryTail) with the same function, so what "the same row" means is
// written once.

/** The fields of a message a person reads. A row differs when any of them does. */
const FIELDS = ["role", "content", "thinking", "tool_calls", "tool_results", "images", "files", "subtype"] as const;

type Row = {
  _id?: unknown; timestamp: number; message_uuid?: string | null;
  role?: string; content?: string | null; thinking?: string | null; tool_calls?: unknown; tool_results?: unknown; images?: unknown; files?: unknown; subtype?: string | null;
  _isOptimistic?: boolean; _isQueued?: boolean; _isLocalQueue?: boolean; _isFailed?: boolean; _isSettled?: boolean;
};

/** JSON with object keys in order and no null or undefined members, so two copies of one row read as one whichever way they were built. */
export function stableJson(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== null && o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** What a row says: its text, thinking, tool calls and results, images, files and subtype. */
export function contentOf(m: Pick<Row, (typeof FIELDS)[number]>): string {
  return stableJson(FIELDS.map((f) => nothingToRead(m[f]) ? null : m[f]));
}

/** A field with nothing in it reads the same as one that is absent (a row cached before the field was kept has `images: []` or none). */
const nothingToRead = (v: unknown): boolean => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);

/** The key a window drops a row sent twice by (the store's messageReplayKey): the message uuid, or else every field of the row. */
export function replayKeyOf(m: Row): string {
  return m.message_uuid ? `uuid:${m.message_uuid}` : `exact:${stableJson([m.timestamp, contentOf(m)])}`;
}

/** A row the window wrote itself and the server has not echoed (or has failed): not the server's. */
export const written = (m: Row) => m._isOptimistic || m._isQueued || m._isLocalQueue || m._isFailed || m._isSettled;

/** The rows of the server's newest page that the window does not show with the same content. A row the window dropped as sent twice
 *  (the same uuid, or the same fields) counts as held. A row only the window has (the server no longer holds it, or the window wrote it
 *  and the server has not echoed it) is no reason to refuse and is not looked at. */
export function unseenRows<T extends Row>(window: readonly Row[], server: readonly T[]): T[] {
  const byId = new Map<string, string>();
  const byKey = new Map<string, string>();
  for (const m of window) {
    if (written(m)) continue;
    const c = contentOf(m);
    byId.set(String(m._id), c);
    byKey.set(replayKeyOf(m), c);
  }
  return server.filter((m) => (byId.get(String(m._id)) ?? byKey.get(replayKeyOf(m))) !== contentOf(m));
}
