// The Threads inbox's sync layer: threads.listMine, listMineRows and unreadByWorkspace in,
// store collections out — the same feeder/reader split as useChatSync.
//
// Two feeders of the same rows: useThreadRowsSync (rows only, mounted
// app-wide by the sync host) and useThreadsInboxSync (rows plus what the page
// draws, mounted by the Threads page). Neither is chat-gated: comment and
// task threads exist whether or not a team has chat on, and the personal
// workspace (no active team) has its own threads. One list (useThreadsCards)
// is built from the rows: the page renders it and the sidebar badge counts
// it, so the two never disagree.
//
// Readers subscribe to a wake SIGNATURE of the fields they render, never the
// raw collection ref (store/wakeSig.ts).

import { useCallback, useMemo, useRef, useState } from "react";
import { useConvex } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import {
  useInboxStore,
  useTrackedStore,
  type ChatMessageRow,
  type ChatRailChannel,
  type ThreadInboxRow,
} from "../store/inboxStore";
import { makeCollectionSig } from "../store/wakeSig";
import { useConvexSync } from "./useConvexSync";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useSyncCollection } from "./useSyncCollection";
import { isConvexId } from "../lib/entityLinks";
import { commentsFromReviewOn } from "../lib/commentSource";
import { ingestTaskDetail } from "./useSyncTasks";
import { withPageCommentStubs } from "../store/pageCommentStubs";
import { threadRowInWorkspace } from "../store/threadTypes";
import { channelCards, dmCards, serverCards, unreadByChip, type ThreadCardModel } from "../lib/threadCards";
import { useTeamFeature } from "../lib/teamFeatures";
import { GLOBAL_THREAD_KEY, fileThreadKey, parseCommentThreadRootKey, webThreadKeyFromAnchor, type Comment } from "../lib/commentThread";
import { useChatMembers, useChatRail, useMessageViews } from "./useChatSync";
import { messagesSig, reactionsSig } from "../store/chatWakeSigs";
import type { ChatMessageView } from "../components/chat/chatTypes";

const api = _api as any;

// ── Signatures ──────────────────────────────────────────────────────────────

/** What the Threads page renders from an entry. */
export const threadInboxSig = makeCollectionSig<ThreadInboxRow>(
  (e) =>
    `${e._id}|${e.kind}|${e.root_key}|${e.team_id ?? ""}|${e.channel_id ?? ""}` +
    `|${e.last_activity_at}|${e.last_read_at}|${e.unread}|${e.unread_capped ? 1 : 0}` +
    `|${e.last_reply?._id ?? ""}|${e.last_reply?.preview ?? ""}|${e.page_teams?.join(",") ?? ""}`,
);

/** The active workspace, as the server args want it: an explicit team id, or
 *  nothing at all for the personal workspace. Never a guessed team — the
 *  server must not pick one (personal is a value, not a missing pointer). */
function useThreadScope(): { teamId: string | undefined; args: { team_id?: string; comments_from_review?: true } } {
  const teamId = useInboxStore((s) => s.clientState.ui?.active_team_id) as string | undefined;
  const scoped = !!teamId && isConvexId(teamId);
  // Comment threads read from their review_comments twins when the person
  // turned that on (lib/commentSource); off, the args are what they were.
  const fromReview = useInboxStore(commentsFromReviewOn);
  return useMemo(
    () => ({
      teamId: scoped ? teamId : undefined,
      args: {
        ...(scoped ? { team_id: teamId } : {}),
        ...(fromReview ? { comments_from_review: true as const } : {}),
      },
    }),
    [teamId, scoped, fromReview],
  );
}

// ── The feeders ─────────────────────────────────────────────────────────────

/** How long the page waits on its feed's first answer before showing it
 *  timed out (useQueryNoThrow's breaker). Generous on purpose: a new
 *  subscription waits behind the session's other updates, and on a busy
 *  session a cold load answered 13–16 s in; the breaker is for a feed that
 *  never answers, not a slow one. */
const FEED_ANSWER_MS = 60_000;

/** A page of thread rows into threadInbox. The first page also names every
 *  unread row below it (older_unread), and is authoritative: a held row
 *  inside its window the server no longer returns was revoked (left room,
 *  lost team) and leaves the client, and a held unread row below it the
 *  server no longer names stops counting (pruneThreadInbox). */
