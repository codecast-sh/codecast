// A transcript can hold one message twice: a daemon that resyncs a session
// writes a row again under a new id. Every reader of stored rows drops the
// second copy by this one rule, so the raw view and a clean thread agree.

export type ReplayableRow = {
  message_uuid?: string | null;
  role: string;
  timestamp: number;
  content?: string | null;
  thinking?: string | null;
  tool_calls?: unknown;
  tool_results?: unknown;
  images?: unknown;
  subtype?: string;
  _isOptimistic?: unknown;
  _isQueued?: unknown;
  _isFailed?: unknown;
};

/** What two copies of one message share. Null for a send the server has not stored. */
export function messageReplayKey(message: ReplayableRow): string | null {
  if (message._isOptimistic || message._isQueued || message._isFailed) return null;
  if (message.message_uuid) return `uuid:${message.message_uuid}`;
  return `exact:${JSON.stringify([
    message.role,
    message.timestamp,
    message.content || "",
    message.thinking || "",
    message.tool_calls || null,
    message.tool_results || null,
    message.images || null,
    message.subtype || "",
  ])}`;
}

/** Rows oldest first, each message once: its first copy. */
export function dedupeReplayedMessages<M extends ReplayableRow>(messages: M[]): M[] {
  const out: M[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    const key = messageReplayKey(message);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(message);
  }
  return out;
}
