// Store rows → the view models the chat components take.
//
// The presentational layer (components/chat/*) speaks ChatMessageView and knows
// nothing about the store. This file is the one translation between the two, and
// it is pure so it can be tested without React, a store or Convex.
//
// Identity resolution follows lib/liveEntities' rule: derive at render from the
// live roster rather than storing a snapshot on the row. A chat message carries
// only `user_id`, so the author's name and face come from `teamMembers` every
// time — which is what makes a renamed teammate rename everywhere at once.

import { MIRROR_STATE_LABEL } from "@codecast/convex/convex/lib/slackMirror";
import { isConvexId } from "./entityLinks";
import { memberAvatarUrl, memberDisplayName } from "./liveEntities";
import { compareMembersByPresence } from "../components/presence/memberPresence";
import type { ChatMessageRow, ChatReactionRow } from "../store/chatSlice";
import type { IdentityRow } from "./sessionIdentity";
import { attachmentKind, type ChatAuthor, type ChatChannelView, type ChatMessageView, type ChatReaction } from "../components/chat/chatTypes";
import { botHandle } from "@codecast/convex/convex/chatText";
import { channelBuzzOf, chatRoomKey, titleLine, type ChannelBuzz } from "@codecast/shared/contracts";
import { dmOtherIds, hiddenHandle, isClosedAgentPlaceholder, isSessionPartyId, mentionUserIds, threadFaceKey } from "@codecast/shared/chat";
import { isAgentMember, isPerson } from "@codecast/shared/team/memberKind";

export type ChatMember = {
  _id: string;
  name?: string;
  email?: string;
  image?: string;
  github_avatar_url?: string;
  github_username?: string;
  hide_email?: boolean | null;
  is_bot?: boolean;
  bot_kind?: string | null;
};

const UNKNOWN: ChatAuthor = { id: "", name: "Someone" };

/** The message a reader of this thread has read down to: the newest one shown,
 *  or the root when there are no replies. It stops above an answer still being
 *  written, whose row keeps its stamp when the text lands, and skips a send the
 *  server has not named yet. */
export function threadViewMarker(rootId: string, replies: ChatMessageView[]): string | undefined {
  let marker = isConvexId(rootId) ? rootId : undefined;
  for (const m of replies) {
    if (isWritingAnswer(m)) break;
    if (isConvexId(m.id)) marker = m.id;
  }
  return marker;
}

export function isWritingAnswer(m: Pick<ChatMessageView, "agentStatus">): boolean {
  return m.agentStatus === "thinking" || m.agentStatus === "streaming";
}

/** What a room is called where a name is shown.
 *
 *  A channel is its slug. A DM is the OTHER side's names, resolved live from
 *  the roster (liveEntities' rule), so a renamed teammate renames the room —
 *  "Sam" alone for a 1:1, "Sam, Jason" for a group. A DM whose roster hasn't
 *  loaded yet is honestly a "Direct message", never a blank. */
export function channelDisplayName(
  view: { name: string; kind?: string; dmMemberIds?: string[] },
  members: ChatMember[] | undefined,
): string {
  if (view.kind !== "dm") return view.name;
  const ids = view.dmMemberIds ?? [];
  if (ids.length === 0) return "Direct message";
  const byId = new Map((members ?? []).map((m) => [String(m._id), m]));
  const names = ids.map((id) => {
    // A session's own room with people carries the session's title as its
    // name; the session is the party the other side is talking to.
    if (isSessionPartyId(String(id))) return view.name || "Session";
    const m = byId.get(String(id)) ?? knownAgentMember(String(id));
    // First name only past a 1:1 — three full names don't fit a rail row.
    const full = memberName(m);
    return ids.length > 1 ? full.split(/\s+/)[0] : full;
  });
  return names.join(", ");
}

/** The huddle room of a chat view. A DM or group thread huddles in the room
 *  of its member set (the viewer plus `dmMemberIds`, which is known even for a
 *  stub the rail has never seen); a channel in its own standing room. One
 *  rule for the rail chip, the header button and the occupancy sync, so the
 *  three can never point at different keys for the same conversation. */
