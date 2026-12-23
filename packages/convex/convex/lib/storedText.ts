// Which stored text of a session `vault scrub` may read and mark
// (storedRedaction.ts): its messages, and the rows that copy their text. Ids,
// names of tools and other structure are never offered, so a mark cannot
// change what a row is, only what it says.

export type TextPath = (string | number)[];
type Spec = { index: string; field?: string; report?: true; fields: Record<string, readonly string[] | true> | true };

/**
 * Each table's text fields: `true` for every string inside, or the only keys
 * whose strings count. Rows are found by conversation_id unless `field` names
 * another. `report`: the row is somebody's own object (a decision card, a
 * comment, a commit), so a value in it is reported and left for its owner.
 */
export const STORED_TEXT = {
  messages: { index: "by_conversation_timestamp", fields: { content: true, thinking: true, tool_calls: ["input"], tool_results: ["content"] } },
  user_sends: { index: "by_conversation_timestamp", fields: { text: true, decision: ["question"] } },
  file_changes: { index: "by_conversation_id", fields: { old_content: true, new_content: true, commit_message: true } },
  file_change_bodies: { index: "by_conversation_change_key", fields: { old_content: true, new_content: true } },
  conversation_git_diffs: { index: "by_conversation_id", fields: { git_diff: true, git_diff_staged: true, git_status: true } },
  conversation_context: { index: "by_conversation_id", fields: { stable_context: true } },
  pending_messages: { index: "by_conversation_id", fields: { content: true, typed_text: true, delivery_hold_screen: true } },
  pending_permissions: { index: "by_conversation_status", fields: { arguments_preview: true, deny_message: true, intent: true, removals: ["target", "note"] } },
  conversation_summaries: { index: "by_conversation_id", fields: { story: true, summary: true } },
  session_insights: {
    index: "by_conversation_id",
    fields: {
      summary: true, headline: true, key_changes: true, timeline: ["event", "session_title"], turns: true, goal: true, what_changed: true,
      blockers: true, next_action: true, themes: true, corrections: true, decisions: true,
    },
  },
  session_recaps: { index: "by_conversation_user_start", fields: { bullets: ["text"] } },
  session_goals: { index: "by_conversation", fields: { objective: true, reason: true, next_step: true } },
  side_answers: { index: "by_conversation_user", fields: { question: true, answer: true, error_message: true } },
  thread_state_events: { index: "by_conversation_at", fields: { text: true } },
  composer_suggestions: { index: "by_conversation_id", fields: { suggestions: true } },
  suggestion_outcomes: { index: "by_conversation_id", fields: { suggestion: true, shown: true } },
  priority_unfiled: { index: "by_conversation", fields: { title: true, gist: true } },
  priority_notes: { index: "by_source_conversation", field: "source_conversation_id", fields: { text: true, source_line: true } },
  managed_sessions: { index: "by_conversation_id", fields: { open_tasks: ["description", "command"] } },
  conversation_events: { index: "by_conversation_ts", fields: { changes: true, cause: true } },
  reply_streams: { index: "by_conversation", fields: { text: true } },
  conversations: {
    index: "by_id",
    fields: {
      title: true, subtitle: true, short_title: true, first_prompt: true, earlier_titles: true, seat_previous: ["title"], idle_summary: true,
      thread_state: true, thread_state_result: true, last_message_preview: true, activity: ["text"], stable_context: true, git_status: true,
      session_error: true, subagent_description: true,
    },
  },
  session_decisions: { index: "by_conversation_status", report: true, fields: true },
  comments: { index: "by_conversation_id", report: true, fields: true },
  public_comments: { index: "by_conversation_id", report: true, fields: true },
  review_comments: { index: "by_conversation", report: true, fields: true },
  guest_suggestions: { index: "by_conversation_status", report: true, fields: true },
  commits: { index: "by_conversation_id", report: true, fields: true },
  external_events: { index: "by_conversation_created", report: true, fields: true },
  session_browser_tabs: { index: "by_conversation", report: true, fields: true },
  authority_events: { index: "by_conversation_created", report: true, fields: true },
  ship_runs: { index: "by_conversation", report: true, fields: true },
  assistant_turns: { index: "by_conversation_status", report: true, fields: true },
  // A hosted turn replays its calls with these exact arguments; no client reads them.
  message_tool_inputs: { index: "by_conversation_message", report: true, fields: true },
} as const satisfies Record<string, Spec>;

export type StoredTable = keyof typeof STORED_TEXT;
const specOf = (table: StoredTable): Spec => STORED_TEXT[table];
export const STORED_TABLES = Object.keys(STORED_TEXT) as StoredTable[];
/** The tables read page by page after the messages. */
export const COPY_TABLES = STORED_TABLES.filter((t): t is Exclude<StoredTable, "messages"> => t !== "messages");
/** A table a value is reported in and never marked. */
export const reportOnly = (table: StoredTable) => !!specOf(table).report;
/** The field that names the session on a row of `table`. */
export const sessionField = (table: StoredTable) => (table === "conversations" ? "_id" : (specOf(table).field ?? "conversation_id"));

/** Tables a session owns (lib/deletionPlans conversationRowPlan) that hold none of its text, and why. */
export const NO_STORED_TEXT: Record<string, string> = {
  message_search_recent: "the search copy of a message: written from the message whenever it is marked",
  message_thinking: "an opaque signature over a hosted turn's thinking, no readable text",
  conversation_images: "pictures: ids, sizes and links",
  conversation_pages: "slugs of the pages a session published",
  file_touches: "file paths and line numbers",
  subagent_slots: "ids and a device",
  priority_classifications: "ids, a model and an outcome",
  session_send_daily: "counts",
  session_owners: "people, and the one-line note on a handover they wrote",
  session_team_owners: "teams, and the note on a handover",
  session_viewer_triage: "flags and times",
  session_migrations: "a move between machines: stages, paths and errors",
  collab_grants: "people and what they may do",
  share_redemptions: "people and times",
  conversation_read_grants: "people and times",
  entity_conversations: "ids",
  pull_request_sessions: "ids and states",
  call_agent_feeds: "ids",
  call_session_links: "ids and times",
  delivery_attempts: "ids, states and failure codes",
  execution_bindings: "where a session runs: paths, models and states",
  conversation_execution_heads: "where a session runs next: paths, models and states",
  temporary_sessions: "the state of the session's own expiry",
  tree_snapshots: "commit ids and file paths",
  session_starts: "how a session was started: its folder and its drawn character",
  session_outside_input: "ids and times",
  plan_log_reads: "ids and times",
  session_guests: "guests' names",
  usage_pending: "token counts",
  assistant_history: "the state of an outside-input check: ids and times",
  org_role_tokens: "counts",
  org_role_hands: "counts",
  change_story_inputs: "ids",
  chat_channel_agents: "ids",
  chat_session_rooms: "ids",
  change_approvals: "a repository, commit ids and file paths",
  artifacts: "a published page is its owner's own object, replaced by publishing it again",
};

/** A row that still has work to do with its text as written: a message on its way to an agent, a permission question the daemon matches by its arguments. */
export const inUse = (table: StoredTable, row: any): boolean =>
  (table === "pending_messages" && ["pending", "held", "injected"].includes(row.status)) || (table === "pending_permissions" && row.status === "pending");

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
  const { fields } = specOf(table);
  for (const [field, keys] of Object.entries(fields === true ? Object.fromEntries(Object.keys(row).map((f) => [f, true as const])) : fields)) walk(row[field], keys, [field], out);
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
