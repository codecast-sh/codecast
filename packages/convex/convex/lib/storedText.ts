// Which stored text of a session `vault scrub` may read and mark
// (storedRedaction.ts): its messages, and the rows that copy their text. Ids,
// names of tools and other structure are never offered, so a mark cannot
// change what a row is, only what it says.

export type TextPath = (string | number)[];
type Spec = { index: string; fields: Record<string, readonly string[] | true> };

/** Each table's text fields: `true` for every string inside, or the only keys whose strings count. */
export const STORED_TEXT = {
  messages: { index: "by_conversation_timestamp", fields: { content: true, thinking: true, tool_calls: ["input"], tool_results: ["content"] } },
  file_changes: { index: "by_conversation_id", fields: { old_content: true, new_content: true, commit_message: true } },
  file_change_bodies: { index: "by_conversation_change_key", fields: { old_content: true, new_content: true } },
  pending_messages: { index: "by_conversation_id", fields: { content: true, typed_text: true } },
  conversation_summaries: { index: "by_conversation_id", fields: { story: true, summary: true } },
  session_insights: {
    index: "by_conversation_id",
    fields: {
      summary: true, headline: true, key_changes: true, timeline: ["event", "session_title"], turns: true, goal: true, what_changed: true,
      blockers: true, next_action: true, themes: true, corrections: true, decisions: true,
    },
  },
  conversations: {
    index: "by_id",
    fields: { title: true, subtitle: true, short_title: true, first_prompt: true, earlier_titles: true, idle_summary: true, thread_state: true, thread_state_result: true, last_message_preview: true },
  },
} as const satisfies Record<string, Spec>;

export type StoredTable = keyof typeof STORED_TEXT;
export const STORED_TABLES = Object.keys(STORED_TEXT) as StoredTable[];
/** The tables read page by page after the messages. */
export const COPY_TABLES = STORED_TABLES.filter((t): t is Exclude<StoredTable, "messages"> => t !== "messages");

/** A row whose text still has to reach an agent: marking it would change the message sent. */
export const stillToSend = (table: StoredTable, row: any): boolean => table === "pending_messages" && ["pending", "held", "injected"].includes(row.status);

function walk(node: unknown, keys: readonly string[] | true, path: TextPath, out: { path: TextPath; text: string }[]): void {
  if (typeof node === "string") {
    const key = [...path].reverse().find((p) => typeof p === "string") as string;
    if (node && (keys === true || keys.includes(key))) out.push({ path, text: node });
  } else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) walk(v, keys, [...path, Array.isArray(node) ? Number(k) : k], out);
  }
}

/** Every text of a row that may be marked, with where it sits. */
export function textsOf(table: StoredTable, row: any): { path: TextPath; text: string }[] {
  const out: { path: TextPath; text: string }[] = [];
  for (const [field, keys] of Object.entries(STORED_TEXT[table].fields)) walk(row[field], keys, [field], out);
  return out;
}

/** The row's changed top-level fields with each text at `path` replaced. */
export function withTexts(row: any, changes: { path: TextPath; text: string }[]): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const { path, text } of changes) {
    const [field, ...rest] = path as [string, ...TextPath];
    if (!rest.length) {
      patch[field] = text;
      continue;
    }
    patch[field] ??= structuredClone(row[field]);
    let at: any = patch[field];
    for (const key of rest.slice(0, -1)) at = at[key];
    at[rest[rest.length - 1]] = text;
  }
  return patch;
}

/** The marker the daemon's redaction writes (packages/cli/src/knownValueRedaction.ts markerFor). */
export const knownMarker = (name: string) => `[redacted:known:${name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64)}]`;

export type Span = { start: number; end: number; name: string };

/** `text` with each span replaced by its item's marker, or null when the spans are not in order inside it. */
export function markSpans(text: string, spans: Span[]): string | null {
  let out = "";
  let last = 0;
  for (const s of spans) {
    if (!Number.isInteger(s.start) || !Number.isInteger(s.end) || s.start < last || s.end <= s.start || s.end > text.length || !s.name) return null;
    out += text.slice(last, s.start) + knownMarker(s.name);
    last = s.end;
  }
  return out + text.slice(last);
}

export async function textHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