export function chatViewRoomKey(
  view: { id: string; kind?: string; dmMemberIds?: string[]; memberIds?: string[] },
  viewerId: string,
  teammates?: { _id: string }[],
): string {
  return chatRoomKey({
    id: view.id,
    kind: view.kind,
    otherIds: view.dmMemberIds,
    viewerId,
    memberIds: view.kind === "dm" ? undefined : view.memberIds,
    teammateIds: teammates?.map((m) => String(m._id)),
  });
}

/** A channel's huddle as every start of it asks (the header button, the New
 *  huddle picker): its room, its name, and who its buzz reaches. */
export function channelHuddle(
  view: { id: string; name: string; kind?: string; memberIds?: string[] },
  viewerId: string,
  teammates?: ChatMember[],
): { roomKey: string; anchorTitle: string; channelBuzz: ChannelBuzz | undefined } {
  return {
    roomKey: chatViewRoomKey(view, viewerId, teammates),
    anchorTitle: `#${view.name}`,
    channelBuzz: channelBuzzOf(view.kind, view.memberIds, teammates),
  };
}

/** The same key from RAW store rows (a chat_channels row + its rail row),
 *  for feeders that run below the view layer (useCallSync). Derives the
 *  roster exactly the way chatSlice builds dmMemberIds — dm_key first, rail
 *  member rows as the fallback — so the occupancy the sync fetches and the
 *  key a chip subscribes to can never disagree. */
export function channelRowRoomKey(
  channel: { _id: string; kind?: string; dm_key?: string },
  rail: { member_ids?: string[] } | undefined,
  viewerId: string,
  teammates?: { _id: string }[],
): string {
  const fromKey = channel.dm_key ? dmOtherIds(channel.dm_key, viewerId) : undefined;
  const otherIds =
    fromKey ?? rail?.member_ids?.filter((uid) => String(uid) !== String(viewerId));
  return chatRoomKey({
    id: String(channel._id),
    kind: channel.kind,
    otherIds,
    viewerId,
    teammateIds: teammates?.map((m) => String(m._id)),
  });
}

/** The avatar-bearing side of a 1:1 DM, for surfaces that show a face. */
/** What a rail row says when the pointer rests on it: the name it wears, the
 *  topic under it (a channel's), and the one state worth a word — mentions,
 *  unread, muted, a live huddle. The wide rail shows the name; the narrow
 *  rail shows only a tile, so this is the whole row's voice there. */
export function railRowTip(
  c: ChatChannelView,
  members: ChatMember[],
  extra: { live?: boolean } = {},
): { title: string; detail?: string; state?: string } {
  const name = channelDisplayName(c, members);
  const title = c.kind === "dm" ? name : `#${name}`;
  // The Slack line comes before the topic: a mirrored room is first of all a
  // mirrored room, and its topic is whatever Slack says it is.
  const slackLine = c.slack ? `${MIRROR_STATE_LABEL[c.slack.state]} · #${c.slack.name}` : undefined;
  const detail = c.kind === "dm" ? undefined : [slackLine, c.topic || undefined].filter(Boolean).join(" · ") || undefined;
  const mentions = c.mentionCount ?? 0;
  const unread = c.unreadCount ?? 0;
  const state = extra.live
    ? "Huddle live"
    : mentions > 0
      ? `${mentions} mention${mentions === 1 ? "" : "s"}`
      : unread > 0
        ? `${unread} unread`
        : c.muted
          ? "Muted"
          : undefined;
  return { title, detail, state };
}

export function dmCounterpart(
  view: { kind?: string; dmMemberIds?: string[] },
  members: ChatMember[] | undefined,
): ChatMember | undefined {
  if (view.kind !== "dm" || (view.dmMemberIds ?? []).length !== 1) return undefined;
  const id = String(view.dmMemberIds![0]);
  return (members ?? []).find((m) => String(m._id) === id) ?? knownAgentMember(id);
}

// Agent identities the team ROSTER does not carry — a personal anchor's bot is
// nobody's teammate, yet it opens DM rooms with its owner and must be named
// there. The anchors feeder registers every anchor bot the viewer can see;
// the naming helpers fall back to this when the roster misses an id. Lookup
// only: these never become mention targets or picker rows.
const knownAgents = new Map<string, ChatMember>();
export function registerKnownAgentMembers(list: ChatMember[]): void {
  knownAgents.clear();
  for (const m of list) knownAgents.set(String(m._id), m);
}
export function knownAgentMember(id: string): ChatMember | undefined {
  return knownAgents.get(id);
}