function ingestThreadRows(data: any, teamId: string | undefined, firstPage: boolean): void {
  const st = useInboxStore.getState();
  const olderUnread: any[] = data.older_unread?.entries ?? [];
  st.syncTable("threadInbox", [...(data.entries ?? []), ...olderUnread]);
  if (!firstPage || !Array.isArray(data.entries)) return;
  const floor = data.has_more && data.entries.length > 0 ? data.entries[data.entries.length - 1].last_activity_at : 0;
  st.pruneThreadInbox(
    data.entries.map((e: any) => String(e._id)),
    teamId,
    floor,
    data.older_unread ? { ids: olderUnread.map((e: any) => String(e._id)), floor: data.older_unread.floor } : undefined,
  );
}

/** The rows of the viewer's newest threads, live, without the payload the
 *  page draws (threads.listMineRows). The sync host mounts it app-wide
 *  (DashboardLayout's HostFeeders), so the sidebar badge counts live rows on
 *  every page. */
export function useThreadRowsSync(): void {
  const { teamId } = useThreadScope();
  const { data } = useQueryNoThrow(api.threads.listMineRows, teamId ? { team_id: teamId } : {});
  useConvexSync(data, useCallback((d: any) => { if (d) ingestThreadRows(d, teamId, true); }, [teamId]));
}

/** The newest page of the viewer's threads with what the page draws, live,
 *  plus every unread row in the newest THREAD_BADGE_SCAN (older_unread); below
 *  that scan, "Show older unread" pages the unread rows (listMine
 *  older_than). Mounted by the Threads page.
 *  Entries sync as deltas; the payload fans out to the collections every
 *  other surface already reads — chat roots and rollups, comments, task
 *  detail rows — so the kind renderers paint from the store. */
export function useThreadsInboxSync(): {
  loading: boolean;
  error?: Error;
  /** Re-subscribe after an error (the page's "try again"). */
  retry: () => void;
  hasMore: boolean;
  isLoadingOlder: boolean;
  loadOlder: () => void;
  /** Where the first answer's scan stopped (older_unread.floor; 0 when it
   *  saw every row, undefined before it answers): every older page lies
   *  below it. */
  floor: number | undefined;
} {
  const { teamId, args } = useThreadScope();
  const syncTable = useInboxStore((s) => s.syncTable);
  const convex = useConvex();
  // A slow backend can leave a new subscription unanswered for many seconds;
  // past the deadline the page says so and offers Try again, never a
  // skeleton that waits forever.
  const { data: result, error, retry } = useQueryNoThrow(api.threads.listMine, args, { breakAfterMs: FEED_ANSWER_MS });

  const floor: number | undefined = (result as any)?.older_unread?.floor;
  // The older pages page one query: the boundary is fixed at the first click,
  // so a scan floor that moves with news never changes the cursor's query.
  const [olderThan, setOlderThan] = useState<number | null>(null);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [olderExhausted, setOlderExhausted] = useState(false);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const teamRef = useRef(teamId);
  if (teamRef.current !== teamId) {
    teamRef.current = teamId;
    if (olderThan !== null) setOlderThan(null);
    if (olderCursor !== null) setOlderCursor(null);
    if (olderExhausted) setOlderExhausted(false);
    if (isLoadingOlder) setIsLoadingOlder(false);
  }

  const ingest = useCallback(
    (data: any, opts?: { firstPage?: boolean }) => {
      if (!data) return;
      ingestThreadRows(data, teamRef.current, !!opts?.firstPage);
      const chat = data.payload?.chat;
      if (chat?.roots?.length) syncTable("chatMessages", chat.roots);
      if (chat?.threads?.length) {
        syncTable(
          "chatThreadSummaries",
          chat.threads.map((t: any) => ({ ...t, _id: String(t.root_id) })),
        );
      }
      if (data.payload?.comments?.length) syncTable("comments", data.payload.comments);
      if (data.payload?.codeComments?.length) syncTable("codeComments", data.payload.codeComments);
      for (const task of data.payload?.tasks ?? []) ingestTaskDetail(task, { partialComments: true });
      if (data.payload?.pages?.length) {
        const merged = withPageCommentStubs(data.payload.pages, useInboxStore.getState().pageThreads as Record<string, any>);
        syncTable("pageThreads", merged);
      }
    },
    [syncTable],
  );

  useConvexSync(
    result,
    useCallback(
      (data: any) => ingest(data, { firstPage: true }),
      [ingest],
    ),
  );

  const boundary = olderThan ?? (floor || null);
  const loadOlder = useCallback(() => {
    if (!boundary || isLoadingOlder || olderExhausted) return;
    const forTeam = teamId;
    setIsLoadingOlder(true);
    setOlderThan(boundary);
    void convex
      .query(api.threads.listMine, { ...args, older_than: boundary, ...(olderCursor ? { cursor: olderCursor } : {}) })
      .then((page: any) => {
        if (teamRef.current !== forTeam) return;
        ingest(page);
        setOlderCursor(page?.next_cursor ?? null);
        if (!page?.has_more) setOlderExhausted(true);
      })
      .catch(() => {
        // Leave the cursor: the affordance stays, the next click retries.
      })
      .finally(() => {
        if (teamRef.current === forTeam) setIsLoadingOlder(false);
      });
  }, [convex, teamId, args, boundary, olderCursor, isLoadingOlder, olderExhausted, ingest]);

  return {
    loading: result === undefined && !error,
    error,
    retry,
    // Older unread threads may wait only below a scan that stopped short.
    hasMore: !!boundary && !olderExhausted,
    isLoadingOlder,
    loadOlder,
    floor,
  };
}

