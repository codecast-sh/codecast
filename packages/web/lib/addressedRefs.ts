// The objects someone pointed the viewer at: every session, task, plan, doc
// (and any other object) named in a chat line addressed to them or in one of
// their notifications. Those are the references most likely to be clicked
// next, so the warm loop (hooks/inboxWarm) keeps their sessions' transcripts
// in the store and the addressed-objects feeder (hooks/useAddressedPrefetch)
// fetches the other rows the store lacks.
//
// A chat line is addressed to the viewer when it is in a direct message, names
// them (or @here), or replies in a thread they started. Their own lines are
// left out: they already know where those lead.

import type { EntityType } from "@codecast/shared/entities";
import { entityRefsInText, isConvexId } from "@codecast/shared/entities";
import { mentionSessions, mentionsId, type ChatMentionRef } from "@codecast/shared/chat";

export type AddressedRef = { type: EntityType | null; id: string; at: number };

/** How far back an addressed line or a read notification still counts. An
 *  unread notification counts whatever its age. */
export const ADDRESSED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** The most references kept, newest first. */
export const ADDRESSED_MAX = 60;

type ChatLine = {
  _id: string;
  team_id?: string;
  channel_id: string;
  thread_root_id?: string;
  user_id: string;
  content?: string;
  mentions?: ChatMentionRef[];
  mention_scope?: "here";
  origin_session_id?: string;
  created_at: number;
};

type Notification = {
  entity_type?: string;
  entity_id?: string;
  conversation_id?: string;
  chat_message_id?: string;
  message?: string;
  read?: boolean;
  created_at?: number;
};

export type AddressedInputs = {
  viewerId: string | undefined;
  /** The workspace's team: its rooms are the ones scanned for lines. A line
   *  in another team still counts through the notification that names it. */
  teamId: string | undefined;
  notifications: Record<string, Notification> | undefined;
  chatMessages: Record<string, ChatLine> | undefined;
  chatChannels: Record<string, { kind?: string; team_id?: string }> | undefined;
};

const NOTIFICATION_ENTITY: Record<string, EntityType> = {
  conversation: "session",
  task: "task",
  plan: "plan",
  doc: "doc",
  deploy: "deploy",
  change: "change",
  metric_watch: "metric",
};

function isAddressed(line: ChatLine, viewerId: string, inputs: AddressedInputs): boolean {
  if (line.user_id === viewerId) return false;
  if (inputs.chatChannels?.[line.channel_id]?.kind === "dm") return true;
  if (line.mention_scope === "here" || mentionsId(line.mentions, viewerId)) return true;
  const root = line.thread_root_id ? inputs.chatMessages?.[line.thread_root_id] : undefined;
  return root?.user_id === viewerId;
}

function refsOfLine(line: ChatLine, at: number, push: (type: EntityType | null, id: string, at: number) => void) {
  for (const s of mentionSessions(line.mentions)) push("session", s.conversation_id, at);
  if (line.origin_session_id) push("session", line.origin_session_id, at);
  for (const r of entityRefsInText(line.content)) push(r.type, r.id, at);
}

export function addressedRefs(inputs: AddressedInputs, now = Date.now()): AddressedRef[] {
  const viewerId = inputs.viewerId;
  if (!viewerId) return [];
  const since = now - ADDRESSED_WINDOW_MS;
  const best = new Map<string, AddressedRef>();
  const push = (type: EntityType | null, id: string, at: number) => {
    if (!id) return;
    const key = `${type ?? ""}:${id}`;
    const prev = best.get(key);
    if (!prev || prev.at < at) best.set(key, { type, id, at });
  };

  for (const n of Object.values(inputs.notifications ?? {})) {
    const at = n?.created_at ?? 0;
    if (!n || (n.read && at < since)) continue;
    // An unread notification leads whatever its age: it is still waiting.
    const rank = n.read ? at : now + at / 1e6;
    const type = n.entity_type ? NOTIFICATION_ENTITY[n.entity_type] : undefined;
    if (type && n.entity_id) push(type, n.entity_id, rank);
    if (n.conversation_id) push("session", n.conversation_id, rank);
    for (const r of entityRefsInText(n.message)) push(r.type, r.id, rank);
    const line = n.chat_message_id ? inputs.chatMessages?.[n.chat_message_id] : undefined;
    if (line) refsOfLine(line, rank, push);
  }

  const teamOf = (line: ChatLine) => String(line.team_id ?? inputs.chatChannels?.[line.channel_id]?.team_id ?? "");
  const teamId = inputs.teamId;
  for (const line of teamId ? Object.values(inputs.chatMessages ?? {}).filter((l) => l && teamOf(l) === teamId) : []) {
    if (line.created_at < since || !isAddressed(line, viewerId, inputs)) continue;
    refsOfLine(line, line.created_at, push);
  }

  return [...best.values()]
    .filter((r) => r.type !== null || isConvexId(r.id))
    .sort((a, b) => b.at - a.at)
    .slice(0, ADDRESSED_MAX);
}

// One answer per set of inputs: the warm loop asks on every pass, and the
// inputs keep their identity until a notification or a chat line changes. Two
// slots, because a store change compares the new state against the previous.
// Keyed by the inputs' identity, so another window's state misses and rebuilds.
let memo: { deps: unknown[]; refs: AddressedRef[] }[] = [];
export function addressedRefsOf(st: {
  currentUser?: { _id?: string } | null;
  clientState?: { ui?: { active_team_id?: unknown } | null } | null;
  notifications?: unknown;
  chatMessages?: unknown;
  chatChannels?: unknown;
}): AddressedRef[] {
  const teamId = st.clientState?.ui?.active_team_id ? String(st.clientState.ui.active_team_id) : undefined;
  const deps = [st.currentUser?._id, teamId, st.notifications, st.chatMessages, st.chatChannels];
  const hit = memo.find((m) => deps.every((d, i) => d === m.deps[i]));
  if (hit) return hit.refs;
  const refs = addressedRefs({
    viewerId: st.currentUser?._id as string | undefined,
    teamId,
    notifications: st.notifications as AddressedInputs["notifications"],
    chatMessages: st.chatMessages as AddressedInputs["chatMessages"],
    chatChannels: st.chatChannels as AddressedInputs["chatChannels"],
  });
  memo = [{ deps, refs }, ...memo.slice(0, 1)];
  return refs;
}

/** A digest of which objects the references name, for a store subscription
 *  to compare; one per answer, since the memo keeps the array's identity. */
const sigs = new WeakMap<AddressedRef[], string>();
export function addressedRefsSig(refs: AddressedRef[]): string {
  let sig = sigs.get(refs);
  if (sig === undefined) {
    let h = 0x811c9dc5;
    for (const r of refs) {
      const key = `${r.type ?? ""}:${r.id},`;
      for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
    }
    sig = `${refs.length}:${(h >>> 0).toString(36)}`;
    sigs.set(refs, sig);
  }
  return sig;
}
