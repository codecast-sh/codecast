// The Threads page's card models and the rules that do not need React: which
// chip a card belongs to, how each source becomes a card, how a chip filters
// and counts, and how the ?type= param resolves. lib/threadKinds.tsx attaches
// the renderers to these kinds; this half stays free of components so the
// rules are testable without the React tree behind them.

import type { LucideIcon } from "lucide-react";
import { CircleHelp, GitCommitHorizontal, Globe, Hash, ListChecks, MessageSquare, Terminal, Users } from "lucide-react";
import { parseCodeThreadRootKey } from "@codecast/shared/comments";
import type { ThreadInboxRow, ThreadKind, ThreadLastReply } from "../store/threadTypes";
import type { ChatRailChannel } from "../store/chatSlice";
import type { InboxSession } from "../store/inboxStore";

export type ThreadCardKind = ThreadKind | "dm" | "channel" | "session";

/** The single-select chips. `all` is the default view and carries no ?type=. */
export type ChipKey = "all" | "chat" | "dm" | "comment" | "code" | "task" | "page";

export const CHIPS: Array<{ key: ChipKey; label: string }> = [
  { key: "all", label: "All" },
  { key: "chat", label: "Chat" },
  { key: "dm", label: "DMs" },
  { key: "comment", label: "Comments" },
  { key: "code", label: "Code" },
  { key: "task", label: "Tasks" },
  { key: "page", label: "Pages" },
];

/** Chips that exist only when the team has chat on. */
const CHAT_CHIPS: ReadonlySet<ChipKey> = new Set(["chat", "dm"]);

/** Chips whose cards the server mark-all-read sweep may clear. Chat is NOT
 *  here: a chat thread can live in a DM room and file under the DMs chip, so
 *  a kind-scoped server sweep would erase threads the reader never saw —
 *  those chips mark their visible cards one by one instead. */
export const SWEEPABLE_CHIPS: ReadonlySet<ChipKey> = new Set(["comment", "code", "task", "page"]);

/** ?type= → chip. Unknown values, and chat chips on a team with chat off,
 *  fall back to the default view. */
export function chipFromSearch(type: string | null | undefined, chatOn: boolean): ChipKey {
  if (!type) return "all";
  const hit = CHIPS.find((c) => c.key === type);
  if (!hit || hit.key === "all") return "all";
  if (!chatOn && CHAT_CHIPS.has(hit.key)) return "all";
  return hit.key;
}

/** The chips to show: every chip, minus the chat ones when chat is off. */
export function visibleChips(chatOn: boolean): Array<{ key: ChipKey; label: string }> {
  return chatOn ? CHIPS : CHIPS.filter((c) => !CHAT_CHIPS.has(c.key));
}

/** One card model, whatever the source. */
export type ThreadCardModel = {
  /** Server kinds: row._id. dm: `dm:${channelId}`. channel: `channel:${channelId}`.
   *  session: `session:${sessionId}`. */
  id: string;
  kind: ThreadCardKind;
  /** Which chip lists the card. A chat thread in a DM room files under DMs so
   *  one conversation never splits across chips; the card keeps its chat kind. */
  chip: Exclude<ChipKey, "all"> | "session";
  /** Server: last_activity_at. dm: the counterpart's last message — the
   *  viewer's own sends never move it. session: updated_at. Drives the All
   *  view's rank, the shown age, and the open map's expiry. */
  activityAt: number;
  /** Server: row.unread. dm: the rail count (0 when muted). session: 1. */
  unread: number;
  unreadCapped?: boolean;
  /** The unread part waits on the viewer (row.for_you; a DM always does):
   *  the counted kind. Other unread cards are activity. */
  forYou?: boolean;
  /** Open-in-place link. */
  href: string;
  /** Kind-specific source: row | rail channel | session row.
   *  Renderers narrow on kind. */
  source: ThreadInboxRow | ChatRailChannel | InboxSession;
  teamId?: string;
};

/* One tone per kind, and no tone is cyan: cyan is the page's unread accent
 * (border, badge, chip count, sidebar pill), so a kind tile in cyan would say
 * "new" on a thread that has nothing new. */
export type ThreadKindTone = "blue" | "violet" | "magenta" | "orange" | "green" | "yellow" | "red";