/** The app's one naming rule (lib/liveEntities), with chat's own placeholder for
 *  a member the roster has not loaded. Chat used to carry its own chain, which
 *  drifted from every other surface's. */
export function memberName(m: ChatMember | undefined): string {
  return memberDisplayName(m, "Someone");
}

/** Teammates the DM section offers before any conversation exists.
 *
 *  A DM list that only shows rooms already opened makes the first message the
 *  hardest one: the section is empty exactly when messaging someone would be
 *  most useful. So the rail seeds it with everyone reachable — humans on the
 *  team without an open 1:1 — and clicking one opens the room local-first.
 *  Bots are excluded because openDm refuses them; the viewer because a DM with
 *  yourself is a notes app this product doesn't have. Presence-sorted: the
 *  people most likely to answer float to the top. Shared by the chat rail and
 *  the app sidebar so the two DM sections can never disagree. */
export function suggestedDmMembers(
  channels: { kind?: string; dmMemberIds?: string[] }[],
  members: ChatMember[] | undefined,
  viewerId: string,
  cap = 8,
): ChatMember[] {
  const open = new Set<string>();
  for (const c of channels) {
    if (c.kind !== "dm") continue;
    const ids = c.dmMemberIds ?? [];
    if (ids.length === 1) open.add(String(ids[0]));
  }
  return (members ?? [])
    .filter((m) => isPerson(m) && String(m._id) !== String(viewerId) && !open.has(String(m._id)))
    .sort(compareMembersByPresence)
    .slice(0, cap);
}

function emailHandle(m: ChatMember): string | null {
  const local = m.email?.split("@")[0]?.toLowerCase();
  return local && /^[a-z0-9_-]+$/.test(local) ? local : null;
}

/** Every handle this member answers to, lowercased.
 *
 *  Mirrors chat.ts resolveMentions exactly — a GitHub handle or an email local
 *  part for a person, the slugged display name for a bot. Humans are never
 *  matched on their display name there, so they must not be highlighted on it
 *  here: a mention that lights up but notifies nobody is worse than plain text. */
export function memberHandles(m: ChatMember): string[] {
  if (m.is_bot) {
    const bot = botHandle(m.name);
    return bot ? [bot] : [];
  }
  const out: string[] = [];
  if (m.github_username) out.push(m.github_username.toLowerCase());
  // A person who hides their address answers to their name and the end of their id (shared/chat hiddenHandle), never to the part before the @.
  if (m.hide_email) {
    const hidden = m.github_username ? null : hiddenHandle(m);
    return hidden ? [hidden] : out;
  }
  const email = emailHandle(m);
  // A GitHub handle that matches the email local part is one handle, not two —
  // authorFor takes the first as the member's display handle.
  if (email && !out.includes(email)) out.push(email);
  return out;
}

export type HandleSets = { known: Set<string>; self: Set<string>; names: Map<string, string> };

/** The two sets ChatMessage hands the mention plugin: which @words resolve to a
 *  real member at all, and which of those are the viewer. */
export function buildHandleSets(members: ChatMember[], viewerId: string): HandleSets {
  const known = new Set<string>();
  const self = new Set<string>();
  // handle → display name, so the rendered chip can wear the person's name the
  // way a doc mention does, while the stored text stays the resolvable handle.
  const names = new Map<string, string>();
  for (const m of members) {
    for (const h of memberHandles(m)) {
      known.add(h);
      if (m._id === viewerId) self.add(h);
      const display = (m.name || "").trim();
      if (display) names.set(h, display);
    }
  }
  // @here addresses everyone including the viewer, so it reads as a self-mention.
  known.add("here");
  self.add("here");
  names.set("here", "here");
  return { known, self, names };
}

