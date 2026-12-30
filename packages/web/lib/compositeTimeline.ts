import { isMachineDeliveredMessage } from '@codecast/shared/contracts';
import type { ExternalEventRecord } from './externalEvents';

type Message = {
  _id: string;
  message_uuid?: string;
  role: string;
  content?: string;
  timestamp: number;
  thinking?: string;
  tool_calls?: Array<{ id: string; name: string; input: string }>;
  tool_results?: Array<{ tool_use_id: string; content: string; is_error?: boolean }>;
  images?: Array<{ media_type: string; data?: string; storage_id?: string }>;
  subtype?: string;
};

type Commit = {
  _id: string;
  sha: string;
  message: string;
  timestamp: number;
  files_changed?: number;
  insertions?: number;
  deletions?: number;
  author_name?: string;
  author_email?: string;
  repository?: string;
  files?: Array<{ filename: string; status: string; additions: number; deletions: number; patch?: string }>;
};

type PullRequest = {
  _id: string;
  number: number;
  title: string;
  body?: string;
  state: string;
  repository?: string;
  author_github_username?: string;
  head_ref?: string;
  base_ref?: string;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  commits_count?: number;
  files?: any[];
  created_at: number;
  updated_at?: number;
  merged_at?: number;
};

export type TimelineItem =
  | { type: 'message'; data: Message; timestamp: number }
  | { type: 'commit'; data: Commit; timestamp: number }
  | { type: 'pull_request'; data: PullRequest; timestamp: number }
  | { type: 'external_event'; data: ExternalEventRecord; timestamp: number };

export function mergeTimelineMessages(base: TimelineItem[], messages: Message[]): TimelineItem[] {
  if (messages.length === 0) return base;
  const pending = messages.map((data) => ({ type: 'message' as const, data, timestamp: data.timestamp }))
    .sort((a, b) => a.timestamp - b.timestamp);
  // The persisted timeline is already ordered. Ordinary sends follow its
  // tail, so only the small pending batch needs sorting. Older interruptions
  // still take the general merge path, preserving arrival order on ties.
  if (base.length === 0 || pending[0].timestamp >= base[base.length - 1].timestamp) return [...base, ...pending];
  return [...base, ...pending].sort((a, b) => a.timestamp - b.timestamp);
}

// Cache keyed by the messages array reference. Lets re-visits to a previously-built
// timeline (e.g. switching back to a conversation whose messages haven't mutated)
// skip the O(n log n) sort + O(n) dedupe entirely.
const timelineCache = new WeakMap<object, {
  commits: Commit[];
  pullRequests: PullRequest[];
  gitEvents: ExternalEventRecord[];
  windowKey: string;
  result: TimelineItem[];
}>();

// Which edges of the loaded message window have more pages beyond them.
export type TimelineWindow = { hasMoreAbove?: boolean; hasMoreBelow?: boolean };

const NO_EXTERNAL_EVENTS: ExternalEventRecord[] = [];

export function buildCompositeTimeline(
  messages: Message[],
  commits: Commit[],
  pullRequests: PullRequest[],
  gitEvents: ExternalEventRecord[] = NO_EXTERNAL_EVENTS,
  window: TimelineWindow = {},
): TimelineItem[] {
  const windowKey = `${!!window.hasMoreAbove}${!!window.hasMoreBelow}`;
  const cached = timelineCache.get(messages);
  if (
    cached &&
    cached.windowKey === windowKey &&
    cached.commits === commits &&
    cached.pullRequests === pullRequests &&
    cached.gitEvents === gitEvents
  ) {
    return cached.result;
  }
  // A commit that arrives as a git event is the same commit the commits lane
  // holds. Show one of them, and prefer the event: it carries the actor, the
  // links to the task and the PR, and the same row style as everything else
  // git puts in the transcript.
  const gitEventShas = new Set<string>();
  for (const e of gitEvents) if (e.sha) gitEventShas.add(e.sha);
  // The git lanes cover the whole conversation, the messages only the loaded
  // window. Past an edge with unloaded pages beyond it, a git item belongs
  // among messages that are not here yet: it waits for that page instead of
  // piling up against the edge.
  const clipWindow = !!(window.hasMoreAbove || window.hasMoreBelow) && (commits.length + pullRequests.length + gitEvents.length > 0);
  let minTs = Infinity;
  let maxTs = -Infinity;
  if (clipWindow) for (const m of messages) {
    const timestamp = m.timestamp;
    if (timestamp < minTs) minTs = timestamp;
    if (timestamp > maxTs) maxTs = timestamp;
  }
  const inWindow = (item: TimelineItem) =>
    item.type === 'message' ||
    ((!window.hasMoreAbove || item.timestamp >= minTs) && (!window.hasMoreBelow || item.timestamp <= maxTs));
  let items: TimelineItem[] = [
    ...messages.map((msg) => ({
      type: 'message' as const,
      data: msg,
      timestamp: msg.timestamp,
    })),
    ...commits
      .filter((commit) => !commit.sha || !gitEventShas.has(commit.sha))
      .map((commit) => ({
        type: 'commit' as const,
        data: commit,
        timestamp: commit.timestamp,
      })),
    ...pullRequests.map((pr) => ({
      type: 'pull_request' as const,
      data: pr,
      timestamp: pr.created_at,
    })),
    ...gitEvents.map((event) => ({
      type: 'external_event' as const,
      data: event,
      timestamp: event.created_at ?? 0,
    })),
  ];
  if (clipWindow) items = items.filter(inWindow);

  items.sort((a, b) => a.timestamp - b.timestamp);

  const seenUuids = new Set<string>();
  const seenIds = new Set<string>();
  // The same words twice within a minute are one message delivered twice. A
  // machine does send the same words again, and then the agent has answered in
  // between: its last row before them ended a turn.
  const seenUserContent = new Map<string, { at: number; turn: number }>();
  let turn = 0;
  let answered = false;
  const result = items.filter((item) => {
    if (item.type !== 'message') return true;
    const msg = item.data as Message;
    if (msg._id) {
      if (seenIds.has(msg._id)) return false;
      seenIds.add(msg._id);
    }
    if (msg.message_uuid) {
      if (seenUuids.has(msg.message_uuid)) return false;
      seenUuids.add(msg.message_uuid);
    }
    const userText = msg.role === 'user' ? (msg.content ?? '').trim() : undefined;
    if (userText) {
      if (answered) turn++;
      answered = false;
      const last = seenUserContent.get(userText);
      if (last && Math.abs(msg.timestamp - last.at) < 60_000 && !(turn > last.turn && isMachineDeliveredMessage(msg.content))) return false;
      seenUserContent.set(userText, { at: msg.timestamp, turn });
    }
    if (msg.role === 'assistant') answered = !!msg.content?.trim() && !msg.tool_calls?.length;
    if (
      msg.tool_results &&
      msg.tool_results.length > 0 &&
      !(userText ?? (msg.content ?? '').trim()) &&
      !msg.thinking &&
      !(msg.tool_calls && msg.tool_calls.length > 0) &&
      !(msg.images && msg.images.length > 0)
    ) {
      return false;
    }
    if (msg.role === 'user' && !userText && !(msg.images && msg.images.length > 0)) return false;
    return true;
  });
  timelineCache.set(messages, { commits, pullRequests, gitEvents, windowKey, result });
  return result;
}