// ── The switcher feeder ─────────────────────────────────────────────────────

/** The switcher's cross-workspace badges: unread thread counts for every
 *  workspace except the one on screen. App-wide beside the Threads badge. */
export function useThreadUnreadByWorkspaceSync(): void {
  const activeTeamId = useInboxStore((s) => s.clientState.ui?.active_team_id);
  // A just-created team's stub id is no workspace the server knows yet.
  const args = !activeTeamId ? { active: "personal" } : isConvexId(String(activeTeamId)) ? { active: activeTeamId } : "skip";
  useSyncCollection("threadUnreadByWorkspace", api.threads.unreadByWorkspace, args);
}

// ── Readers ─────────────────────────────────────────────────────────────────

/** The viewer's threads for the active workspace, newest activity first.
 *  Reads the STORE (the feeder only fills it), so a revisit paints from cache. */
export function useThreadInbox(): ThreadInboxRow[] {
  const s = useTrackedStore([
    (s: any) => threadInboxSig(s.threadInbox),
    (s: any) => s.clientState?.ui?.active_team_id,
  ]);
  const teamId = s.clientState?.ui?.active_team_id;
  const sig = threadInboxSig(s.threadInbox);
  return useMemo(() => {
    const out: ThreadInboxRow[] = [];
    for (const id in s.threadInbox) {
      const row = s.threadInbox[id] as ThreadInboxRow;
      if (!threadRowInWorkspace(row, teamId)) continue;
      out.push(row);
    }
    return out.sort((a, b) => b.last_activity_at - a.last_activity_at);
    // The signature is the real dep: the raw map ref flips on every push.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, teamId]);
}

/** The list the Threads page renders, before its chip, its visit and the
 *  opt-in session cards: the viewer's thread rows for the workspace on screen
 *  and, with chat on, their DMs and unmuted channels. The page renders it and the sidebar badge
 *  counts it, so the badge, the page head and the new section cannot
 *  disagree. Woken by signatures, never the raw collections. */
export function useThreadsCards(): ThreadCardModel[] {
  const rows = useThreadInbox();
  const rail = useChatRail();
  const chatOn = useTeamFeature("chat");
  const viewerId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : undefined));
  // Task short ids give the canonical /tasks/<short_id> link. One string
  // signature over just the task rows on the list, not the tasks collection.
  const taskShortSig = useInboxStore((s) => {
    let sig = "";
    for (const r of rows) if (r.kind === "task") sig += `${(s.tasks[String(r.task_id ?? r.root_key)] as any)?.short_id ?? ""}|`;
    return sig;
  });
  // Page slugs give the published page link; one string over just the page rows.
  const pageSlugSig = useInboxStore((s) => {
    let sig = "";
    for (const r of rows) if (r.kind === "page") sig += `${(s.pageThreads[r.root_key] as any)?.slug ?? ""}|`;
    return sig;
  });
  return useMemo(() => {
    const railById = new Map(rail.map((c) => [c.id, c]));
    const st = useInboxStore.getState();
    const tasks = st.tasks as Record<string, { short_id?: string }>;
    const pages = st.pageThreads as Record<string, { slug?: string }>;
    const server = serverCards(rows, (id) => railById.get(id)?.kind, (id) => tasks[id]?.short_id, (id) => pages[id]?.slug, viewerId);
    const rooms = chatOn ? rail : [];
    return [...server, ...dmCards(rooms), ...channelCards(rooms)];
    // taskShortSig / pageSlugSig are the wakes for the id lookups.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, rail, chatOn, taskShortSig, pageSlugSig, viewerId]);
}

/** The sidebar badge: how many threads on the Threads list have something
 *  unread. Counted off the page's own list, by the page's own rule. */
export function useThreadUnread(): number {
  const cards = useThreadsCards();
  return useMemo(() => unreadByChip(cards).all, [cards]);
}

/** The web thread key of one comment row (which anchor it hangs on). */
function commentWebKey(c: Comment): string {
  return c.message_id ? String(c.message_id) : c.file_path ? fileThreadKey(c.file_path, c.line_number) : GLOBAL_THREAD_KEY;
}

/** Every comment thread the page's rows point at, assembled ONCE: a map of
 *  `${conversationId}:${webKey}` → comments oldest first. A per-card reader
 *  would rescan the whole comments map per card per push (the exact cost the
 *  chat cards avoid via useThreadInboxCards). */
export function useCommentThreadMap(rows: ThreadInboxRow[]): Map<string, Comment[]> {
  const anchors = useMemo(() => {
    const out = new Map<string, { conversationId: string; webKey: string }>();
    for (const r of rows) {
      if (r.kind !== "comment") continue;
      const parsed = parseCommentThreadRootKey(r.root_key);
      const conversationId = String(r.conversation_id ?? parsed.conversationId);
      out.set(r.root_key, { conversationId, webKey: webThreadKeyFromAnchor(parsed.anchorKey) });
    }
    return out;
  }, [rows]);
  const conversations = useMemo(() => new Set([...anchors.values()].map((a) => a.conversationId)), [anchors]);
  const s = useTrackedStore([
    (s: any) => {
      let sig = "";
      for (const id in s.comments) {
        const c = s.comments[id] as Comment;
        if (!conversations.has(String(c.conversation_id))) continue;
        sig += `${c._id}|${c.created_at}|${c.content.length}|${c.resolved_at ?? ""}|${c.agent_status ?? ""};`;
      }
      return sig;
    },
  ]);
  const all = (s as any).comments as Record<string, Comment>;
  const sig = (() => {
    let out = "";
    for (const id in all) {
      const c = all[id];
      if (!conversations.has(String(c.conversation_id))) continue;
      out += `${c._id}|${c.created_at}|${c.content.length}|${c.resolved_at ?? ""}|${c.agent_status ?? ""};`;
    }
    return out;
  })();
  return useMemo(() => {
    const map = new Map<string, Comment[]>();
    for (const [rootKey, a] of anchors) map.set(rootKey, []);
    const byConvKey = new Map<string, string>();
    for (const [rootKey, a] of anchors) byConvKey.set(`${a.conversationId}:${a.webKey}`, rootKey);
    for (const id in all) {
      const c = all[id];
      const rootKey = byConvKey.get(`${String(c.conversation_id)}:${commentWebKey(c)}`);
      if (rootKey) map.get(rootKey)!.push(c);
    }
    for (const list of map.values()) list.sort((a, b) => a.created_at - b.created_at);
    return map;
    // The signature is the real dep: the raw map ref flips on every push.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchors, sig]);
}

export type ThreadInboxCard = {
  entry: ThreadInboxRow;
  /** The root, ready to render — null while the cache is genuinely cold. */
  root: ChatMessageView | null;
  /** The rail's view of the thread's room: display name, DM roster, team. */
  channel: ChatRailChannel | undefined;
};

/** The chat thread cards: entry + rendered root + room, assembled here so the
 *  view stays presentational. One store subscription for every card — a
 *  per-card reader would recompute a full-collection signature per push per
 *  card. Chat kind only; the other kinds have their own renderers. */
export function useThreadInboxCards(): ThreadInboxCard[] {
  const entries = useThreadInbox();
  const rail = useChatRail();
  const { byId, viewerId } = useChatMembers();
  const s = useTrackedStore([
    (s: any) => messagesSig(s.chatMessages),
    (s: any) => reactionsSig(s.chatReactions),
    (s: any) => s.chatThreadSummaries,
  ]);
  const chatEntries = useMemo(() => entries.filter((e) => e.kind === "chat"), [entries]);
  const rootRows = useMemo(
    () =>
      chatEntries
        .map((e) => (s.chatMessages as Record<string, ChatMessageRow>)[e.root_key])
        .filter(Boolean) as ChatMessageRow[],
    // The signature is the real dep: the raw map ref flips on every push.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [chatEntries, messagesSig(s.chatMessages)],
  );
  const views = useMessageViews(rootRows, s.chatReactions, byId, viewerId, s.chatMessages, s.chatThreadSummaries);
  return useMemo(() => {
    const viewById = new Map(views.map((v) => [v.id, v]));
    const railById = new Map(rail.map((c) => [c.id, c]));
    return chatEntries.map((entry) => ({
      entry,
      root: viewById.get(entry.root_key) ?? null,
      channel: railById.get(String(entry.channel_id ?? "")),
    }));
  }, [chatEntries, views, rail]);
}