/** The React-free half of a kind's spec. */
export type ThreadKindMeta = {
  key: ThreadCardKind;
  /** Chip label: "Chat" | "DMs" | "Comments" | "Tasks" | "Sessions". */
  label: string;
  icon: LucideIcon;
  tone: ThreadKindTone;
  /** Which chip a card of this kind belongs to by default. */
  chip: Exclude<ChipKey, "all"> | "session";
  /** chat, dm, comment, task: true. session: false — its number is the Inbox's. */
  countsTowardBadge: boolean;
  emptyCopy: string;
};

export const THREAD_KIND_META: Record<ThreadCardKind, ThreadKindMeta> = {
  chat: {
    key: "chat",
    label: "Chat",
    icon: Hash,
    tone: "blue",
    chip: "chat",
    countsTowardBadge: true,
    emptyCopy: "Reply to a message, or get a reply on yours, and the thread lands here.",
  },
  // A room's own new lines (not its threads, which are chat cards): one
  // group per unmuted channel with something unread, filed under Chat.
  channel: {
    key: "channel",
    label: "Channel",
    icon: Hash,
    tone: "blue",
    chip: "chat",
    countsTowardBadge: true,
    emptyCopy: "New lines in channels you have not muted land here.",
  },
  dm: {
    key: "dm",
    label: "DMs",
    icon: Users,
    tone: "violet",
    chip: "dm",
    countsTowardBadge: true,
    emptyCopy: "Start one with New message.",
  },
  comment: {
    key: "comment",
    label: "Comments",
    icon: MessageSquare,
    tone: "magenta",
    chip: "comment",
    countsTowardBadge: true,
    emptyCopy: "Comments on sessions you own or have replied in land here.",
  },
  code: {
    key: "code",
    label: "Code",
    icon: GitCommitHorizontal,
    tone: "green",
    chip: "code",
    countsTowardBadge: true,
    emptyCopy: "Comments on commits and pull requests you wrote, replied in or were named in land here.",
  },
  task: {
    key: "task",
    label: "Tasks",
    icon: ListChecks,
    tone: "orange",
    chip: "task",
    countsTowardBadge: true,
    emptyCopy: "Comments on tasks you created or are assigned land here.",
  },
  session: {
    key: "session",
    label: "Sessions",
    icon: Terminal,
    tone: "green",
    chip: "session",
    countsTowardBadge: false,
    emptyCopy: "Start one from the CLI or the composer and it shows here.",
  },
  page: {
    key: "page",
    label: "Pages",
    icon: Globe,
    tone: "yellow",
    chip: "page",
    countsTowardBadge: true,
    emptyCopy: "Comments on pages you published land here.",
  },
  // A settled decision's team thread (convex decisionThread.ts) that holds
  // people's words; it files under Comments. Open decisions are the Decisions
  // sidebar's, never a card here (decisionThreadOnThreads).
  decision: {
    key: "decision",
    label: "Comments",
    icon: CircleHelp,
    tone: "red",
    chip: "comment",
    countsTowardBadge: true,
    emptyCopy: "Comments on sessions you own or have replied in land here.",
  },
};

/** A decision's thread is a Threads card only once the decision is settled
 *  and someone wrote in it. A row without the facts (a cache from before the
 *  server sent them) stays off. */
export function decisionThreadOnThreads(row: ThreadInboxRow): boolean {
  return row.decision_open === false && row.has_talk === true;
}

/** The default view's empty copy: the ways a thread reaches this page. */
export const ALL_EMPTY_COPY = "Chat replies, session comments, code comments, task comments and page comments land here when they have something new for you.";

/** The collapsed card's count line, one shape for every kind: "3 replies",
 *  "1 comment", or "No messages yet" when there are none. */
export function summaryCount(n: number, noun: string, plural = `${noun}s`): string {
  if (n <= 0) return `No ${plural} yet`;
  return `${n} ${n === 1 ? noun : plural}`;
}

// ── Row sources ─────────────────────────────────────────────────────────────

/** The page a code thread is read on: the pull request when the row names
 *  one and the store knows its number, else the commit, with the thread's
 *  file so the page lands on it. */
export function codeThreadHref(row: ThreadInboxRow, prNumber?: number): string {
  const parsed = parseCodeThreadRootKey(row.root_key);
  const repository = row.repository ?? parsed.repository;
  const ref = row.ref ?? parsed.ref;
  const file = row.file_path ?? parsed.filePath;
  const query = file ? `?file=${encodeURIComponent(file)}` : "";
  if (row.pull_request_id && prNumber) return `/pr/${repository}/${prNumber}${query}`;
  return `/commit/${repository}/${ref}${query}`;
}

