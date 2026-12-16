import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useConvex } from "convex/react";
import { api as _typedApi } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { windowOrgTree } from "../store/orgSlice";
import { useCurrentUser } from "./useCurrentUser";
import { useWatchEffect } from "./useWatchEffect";
import { identityPrefsNow } from "./useIdentityPrefs";
import {
  useMentionQuery, useMentionServerSearch, sessionMentionTeamId, SERVER_MENTION_TYPES,
  matchScore, filterMentionItems, channelMentionItems, type MentionScope,
} from "./useMentionQuery";
import type { MentionItem } from "../components/editor/MentionList";
import { MentionMenu } from "../components/editor/MentionMenu";
import { mergeMentionSuggestions, mentionViewTimes, orderMentionItems } from "../lib/mentionRanking";
import { mentionContextFor } from "../lib/mentionContext";
import { expandEntityMentions } from "../lib/mentionExpansion";
import { identityLine } from "../lib/sessionIdentity";
import { textareaCaretRect } from "../lib/textareaCaret";
import { parseChatDraftKey } from "../lib/chatDraftKey";
import { SLASH_QUERY_RE, SLASH_TRIGGER_RE, matchSlashSkills } from "../lib/sessionSkills";
import type { SkillItem } from "../lib/conversationProcessor";
import { withSideQuestionCommand } from "../lib/builtinCommands";
import { useFileSearch } from "../lib/fsBrowse";
import { MESSAGE_MENTION_QUERY_RE, MESSAGE_MENTION_TRIGGER_RE, messageMentionItems } from "../lib/mentionMessages";
import { findEntityInStore } from "../lib/liveEntities";
import { warmConversationTail } from "./inboxWarm";

const api = _typedApi as any;

// The @, # and / pickers of a plain-textarea composer: which trigger is open,
// what it offers, what picking a row inserts, the arrow/Enter/Tab/Escape keys
// while it is open, and the popup itself. The session's own composer
// (MessageInput) and a teammate's composer on someone else's session
// (CollabComposer) both run it, so @ completes the same way in either.