export function authorFor(
  userId: string,
  authorKind: "user" | "agent" | undefined,
  byId: Map<string, ChatMember>,
): ChatAuthor {
  const m = byId.get(userId);
  if (!m) return authorKind === "agent" ? { id: userId, name: "Agent", isAgent: true } : { ...UNKNOWN, id: userId };
  const isAgent = authorKind === "agent" || isAgentMember(m);
  return {
    id: userId,
    name: memberName(m),
    // A bot renders its own identity, never a photo — see CommentAvatar.
    avatarUrl: isAgent ? undefined : memberAvatarUrl(m),
    isAgent,
    handle: memberHandles(m)[0],
  };
}

/** The session persona for a line a codecast session typed (origin "agent").
 *
 *  Follows the same live-derivation rule as everything above: when the viewer
 *  can see the session, its CURRENT title and agent come from the store via
 *  `ctx.sessionFor`, so a renamed session renames its chat lines. The server's
 *  send-time snapshot on the row is the fallback for viewers without access.
 *  The human the session ran as stays visible as the `via` credit — the words
 *  are machine-typed but the authority is still that person's. */
export function sessionAuthorFor(row: LineAuthorFields, ctx: Pick<ViewContext, "members" | "sessionFor">): ChatAuthor | null {
  // An anchor reply (author_kind "agent") already has its own identity.
  if (row.origin !== "agent" || !row.origin_session_id || row.author_kind === "agent") return null;
  const live = ctx.sessionFor?.(row.origin_session_id);
  const human = ctx.members.get(row.user_id);
  const title = live?.title || titleLine(row.origin_session_title);
  const speaker = live?.speaker;
  return {
    id: row.user_id,
    name: speaker?.name || title || "Agent session",
    isAgent: true,
    role: speaker?.role,
    session: {
      id: row.origin_session_id,
      agentType: live?.agentType || row.origin_agent_type || "claude_code",
      via: human ? memberName(human) : undefined,
      identity: speaker?.identity,
    },
  };
}

/** The fields of a chat line that say who wrote it. A full row has them, and
 *  so do the server's partial views of one (the rail's last line, a search hit). */
export type LineAuthorFields = Pick<ChatMessageRow,
  "user_id" | "author_kind" | "external_author" | "external"
  | "origin" | "origin_session_id" | "origin_session_title" | "origin_agent_type">;

/** Who wrote a chat line, for every surface that names one: the Slack person
 *  a bridge line carried in, the session that typed it, the role whose agent
 *  wrote it, else the member on the row. A surface that skips a step names the
 *  wrong author (a session's line under its human's photo). */
export function lineAuthorFor(row: LineAuthorFields, ctx: Pick<ViewContext, "members" | "sessionFor" | "seatFor" | "standingFor">): ChatAuthor {
  return slackAuthorFor(row) ?? sessionAuthorFor(row, ctx) ?? seatAuthorFor(row.user_id, ctx, row.author_kind);
}

/** The Slack person behind a line the bridge identity carried in. Their name
 *  and face come from the row's snapshot (the bridge user has none to give);
 *  the row's `user_id` stays as the id so reactions and edits still key on it. */
export function slackAuthorFor(row: Pick<ChatMessageRow, "user_id" | "external_author" | "external">): ChatAuthor | null {
  const ext = row.external_author;
  if (!ext) return null;
  return {
    id: row.user_id,
    name: ext.name || "Someone",
    avatarUrl: ext.avatar_url || undefined,
    handle: ext.handle || undefined,
    isAgent: false,
    slack: { isBot: !!ext.is_bot, userId: row.external?.user || undefined },
  };
}

export function mentionsViewer(row: ChatMessageRow, viewerId: string): boolean {
  if (row.mention_scope === "here") return true;
  // People only: a role or session entry is an object and can never be the
  // viewer, even when the viewer hosts that role.
  return mentionUserIds(row.mentions).includes(viewerId);
}

/** Per-root reply rollups, in one pass over the whole message map.
 *
 *  A rollup on a root message is the ONLY reason the channel needs to know its
 *  threads exist, so computing it here keeps selectChannelMessages a plain
 *  filter — and one pass beats one scan per visible root. */
/** One replier on the thread link. A Slack person's face rides on the row
 *  (`external_author`); everyone else is looked up in the roster by id. The
 *  same shape the server's summary sends (chat.ts ThreadSummary.reply_faces). */