/** A thread the viewer answered: its newest reply is the viewer's own, typed
 *  by a person (an agent row carries the asker's id on some kinds, and an
 *  agent's answer is still news). Nothing awaits them, so whatever unread
 *  count the row still carries is stale and the card shows none. */
export function answeredByViewer(row: ThreadInboxRow, viewerId: string | undefined): boolean {
  const last = row.last_reply;
  if (!last || !viewerId) return false;
  return last.author_kind !== "agent" && String(last.user_id ?? "") === String(viewerId);
}

/** Server rows (chat, comment, task, page, code) as cards. `channelKindOf`
 *  answers a chat row's room kind so a thread in a DM files under DMs;
 *  `taskShortIdOf` gives the canonical /tasks/<short_id> link when the task
 *  row is cached; `viewerId` zeroes the unread of threads the viewer answered. */
export function serverCards(
  rows: ThreadInboxRow[],
  channelKindOf: (channelId: string) => string | undefined,
  taskShortIdOf: (taskId: string) => string | undefined,
  pageSlugOf: (artifactId: string) => string | undefined = () => undefined,
  viewerId?: string,
): ThreadCardModel[] {
  const out: ThreadCardModel[] = [];
  for (const row of rows) {
    if (row.kind === "decision" && !decisionThreadOnThreads(row)) continue;
    // A kind this bundle does not know (a newer server, or a rollback) is
    // skipped, never a crash: one unknown row must not take down the page.
    const meta = THREAD_KIND_META[row.kind] as ThreadKindMeta | undefined;
    if (!meta) continue;
    let chip: ThreadCardModel["chip"] = meta.chip;
    let href: string;
    if (row.kind === "chat") {
      const channelId = String(row.channel_id ?? "");
      if (channelKindOf(channelId) === "dm") chip = "dm";
      href = `/chat/${channelId}?m=${row.root_key}`;
    } else if (row.kind === "comment") {
      href = `/conversation/${row.conversation_id ?? row.root_key.split(":")[0]}`;
    } else if (row.kind === "page") {
      const slug = pageSlugOf(row.root_key);
      href = slug ? `/a/${slug}` : `/a`;
    } else if (row.kind === "code") {
      href = codeThreadHref(row);
    } else if (row.kind === "decision") {
      href = `/decisions/${row.decision_id ?? row.root_key.replace(/^decision:/, "")}`;
    } else {
      const taskId = String(row.task_id ?? row.root_key);
      href = `/tasks/${taskShortIdOf(taskId) ?? taskId}`;
    }
    out.push({
      id: row._id,
      kind: row.kind,
      chip,
      activityAt: row.last_activity_at,
      unread: answeredByViewer(row, viewerId) ? 0 : row.unread ?? 0,
      unreadCapped: !!row.unread_capped,
      forYou: !!row.for_you,
      href,
      source: row,
      teamId: row.team_id,
    });
  }
  return out;
}

/** DM rooms from the synced rail. Multi-person DMs are `dm` too. A muted room
 *  shows no unread, the same rule the rail applies. Rank keys to the
 *  counterpart's last message, so the viewer's own reply never moves a room.
 *  A room with nothing inbound since the viewer last spoke has nothing
 *  awaiting them: any count it still carries is stale. A room the server
 *  attests has no message to show (never written in, every line deleted) is
 *  no thread at all: it gets no card and counts nothing. */
export function dmCards(rail: ChatRailChannel[]): ThreadCardModel[] {
  const out: ThreadCardModel[] = [];
  for (const c of rail) {
    if (c.kind !== "dm" || c.knownEmpty) continue;
    const awaiting = c.lastInboundAt !== undefined && c.sortAt <= c.lastInboundAt;
    out.push({
      id: `dm:${c.id}`,
      kind: "dm",
      chip: "dm",
      activityAt: c.lastInboundAt ?? c.sortAt,
      unread: c.muted || !awaiting ? 0 : (c.unreadCount ?? 0),
      unreadCapped: !!c.unreadCapped,
      forYou: true,
      href: `/chat/${c.id}`,
      source: c,
      teamId: c.teamId,
    });
  }
  return out;
}