// An @-mention query may contain spaces so multi-word titles are searchable: a
// first token (possibly empty, so a bare "@" still opens recents) plus up to 4
// more space-separated words, with an optional trailing space so the popup stays
// open while you pause mid-phrase. Only an ASCII space extends it: a tab or
// newline still terminates the mention. The 4-word cap stops it eating a whole
// sentence, and once a phrase settles on zero matches the trigger latches shut
// (deadEndRef below), so a stray "@foo bar baz" quietly falls back to prose
// instead of re-searching on every keystroke.
// MENTION_TRIGGER_RE matches at the cursor (text before the caret, $-anchored);
// MENTION_QUERY_RE re-extracts the same body from the text after the "@".
const MENTION_TRIGGER_RE = /@([\w./\\-]*(?: [\w./\\-]+){0,4} ?)$/;
const MENTION_QUERY_RE = /^[\w./\\-]*(?: [\w./\\-]+){0,4} ?/;
// A channel reference opens after whitespace or "(" and takes the slug
// alphabet channel names are normalized to (convex chatText
// normalizeChannelName), so "##" headings and "a#b" stay prose.
const CHANNEL_TRIGGER_RE = /(?:^|[\s(])#([a-z0-9_-]*)$/i;
const CHANNEL_QUERY_RE = /^[a-z0-9_-]*/i;
// Chat's caret-anchored @ and # popup. Wide enough that a session row's name,
// its meta run, its id and its age share one line.
const CHAT_AC_WIDTH = 560;

/** `session` is set when an @-mention is narrowed to one session's messages (lib/mentionMessages). */
export type AutocompleteTrigger = { type: "/" | "@" | "#"; startPos: number; session?: string } | null;
export type AcItem = Omit<MentionItem, "id"> & { id?: string; description?: string };

/** The workspace a session's composer mentions from: the given team, else the
 *  session's own (or the team its folder files into), when the viewer is a
 *  member of it; otherwise the viewer's personal workspace. */
export function useComposerMentionScope(conversationId: string, mentionTeamId?: string): MentionScope {
  const { user } = useCurrentUser();
  // Narrowed: only the session's team_id and folder, which never change on a heartbeat.
  const teamId = useInboxStore((s) => s.sessions[conversationId]?.team_id);
  // A new session has no team until the server stamps it: mention from the
  // team its directory files into meanwhile (sessionMentionTeamId).
  const path = useInboxStore((s) => {
    const row = s.sessions[conversationId];
    return row && !row.team_id ? row.git_root || row.project_path || null : null;
  });
  const memberTeams = useInboxStore((s) => s.teams);
  return useMemo(() => {
    const id = mentionTeamId
      ? String(mentionTeamId)
      : sessionMentionTeamId(useInboxStore.getState(), { team_id: teamId, project_path: path });
    const isMember = id ? (memberTeams || []).some((t: any) => String(t._id) === id) : false;
    if (id && isMember) return { kind: "team" as const, teamId: id };
    const uid = user?._id ? String(user._id) : "";
    return uid ? { kind: "personal" as const, userId: uid } : { kind: "any" as const };
  }, [mentionTeamId, teamId, path, memberTeams, user?._id]);
}

/** `@[Title id]` references in an outgoing message, expanded with what they
 *  name. Best-effort and hard-bounded (lib/mentionExpansion), so it never
 *  blocks or drops a send. */
export function useExpandMentions(): (text: string) => Promise<string> {
  const convex = useConvex();
  return useCallback((text: string) => expandEntityMentions(text, (mentions) =>
    convex.query(api.docs.expandMentions, { mentions }),
  ), [convex]);
}

export function useComposerAutocomplete({
  conversationId, message, setMessage, textareaRef, mentionScope, chatMentionMode, skills, sideQuestions, filePaths, mentionItemsRef, onMentionQuery,
}: {
  conversationId: string;
  message: string;
  setMessage: (text: string) => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  mentionScope: MentionScope;
  /** Chat's vocabulary: roles answer to @handle, a session to its short id, and the popup sits at the caret. */
  chatMentionMode?: boolean;
  /** The agent's commands, offered after a `/`. None: `/` opens nothing (unless sideQuestions). */
  skills?: SkillItem[];
  /** A leading `/btw` asks a side question here, so `/` offers it. */
  sideQuestions?: boolean;
  /** Files the session already touched, offered first after an `@`. */
  filePaths?: string[];
  /** Mention rows built by the host (ConversationView). Unset, the composer builds them from the store in its scope. */
  mentionItemsRef?: React.MutableRefObject<MentionItem[]>;
  onMentionQuery?: (q: string) => void;
}) {
  const [trigger, setTrigger] = useState<AutocompleteTrigger>(null);
  const [index, setIndex] = useState(0);
  const messageRef = useRef(message);
  messageRef.current = message;
  // The popup floats in a portal, fixed just above the composer's box and
  // capped at the room up to the top of the window. Composers sit inside
  // frames that clip (the new-session dialog, the dock, the palette's send
  // step), and a popup inside such a frame either loses its top rows or, in
  // the flow, pushes the box itself out of the frame. Chat anchors it at the
  // @ itself, measured from the @'s pixel position inside the textarea, and
  // keeps it within the box (a reply thread narrower than the popup caps it).
  const [box, setBox] = useState<{ left: number; width: number; bottom: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    const field = ta?.closest("form")?.firstElementChild;
    if (!trigger || !ta || !field) return;
    const place = () => {
      const rect = field.getBoundingClientRect();
      let left = rect.left;
      let width = rect.width;
      if (chatMentionMode) {
        width = Math.min(CHAT_AC_WIDTH, rect.width);
        if (trigger.type !== "/") {
          const caret = textareaCaretRect(ta, trigger.startPos);
          left = Math.max(rect.left, Math.min(ta.getBoundingClientRect().left + caret.left - ta.scrollLeft, rect.right - width));
        }
      }
      setBox({ left, width, bottom: window.innerHeight - rect.top + 6, maxHeight: Math.max(160, rect.top - 18) });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [chatMentionMode, trigger, textareaRef]);
  const filePathsRef = useRef(filePaths);
  filePathsRef.current = filePaths;

  // A composer with no host building mention rows (the new-session popup, a
  // teammate's composer) falls back to the scoped mention query, so people,
  // tasks, docs and plans resolve there too, people bounded to the team.
  const mentionQuery = useMentionQuery(mentionScope);
  const localItemsRef = useRef<MentionItem[]>([]);
  const [, setLocalTick] = useState(0);
  const itemsRef = mentionItemsRef ?? localItemsRef;
  const queryMentions = useCallback((q: string) => {
    if (mentionItemsRef) { onMentionQuery?.(q); return; }
    void mentionQuery(q).then((items) => {
      localItemsRef.current = items;
      setLocalTick((t) => t + 1);
    });
  }, [mentionItemsRef, onMentionQuery, mentionQuery]);

  const query = useMemo(() => {
    if (!trigger) return "";
    const raw = message.slice(trigger.startPos + 1);
    if (trigger.session) return (raw.match(MESSAGE_MENTION_QUERY_RE)?.[1] ?? "").trim().toLowerCase();
    const re = trigger.type === "@" ? MENTION_QUERY_RE : trigger.type === "#" ? CHANNEL_QUERY_RE : SLASH_QUERY_RE;
    return (raw.match(re)?.[0] ?? "").trim().toLowerCase();
  }, [trigger, message]);

  // While an @-mention is being typed, also search the server: it reaches
  // sessions and entities outside the local cache window. People are fully
  // cached locally, so only the windowed types go over the wire. The scope is
  // membership-checked, so a conversation routed to a team the viewer isn't
  // in searches personal instead of tripping the server's membership guard.
  const { items: serverItems, loading: serverLoading } = useMentionServerSearch(
    trigger?.type === "@" && !trigger.session ? query : null,
    { teamId: mentionScope.kind === "team" ? mentionScope.teamId : undefined, types: SERVER_MENTION_TYPES },
  );

  // The folder the session's agent runs in, whose files the @ list completes
  // from (through this machine's daemon; empty when the session lives elsewhere).
  const fileRoot = useInboxStore((s) => {
    const row = s.sessions[conversationId];
    return chatMentionMode ? null : row?.project_path || row?.git_root || null;
  });
  const convex = useConvex();
  const diskFiles = useFileSearch(convex, fileRoot, trigger?.type === "@" && query ? query : null);

  // What this session or chat thread already names leads the @ and # lists
  // (lib/mentionContext). Read once per opened trigger, not per keystroke:
  // the transcript does not change while a mention is being typed.
  const triggerKey = trigger && trigger.type !== "/" ? `${trigger.type}${trigger.startPos}` : null;
  const context = useMemo(() => {
    if (!triggerKey) return undefined;
    const st = useInboxStore.getState();
    return mentionContextFor(st, conversationId, st.currentUser?._id ? String(st.currentUser._id) : undefined);
  }, [triggerKey, conversationId]);

  const st = useInboxStore.getState();
  const localItems = itemsRef.current;
  const roles = chatMentionMode ? windowOrgTree(st)?.roles : undefined;
  const anchors = chatMentionMode ? windowOrgTree(st)?.anchors : undefined;
  const recentVisits = st.recentVisits;
  const lastViews = st._lastViewedAt;
  const candidates = useMemo(() => {
    if (trigger?.type !== "@") return [];
    const roleItems: MentionItem[] = (roles ?? [])
      .filter((r: any) => r.status !== "retired")
      .map((r: any) => ({
        id: String(r._id), type: "role", label: r.name, sublabel: `@${r.handle}`,
        handle: r.handle, shortId: r.short_id, updatedAt: r.updated_at,
      }));
    // A role's standing agent is also a team member (a bot named after the
    // role). The role is what the room addresses, so its bot is not offered
    // beside it as a second "person" with a different handle.
    const offered = new Set(roleItems.map((r) => r.id));
    const roleBots = new Set((anchors ?? [])
      .filter((a: any) => a.org_role_id && offered.has(String(a.org_role_id)))
      .map((a: any) => String(a.bot_user_id)));
    const people = roleBots.size
      ? (localItems ?? []).filter((m) => !(m.type === "person" && roleBots.has(m.id)))
      : localItems ?? [];
    return mergeMentionSuggestions(
      [...roleItems, ...people], serverItems,
      mentionViewTimes({ recentVisits, _lastViewedAt: lastViews }), Infinity, "", identityPrefsNow(), context,
    );
  }, [trigger?.type, roles, anchors, localItems, serverItems, recentVisits, lastViews, context]);

  // A mention narrowed to one session (`@jx7ej8v#`) offers that session's
  // messages from the store; a session whose transcript the store does not
  // hold yet gets its newest page fetched into it.
  const narrowed = trigger?.session;
  const narrowedId = useMemo(() => {
    if (!narrowed) return null;
    const hit = candidates.find((c) => c.type === "session" && c.shortId?.toLowerCase() === narrowed);
    return hit?.id ?? (findEntityInStore(useInboxStore.getState(), "session", narrowed)?._id as string | undefined) ?? null;
  }, [narrowed, candidates]);
  const narrowedMessages = useInboxStore((s) => (narrowedId ? s.messages[narrowedId] : undefined));
  useWatchEffect(() => {
    if (narrowedId && !narrowedMessages?.length) warmConversationTail(convex, narrowedId);
  }, [narrowedId, narrowedMessages, convex]);

  const items: AcItem[] = useMemo(() => {
    if (!trigger) return [];
    if (trigger.session) return messageMentionItems(narrowedMessages, query);
    if (trigger.type === "#") {
      const channels = channelMentionItems(useInboxStore.getState(), mentionScope)
        .filter((c) => matchScore(c.label, query) !== Infinity || (!!c.sublabel && matchScore(c.sublabel, query) !== Infinity));
      return orderMentionItems(mergeMentionSuggestions(channels, [], new Map(), 12, query, identityPrefsNow(), context));
    }
    if (trigger.type === "/") {
      // `/btw` opening the message is a side question; anywhere else it is the agent's command.
      const sideQuestion = !!sideQuestions && !messageRef.current.slice(0, trigger.startPos).trim();
      return matchSlashSkills(sideQuestion ? withSideQuestionCommand(skills) : skills, query)
        .map((s) => ({ label: s.name, description: s.description, type: "skill" as string }));
    }
    // Chat mode's own vocabulary (docs/architecture/agent-channels.md C2):
    // the org roles of the active workspace answer to @handle, and a session
    // is inserted as its short id (chatMentionOffers decides which ones the
    // room is offered).
    const matched = filterMentionItems(candidates, query, chatMentionMode);
    const out: AcItem[] = mergeMentionSuggestions(matched, [], new Map(), query ? 10 : 6, query, identityPrefsNow());
    // Files this session already touched lead, then the project's own files
    // on disk (useFileSearch), both as paths relative to the folder the agent
    // runs in, which is how it resolves an @path.
    const rel = (p: string) => (fileRoot && p.startsWith(fileRoot + "/") ? p.slice(fileRoot.length + 1) : p);
    const touched = (filePathsRef.current || [])
      .filter((p) => {
        const name = p.split("/").pop() || p;
        return matchScore(name, query) !== Infinity || matchScore(p, query) !== Infinity;
      })
      .map(rel);
    const onDisk = query && diskFiles ? diskFiles.files.filter((f) => matchScore(f, query) !== Infinity) : [];
    out.push(...[...new Set([...touched.slice(0, 4), ...onDisk, ...touched.slice(4)])]
      .slice(0, 8)
      .map((p) => ({ label: p, description: undefined, type: "file" as string })));
    return orderMentionItems(out);
  }, [trigger, query, skills, sideQuestions, candidates, chatMentionMode, context, mentionScope, fileRoot, diskFiles, narrowedMessages]);

  const selected = items.length > 0 ? Math.min(index, items.length - 1) : 0;

  // A multi-word @ query that has settled on zero matches is prose, not a
  // mention: every word must hit, so typing more can never bring matches back.
  // Close the trigger and remember where it died; onTextChange keeps it closed
  // while the query only grows, and lets it reopen once the user deletes back
  // past that point. Without this every further keystroke would reopen the
  // popup on a spinner and fire another server search.
  const deadEndRef = useRef<{ startPos: number; len: number } | null>(null);
  useWatchEffect(() => {
    if (!trigger || trigger.type !== "@" || serverLoading) return;
    if (items.length > 0 || !query.includes(" ")) return;
    deadEndRef.current = { startPos: trigger.startPos, len: query.length };
    setTrigger(null);
  }, [trigger, items, serverLoading, query]);

  /** Opens, moves or closes a picker for the text just typed. */
  const onTextChange = useCallback((val: string) => {
    const caret = textareaRef.current?.selectionStart ?? val.length;
    const before = val.slice(0, caret);
    const slash = (skills?.length ?? 0) > 0 || sideQuestions ? before.match(SLASH_TRIGGER_RE) : null;
    const hash = slash ? null : before.match(CHANNEL_TRIGGER_RE);
    if (slash) {
      setTrigger({ type: "/", startPos: caret - slash[1].length - 1 });
      setIndex(0);
      return;
    }
    if (hash) {
      setTrigger({ type: "#", startPos: caret - hash[1].length - 1 });
      setIndex(0);
      return;
    }
    const narrow = before.match(MESSAGE_MENTION_TRIGGER_RE);
    if (narrow) {
      deadEndRef.current = null;
      setTrigger({ type: "@", startPos: caret - narrow[0].length, session: narrow[1].toLowerCase() });
      setIndex(0);
      return;
    }
    const at = before.match(MENTION_TRIGGER_RE);
    const startPos = at ? caret - at[0].length : -1;
    const dead = deadEndRef.current;
    if (at && dead && dead.startPos === startPos && (at[1] || "").trim().length > dead.len) {
      // Still extending a mention that already settled on nothing.
      setTrigger(null);
    } else if (at) {
      deadEndRef.current = null;
      setTrigger({ type: "@", startPos });
      setIndex(0);
      queryMentions(at[1] || "");
    } else {
      // No active @-mention: don't rebuild the mention index. Building it
      // sorts and maps every session, task, doc and plan, and it only matters
      // once the dropdown is open.
      setTrigger(null);
    }
  }, [skills, sideQuestions, queryMentions, textareaRef]);

  const apply = useCallback((item: AcItem) => {
    if (!trigger) return;
    const text = messageRef.current;
    const before = text.slice(0, trigger.startPos);
    const caret = textareaRef.current?.selectionStart ?? text.length;
    // A slash command replaces its whole token, so picking one with the
    // caret mid-word leaves no stray tail behind.
    const after = trigger.type === "/"
      ? text.slice(trigger.startPos + 1).replace(SLASH_QUERY_RE, "").replace(/^ /, "")
      : text.slice(caret);

    let inserted: string;
    if (trigger.session && item.type === "message" && item.id) {
      // One message: its short reference, the form `cast read` opens.
      inserted = `${trigger.session}#${item.id} `;
    } else if (trigger.type === "/") {
      inserted = `/${item.label} `;
    } else if (trigger.type === "#") {
      inserted = `#${item.label} `;
    } else if (chatMentionMode && (item.type === "person" || item.type === "role") && item.handle) {
      // The handle the server resolves, at the @ the user typed. The ref form
      // (`@[Name id]`) is the session vocabulary; for people in chat it only
      // notified when the label happened to contain the handle, and the
      // anchor's label never did, which is how "@[Anchor] hi" woke nothing.
      // A role is the same shape: `@growth` wakes it, `@[Growth or-3]` is prose.
      inserted = `@${item.handle} `;
    } else if (chatMentionMode && item.type === "session" && item.shortId) {
      // Only the bare 7-char short id resolves to a session in chat.
      inserted = `@${item.shortId} `;
    } else if (item.type === "file" || item.type === "skill") {
      inserted = `@${item.label} `;
    } else {
      // A session that wears a character or a role is named as that person:
      // the reference reads "@[Ember jx7abcd]" and renders as its face and
      // name (session-characters.md S3). A plain session keeps its title.
      const persona = item.type === "session" && item.identity
        ? identityLine(item.identity, item.label, identityPrefsNow()).name
        : null;
      const refTitle = persona ?? item.label;
      const truncTitle = refTitle.length > 30 ? refTitle.slice(0, 30) + "..." : refTitle;
      const id = item.shortId || (item.type === "doc" ? `doc:${item.id}` : "");
      inserted = `${id ? `@[${truncTitle} ${id}]` : `@[${truncTitle}]`} `;
    }

    setMessage(before + inserted + after);
    const cursor = before.length + inserted.length;
    setTimeout(() => {
      if (textareaRef.current) textareaRef.current.selectionStart = textareaRef.current.selectionEnd = cursor;
    }, 0);
    setTrigger(null);
    setIndex(0);
    textareaRef.current?.focus();
  }, [trigger, chatMentionMode, setMessage, textareaRef]);

  const close = useCallback(() => setTrigger(null), []);

  /** Narrow the @ list from a session row to that session's messages: the
   *  typed mention becomes `@<short id>#`, which onTextChange reads. */
  const narrow = useCallback((item: AcItem) => {
    if (!trigger || trigger.type !== "@" || trigger.session || item.type !== "session" || !item.shortId) return false;
    const text = messageRef.current;
    const caret = textareaRef.current?.selectionStart ?? text.length;
    const short = item.shortId.toLowerCase();
    const head = `${text.slice(0, trigger.startPos)}@${short}#`;
    setMessage(head + text.slice(caret));
    setTimeout(() => {
      if (textareaRef.current) textareaRef.current.selectionStart = textareaRef.current.selectionEnd = head.length;
    }, 0);
    setTrigger({ type: "@", startPos: trigger.startPos, session: short });
    setIndex(0);
    return true;
  }, [trigger, setMessage, textareaRef]);
  const canNarrow = !!trigger && trigger.type === "@" && !trigger.session && !chatMentionMode;

  /** The picker's keys while it is open. True when the key was the picker's. */
  const onKeyDown = (e: React.KeyboardEvent): boolean => {
    if (!trigger || items.length === 0) return false;
    if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(i + 1, items.length - 1)); return true; }
    if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); return true; }
    if (e.key === "ArrowRight" && canNarrow && narrow(items[selected])) { e.preventDefault(); return true; }
    if ((e.key === "Tab" && !e.shiftKey) || e.key === "Enter") { e.preventDefault(); apply(items[selected]); return true; }
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setTrigger(null); return true; }
    return false;
  };

  // A narrowed list stays open while its session's messages load, and says so when it has none.
  const narrowLoading = !!trigger?.session && !narrowedMessages?.length && !!narrowedId;
  const open = !!trigger && (items.length > 0 || !!trigger.session || (trigger.type === "@" && serverLoading && !query.includes(" ")));
  const chatKey = open ? parseChatDraftKey(conversationId) : null;
  const menu = open && box ? createPortal(
    <div className="fixed z-[10050]" style={{ left: box.left, width: box.width, bottom: box.bottom }}>
      <MentionMenu
        style={{ maxHeight: box.maxHeight }}
        items={items}
        selectedIndex={selected}
        onHover={setIndex}
        onPick={(i) => apply(items[i])}
        onNarrow={canNarrow ? (i) => { narrow(items[i]); } : undefined}
        query={query}
        loading={trigger!.session ? narrowLoading : trigger!.type === "@" && serverLoading}
        heading={trigger!.type === "/" ? "Commands" : trigger!.session ? `Messages in ${trigger!.session}` : undefined}
        contextTitle={chatKey ? (chatKey.threadRootId ? "In this thread" : "In this channel") : "In this conversation"}
      />
    </div>,
    document.body,
  ) : null;

  return { trigger, items, query, onTextChange, onKeyDown, apply, close, menu, mentionQuery };
}