export type ThreadFace = {
  user_id: string;
  slack?: { user?: string; name: string; avatar_url?: string; is_bot?: boolean };
  /** A session typed the reply: the face is the session, not the human it ran as. */
  session?: { id: string; title?: string; agent_type?: string };
};

export type ThreadRollup = {
  replyCount: number;
  lastReplyAt: number;
  /** Distinct repliers, oldest first — the faces on the thread link. Distinct
   *  by the rendered identity (shared threadFaceKey): every line mirrored in
   *  from Slack shares the bridge user id, and keying on that drew one bridge
   *  face for three Slack people. */
  faces: ThreadFace[];
};

export function threadFaceFor(
  row: Pick<ChatMessageRow, "user_id" | "external" | "external_author" | "origin" | "origin_session_id" | "origin_session_title" | "origin_agent_type" | "author_kind">,
): ThreadFace {
  const ext = row.external_author;
  if (ext) return { user_id: row.user_id, slack: { user: row.external?.user, name: ext.name, avatar_url: ext.avatar_url, is_bot: ext.is_bot } };
  if (row.origin === "agent" && row.origin_session_id && row.author_kind !== "agent") {
    return { user_id: row.user_id, session: { id: row.origin_session_id, title: row.origin_session_title, agent_type: row.origin_agent_type } };
  }
  return { user_id: row.user_id };
}

/** The identity of one face — the same key the rollups dedupe on. */
export function threadFaceId(f: ThreadFace): string {
  return threadFaceKey({
    user_id: f.user_id,
    external: f.slack ? { user: f.slack.user } : undefined,
    external_author: f.slack,
    origin: f.session ? "agent" : undefined,
    origin_session_id: f.session?.id,
  });
}

export function threadRollups(messages: Iterable<ChatMessageRow>): Map<string, ThreadRollup> {
  const out = new Map<string, ThreadRollup>();
  const keys = new Map<string, Set<string>>();
  for (const row of messages) {
    const root = row.thread_root_id;
    if (!root || row.deleted_at) continue;
    let entry = out.get(root);
    if (!entry) {
      out.set(root, (entry = { replyCount: 0, lastReplyAt: 0, faces: [] }));
      keys.set(root, new Set());
    }
    entry.replyCount++;
    if (row.created_at > entry.lastReplyAt) entry.lastReplyAt = row.created_at;
    const key = threadFaceKey(row);
    const seen = keys.get(root)!;
    if (!seen.has(key)) {
      seen.add(key);
      entry.faces.push(threadFaceFor(row));
    }
  }
  return out;
}

export type ViewContext = {
  members: Map<string, ChatMember>;
  viewerId: string;
  /** Reactions for one message, already folded. Passed in so the caller decides
   *  whether reaction state is even loaded. */
  reactionsFor?: (messageId: string) => ChatReaction[] | undefined;
  rollups?: Map<string, ThreadRollup>;
  /** The server's per-root rollups (a derived snapshot). Merged per root by
   *  recency: local rows include the optimistic reply typed a moment ago, the
   *  snapshot covers threads this client never opened — whichever saw the
   *  thread LAST is the one telling the truth right now. */
  summaries?: Record<string, {
    reply_count: number;
    last_reply_at: number;
    reply_user_ids: string[];
    /** Absent from a summary written before faces carried Slack snapshots;
     *  the ids then stand in. */
    reply_faces?: ThreadFace[];
    agent_status?: "thinking" | "streaming" | "error";
  }>;
  /** "sent" | "pending" | "failed" for a row — store/chatSlice's chatSendState. */
  sendState?: (row: ChatMessageRow) => "sent" | "pending" | "failed";
  /** Live lookup for a session that typed a line (sessionAuthorFor). Absent
   *  where the caller has no session store — the row's snapshot still renders. */
  sessionFor?: (sessionId: string) => SessionPersona | undefined;
  /** Live lookup for a role's standing agent by its bot user id (seatAuthorFor). */
  seatFor?: (botUserId: string) => RoleSeat | undefined;
  /** The standing session of an agent member, by its bot user id: where a tap on its name goes. */
  standingFor?: (botUserId: string) => string | undefined;
};