/** The rail's channels (every room but a DM) the viewer is in and has not
 *  muted, as cards. A room's unread is its own lines; replies in its threads
 *  are chat cards. It waits on the viewer only when one of its own lines
 *  names them (a mention in a thread reply waits on the thread's card). */
export function channelCards(rail: ChatRailChannel[]): ThreadCardModel[] {
  const out: ThreadCardModel[] = [];
  for (const c of rail) {
    if (c.kind === "dm" || c.muted || !c.joined) continue;
    out.push({
      id: `channel:${c.id}`,
      kind: "channel",
      chip: "chat",
      activityAt: c.sortAt,
      unread: c.unreadCount ?? 0,
      unreadCapped: !!c.unreadCapped,
      forYou: (c.roomMentionCount ?? 0) > 0,
      href: `/chat/${c.id}`,
      source: c,
      teamId: c.teamId,
    });
  }
  return out;
}

/** Sessions waiting on the viewer as cards. The caller hands in the Inbox's
 *  own needs-input bucket (placeInboxRows forced to "mine"), never the raw
 *  cache. Each one is waiting on the viewer, so each is new: it sits above the
 *  marker, and answering it leaves it there for the visit. */
export function sessionCards(sessions: InboxSession[]): ThreadCardModel[] {
  return sessions.map((s) => ({
    id: `session:${s._id}`,
    kind: "session" as const,
    chip: "session" as const,
    activityAt: s.updated_at,
    unread: 1,
    href: `/conversation/${s._id}`,
    source: s,
    teamId: (s as { team_id?: string | null }).team_id ?? undefined,
  }));
}

// ── Views ───────────────────────────────────────────────────────────────────

/** The cards one chip shows. Sessions appear only under All, and only when
 *  the toggle is on; every other chip is exact. A thread whose newest word is
 *  the viewer's own is listed too: it is part of the reader's history, and it
 *  sits among the seen threads. */
export function cardsForChip(cards: ThreadCardModel[], chip: ChipKey, includeSessions: boolean): ThreadCardModel[] {
  if (chip === "all") return cards.filter((c) => includeSessions || c.chip !== "session");
  return cards.filter((c) => c.chip === chip);
}

// ── The visit ───────────────────────────────────────────────────────────────
//
// The page lists what the reader has not read, as one stable list for as long
// as they stay. A thread joins the visit only while it has something unread;
// one that is already read never shows (no age cutoff: an unread thread from
// any day does). Where a thread stands is decided the first time the visit
// sees it, and nothing the reader does moves it: reading it, answering it, or
// marking it done leaves it exactly where it was, so the page never shifts
// under the reader. It is gone on the next visit. An unread thread that
// arrives mid visit lands on top.

export type ThreadsVisit = {
  /** Rank of each thread in the visit; lower sorts first. */
  rank: Map<string, number>;
  /** Each thread's unread boundary as the visit first saw it, so the "new"
   *  divider inside a body survives the thread being marked read. */
  readAt: Map<string, number>;
  /** The newest model of every thread the visit has shown: a thread that
   *  leaves the source mid visit (done, answered, retired) keeps its place. */
  last: Map<string, ThreadCardModel>;
  /** The next rank at the bottom, and the next above everything. */
  bottom: number;
  top: number;
  /** The paged feed's floor as of the last pass (undefined until it
   *  answers): a newcomer older than this came in with an older page, not
   *  with news. Only the feed's own rows set it, never a channel, DM or
   *  session card, whose old activity says nothing about the pages. */
  floor: number | undefined;
};

export function newVisit(): ThreadsVisit {
  return { rank: new Map(), readAt: new Map(), last: new Map(), bottom: 0, top: 0, floor: undefined };
}

/** The unread boundary of a card as it stands now. */
export function frozenReadAtOf(card: ThreadCardModel): number {
  if (card.kind === "dm" || card.kind === "channel") return (card.source as ChatRailChannel).lastReadAt ?? 0;
  if (card.kind === "session") return 0;
  return (card.source as ThreadInboxRow).last_read_at ?? 0;
}

/** Fold the current cards (newest activity first) into the visit and return
 *  the visit's list in order. The opening list puts what waits on the viewer
 *  first, then activity, each newest first; that order is fixed when a card
 *  joins, so reading a card never moves it. Later, a newcomer with fresh
 *  activity lands on top; one older than the paged feed's floor (`floor`,
 *  the oldest activity any loaded page read) came in with an older page
 *  ("Show older unread") and joins the bottom. Mutates `visit`. */