/** A session as its chat lines show it. `speaker` is set when the session
 *  wears an identity (session-characters.md S1): a role's standing session
 *  speaks as the role, a character as its character; a plain one is named by
 *  its title. */
export type SessionPersona = {
  title?: string;
  agentType?: string;
  speaker?: { name: string; role?: ChatAuthor["role"]; identity?: IdentityRow };
};

/** A role's standing agent as chat names it: the role's person like name, its
 *  title, and what its face and page need. */
export type RoleSeat = { name: string; title: string; shortId: string; handle: string; avatar?: string | null };

/** A line a role's standing agent wrote wears the role, not its bot user's
 *  name: the person like name, the role's face, and a link to its page. */
export function seatAuthorFor(userId: string, ctx: Pick<ViewContext, "members" | "seatFor" | "standingFor">, authorKind?: "user" | "agent"): ChatAuthor {
  const author = authorFor(userId, authorKind, ctx.members);
  const standing = author.isAgent ? ctx.standingFor?.(userId) : undefined;
  const base = standing ? { ...author, standingSessionId: standing } : author;
  const seat = base.isAgent ? ctx.seatFor?.(userId) : undefined;
  if (!seat) return base;
  return { ...base, name: seat.name, role: { shortId: seat.shortId, handle: seat.handle, avatar: seat.avatar, title: seat.title } };
}

/** A binding the server holds, or one this window's pending hand still stands behind (its stub session exists). */
export function liveBinding(id: string | undefined, ctx: Pick<ViewContext, "sessionFor">): string | undefined {
  return id && (isConvexId(id) || !!ctx.sessionFor?.(id)) ? id : undefined;
}

export function toMessageView(row: ChatMessageRow, ctx: ViewContext): ChatMessageView {
  const local = ctx.rollups?.get(row._id);
  const summary = ctx.summaries?.[row._id];
  // Whichever source saw the thread last wins the affordance.
  const useSummary = !!summary && (!local || summary.last_reply_at > local.lastReplyAt);
  const replyCount = useSummary ? summary!.reply_count : local?.replyCount;
  const lastReplyAt = useSummary ? summary!.last_reply_at : local?.lastReplyAt;
  const faces: ThreadFace[] | undefined = useSummary
    ? summary!.reply_faces ?? summary!.reply_user_ids.map((user_id) => ({ user_id }))
    : local?.faces;
  const state = ctx.sendState?.(row) ?? "sent";
  const reactions = ctx.reactionsFor?.(row._id);
  return {
    id: row._id,
    author: lineAuthorFor(row, ctx),
    slack: row.external?.provider === "slack"
      ? { direction: row.external.direction, permalink: row.external.permalink }
      : undefined,
    localOnly: row.sync_local_only || undefined,
    threadRootId: row.thread_root_id,
    contextSessionId: row.context_session_id,
    boundSessionId: liveBinding(row.bound_session_id, ctx),
    content: row.content,
    createdAt: row.created_at,
    editedAt: row.edited_at,
    deletedAt: row.deleted_at,
    mentionsMe: mentionsViewer(row, ctx.viewerId),
    mentionRefs: row.mentions?.length ? row.mentions : undefined,
    mentionFolded: row.mention_folded || undefined,
    attachments: row.attachments?.length ? row.attachments : undefined,
    // A canceled burst carries `deleted_at` too, so it never reaches the voice
    // bubble — the deleted branch above it answers first. toMessageViews drops
    // it before that, unless somebody replied to it.
    // AUDIO ALONE IS A VOICE NOTE. `voice` is what a walkie burst carries, and
    // keying the bubble on it alone meant a row holding a recording and nothing
    // else fell through to the attachment grid, which puts every storage id in
    // an <img>: a broken thumbnail where a voice note should be, with no way to
    // play it. What a row IS, is decided by what is on it.
    //
    // SOLE, and with nothing typed. A voice bubble replaces the whole body —
    // the markdown and the attachment grid both — so inferring one for a row
    // that also carries an image made the image silently disappear, and a row
    // that also carries typed text rendered that text as if it were speech.
    // Those rows are ordinary messages that happen to have a recording on them,
    // and they keep their body; ChatMessage's grid plays the audio rather than
    // trying to draw it.
    voice: row.voice
      ? {
          status: row.voice.status,
          durationMs: row.voice.duration_ms,
          roomKey: row.voice.room_key,
          transcribing: row.voice.transcribing,
        }
      : row.attachments?.length === 1 &&
          attachmentKind(row.attachments[0]) === "audio" &&
          !row.content.trim()
        ? { status: "done" as const, inferred: true }
        : undefined,
    call: row.call ? { transcriptId: row.call.transcript_id } : undefined,
    reactions: reactions && reactions.length > 0 ? reactions : undefined,
    agentStatus: row.agent_status,
    replyCount: replyCount || undefined,
    lastReplyAt: lastReplyAt || undefined,
    replyFaces: faces?.slice(0, 4).map((f) => {
      if (f.slack) return { id: threadFaceId(f), name: f.slack.name, avatarUrl: f.slack.avatar_url || undefined };
      if (f.session) {
        const live = ctx.sessionFor?.(f.session.id);
        return {
          id: threadFaceId(f),
          name: live?.speaker?.name || live?.title || f.session.title || "Agent session",
          isAgent: true,
          agentType: live?.agentType || f.session.agent_type || "claude_code",
          role: live?.speaker?.role,
          identity: live?.speaker?.identity,
        };
      }
      const a = seatAuthorFor(f.user_id, ctx);
      return { id: a.id, name: a.name, avatarUrl: a.avatarUrl, isAgent: a.isAgent, role: a.role };
    }),
    threadAgentStatus: useSummary ? summary!.agent_status : undefined,
    round: row.round,
    pending: state === "pending",
    failed: state === "failed",
    failReason: state === "failed" && row._failReason ? row._failReason : undefined,
  };
}