export function arrangeVisit(visit: ThreadsVisit, cards: ThreadCardModel[], floor?: number): ThreadCardModel[] {
  const firstPass = visit.rank.size === 0;
  const joining: ThreadCardModel[] = [];
  for (const card of cards) {
    if (visit.rank.has(card.id)) {
      visit.last.set(card.id, card);
      continue;
    }
    // Read and not yet shown: not on this visit's list.
    if (card.unread <= 0) continue;
    visit.last.set(card.id, card);
    visit.readAt.set(card.id, frozenReadAtOf(card));
    joining.push(card);
  }
  if (firstPass) {
    for (const card of [...joining.filter((c) => c.forYou), ...joining.filter((c) => !c.forYou)]) visit.rank.set(card.id, visit.bottom++);
  } else {
    const below = visit.floor;
    const isOlder = (c: ThreadCardModel) => below !== undefined && c.activityAt < below;
    const older = joining.filter(isOlder);
    const arrivals = joining.filter((c) => !isOlder(c));
    // An older page joins below everything, newest first.
    for (const card of older) visit.rank.set(card.id, visit.bottom++);
    // Arrivals keep their newest-first order among themselves, above the rest.
    for (let i = arrivals.length - 1; i >= 0; i--) visit.rank.set(arrivals[i].id, --visit.top);
  }
  if (floor !== undefined) visit.floor = visit.floor === undefined ? floor : Math.min(visit.floor, floor);
  return [...visit.last.values()].sort((a, b) => visit.rank.get(a.id)! - visit.rank.get(b.id)!);
}

// ── What a body shows ───────────────────────────────────────────────────────

/** With nothing new, a body shows this many of its newest items; with news,
 *  the new ones and one earlier for context. The rest sit behind a "show
 *  earlier" button above, so no body ever scrolls inside the page. */
export const READER_TAIL = 3;

/** How many of a body's items (oldest first, `times` their timestamps) fold
 *  away behind "show earlier", and where the news starts (-1 for none).
 *  `newSince` undefined means the body is not a reader: show everything. */
export function readerFold(times: number[], newSince: number | undefined): { hidden: number; firstNew: number } {
  const firstNew = newSince === undefined || newSince <= 0 ? -1 : times.findIndex((t) => t > newSince);
  if (newSince === undefined) return { hidden: 0, firstNew };
  const hidden = firstNew >= 0 ? Math.max(0, firstNew - 1) : Math.max(0, times.length - READER_TAIL);
  return { hidden, firstNew };
}

/** Newest activity first. One merge sort across every source. */
export function sortCards(cards: ThreadCardModel[]): ThreadCardModel[] {
  return [...cards].sort((a, b) => b.activityAt - a.activityAt);
}

/** How many cards carry unread, per chip, and for the default view how many
 *  wait on the viewer (forYou). Sessions never count: `all` equals the
 *  sidebar badge. */
export function unreadByChip(cards: ThreadCardModel[]): Record<ChipKey, number> {
  const out: Record<ChipKey, number> = { all: 0, chat: 0, dm: 0, comment: 0, code: 0, task: 0, page: 0 };
  for (const c of cards) {
    const meta = THREAD_KIND_META[c.kind] as ThreadKindMeta | undefined;
    if (!meta) continue;
    // A chip's own count includes every unread card it lists; only
    // badge-counting kinds that wait on the viewer roll up into the default
    // view's number (which is what the sidebar shows).
    if (c.unread <= 0) continue;
    if (c.chip !== "session") out[c.chip]++;
    if (meta.countsTowardBadge && c.forYou) out.all++;
  }
  return out;
}

/** "Done" archives the follow: only the thread_reads-backed kinds have a row
 *  to archive. DM and session cards are projections of other state
 *  with their own lifecycles. */
export function isDismissible(card: ThreadCardModel): boolean {
  return card.kind === "chat" || card.kind === "comment" || card.kind === "code" || card.kind === "task" || card.kind === "page" || card.kind === "decision";
}

// ── The cursor ──────────────────────────────────────────────────────────────

/** Where a walk of `delta` threads lands from the cursor at `index` (-1: not
 *  on the list, so the first step lands on the first thread). */
export function walkIndex(length: number, index: number, delta: number): number {
  if (length === 0) return -1;
  if (index < 0) return delta > 0 ? 0 : length - 1;
  return Math.min(length - 1, Math.max(0, index + delta));
}