export function toMessageViews(rows: ChatMessageRow[], ctx: ViewContext): ChatMessageView[] {
  return rows
    .map((row) => toMessageView(row, ctx))
    // A canceled burst is a key somebody brushed: nothing was said, so there is
    // nothing to show. The server keeps the row as a tombstone rather than
    // deleting it — a hard delete cannot travel through a delta overlay, and
    // watchers holding the live row would pulse forever — but a tombstone is a
    // message to the CLIENT, not a line in the conversation. Rendering it would
    // put "This message was deleted" in the DM every time a hand brushed a key.
    //
    // Unless something already points at it. A reply needs its root to have
    // somewhere to hang, and there the tombstone is doing the ordinary job any
    // deleted message's does.
    .filter((view) => view.voice?.status !== "canceled" || !!view.replyCount)
    // A thinking row that closed unanswered is the same kind of tombstone.
    .filter((view) => !isClosedAgentPlaceholder({ agent_status: view.agentStatus, deleted_at: view.deletedAt }) || !!view.replyCount);
}

/** Fold one message's reaction rows into pills. Same distinct-user counting as
 *  the store selector; kept here for callers that already hold the rows. A
 *  Slack person with no codecast match reacts through the workspace bridge, so
 *  they count and are named as themselves, never as the bridge. */
export function foldReactions(
  rows: ChatReactionRow[],
  viewerId: string,
  nameOf?: (userId: string) => string | undefined,
): ChatReaction[] {
  const byEmoji = new Map<string, { people: Map<string, () => string | undefined>; first: number }>();
  for (const row of rows) {
    let entry = byEmoji.get(row.emoji);
    if (!entry) byEmoji.set(row.emoji, (entry = { people: new Map(), first: row.created_at }));
    const outside = row.external_author;
    if (outside) entry.people.set(`slack:${row.slack_user ?? outside.name}`, () => outside.name);
    else entry.people.set(row.user_id, () => nameOf?.(row.user_id));
    if (row.created_at < entry.first) entry.first = row.created_at;
  }
  return [...byEmoji.entries()]
    .sort((a, b) => a[1].first - b[1].first)
    .map(([emoji, entry]) => ({
      emoji,
      count: entry.people.size,
      mine: entry.people.has(viewerId),
      ...(nameOf ? { names: [...entry.people.values()].map((name) => name() ?? "Someone") } : {}),
    }));
}
