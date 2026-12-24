import { Fragment, memo, useCallback, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Captions, ExternalLink, Sparkles, UserPlus } from "lucide-react";
import { useMutation } from "convex/react";
import { toast } from "sonner";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import {
  callAnchorKey,
  callPathRef,
  hasVoiceSpeakers,
  huddleSummaryFallback,
  humanizeConvexError,
  isMeetRoomKey,
  isRecRoomKey,
  NO_TRANSCRIPT,
  recordedWordsLine,
  sessionRoomConversationId,
  type CallAnchor,
} from "@codecast/shared/contracts";
import type { CallNotes } from "@codecast/shared/contracts/callNotes";
import { useInboxStore, useMyUserId } from "../../store/inboxStore";
import { OWN_ROUTE_HELD, ownRouteHeldFrom } from "../../lib/calls/ownRoute";
import { navigateMainWindow } from "../../lib/desktop";
import { settleComposerAttachments } from "../../lib/draftImages";
import { getRoom, startTranscribing } from "../../lib/calls/callManager";
import { getScribeStatus, subscribeScribe } from "../../lib/calls/transcription";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { scrollIntoContainer } from "../../lib/scrollWithin";
import { useRoomTranscribeOff } from "../../hooks/useRoomTranscribeOff";
import { useConversationFileDrop } from "../../hooks/useConversationFileDrop";
import { AgentTypeIcon } from "../AgentTypeIcon";
import { MessageInput } from "../MessageInput";
import { ComposerAttachButton } from "../chat/ComposerAttachButton";
import type { ChatAttachment } from "../../store/chatSlice";
import { LivePulseDot } from "../SessionActivityLine";
import { prefersReducedMotion } from "../../hooks/useBottomAnchoredList";
import { FeedChip } from "./FeedChip";
import { SessionFace } from "../identity";
import { TranscribeSwitch } from "./TranscribePanel";
import { TranscriptTurnList } from "./TranscriptTurns";
import { ThreadFindField } from "./ThreadFind";
import { passageHits, useThreadFind } from "../../hooks/useThreadFind";
import { usePaneShortcutAction } from "../../shortcuts/ShortcutProvider";
import { ChatLine, EventLine, PassageBlock, RecapCard, type LocalRow, type RoomThreadSelection } from "./RoomThreadRows";
import { useAddToCall, useAgentsInRoom, useRemoveLiveFeed } from "./useCallFeed";
import { useScribe, type ScribeLive } from "./useScribe";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { teamHasFeature } from "../../lib/teamFeatures";
import {
  HEARS,
  buildPassages,
  clip,
  callThreadRows,
  mergeTimeline,
  ofCallThread,
  type Passage,
  type ThreadRow,
  type TimelineItem,
  type TranscriptSegment,
} from "./roomThreadModel";
import "../chat/chat.css";
import "./roomThread.css";
import { CallTasks, makeCallTask, useCallTasks } from "./CallTasks";
import { EarlierCalls } from "./EarlierCalls";
import { taskForItem } from "../../lib/calls/followThrough";
import { AgentFaceToggle, DensityControl, WorkingDots, type Density } from "./RoomThreadControls";

// THE HUDDLE HAS ONE THREAD. Everything that happens in a room lands here in
// time order: what people SAID (the transcript, folded into passages so it
// never buries the rest), what people TYPED (chat lines, with images), what
// an AGENT answered (its reply rows), and who came and went (an agent added
// or removed, transcription switched on or off).
//
// One component, two places. The call stage renders it in a rail while the
// huddle runs; the call page renders it as the main column, live or after
// the fact. The parent owns the reads: `call` is transcripts.webGetCall
// (segments, summary, routes, status) and `rows` is callChat.list, so the
// stage can count unread lines from the same subscription and the call page
// can select turns by the same indices this thread renders. The thread
// itself only writes (post a line, add or remove a feed).
//
// Spoken and typed read apart at a glance without tabs: a passage is a quiet
// block behind a thin rule in dimmer, smaller text; a typed line is the chat
// row (avatar, name, time); an agent's line keeps its violet icon, the link
// to its session and a markdown body. The newest passage stays open while
// the call is live and follows the words, so it does the captions' job.

export type { RoomThreadSelection } from "./RoomThreadRows";
export { SegmentedRadio } from "./RoomThreadControls";

export type RoomThreadRoute = { kind: string; target: string; mode: string; added_by: string; face?: boolean; role?: string };

/** What the thread reads of transcripts.webGetCall. */
export type RoomThreadCall = {
  _id: string;
  /** cl-N: what the thread's copied links name the call by (callPathRef). */
  short_id?: string | null;
  status: string;
  started_at: number;
  ended_at?: number | null;
  segments: TranscriptSegment[];
  summary: string | null;
  action_items: string[];
  summary_status?: string | null;
  transcribe_status?: string | null;
  transcribe_error?: string | null;
  last_seq?: number;
  notes?: CallNotes | null;
  notes_status?: string | null;
  routes: RoomThreadRoute[];
  team_id?: string;
};

type Surface = "stage" | "page";

const DENSITY_KEY = (surface: Surface) => `codecast.roomThread.words.${surface}`;

function readDensity(surface: Surface): Density {
  try {
    const v = window.localStorage.getItem(DENSITY_KEY(surface));
    if (v === "folded" || v === "full" || v === "hidden") return v;
  } catch {
    /* no storage: the default below */
  }
  return surface === "page" ? "full" : "folded";
}

function echoKey(text: string, attachments?: { storage_id: string }[] | null): string {
  return `${text}\0${(attachments ?? []).map((a) => a.storage_id).join(",")}`;
}

// Memoized: the stage and the call page redraw for their own state, and the
// thread redraws only when what it is handed changes.
export const RoomThread = memo(function RoomThread({
  roomKey,
  call,
  rows,
  liveTranscriptId,
  surface,
  seated,
  panel,
  selection,
  sinceAt,
  people,
  focus: linkedFocus,
  onOpenedSession,
  className,
}: {
  roomKey: string;
  /** transcripts.webGetCall for this room's transcript: undefined while it loads, null when there is none. */
  call: RoomThreadCall | null | undefined;
  /** callChat.list for this room, read by the parent. */
  rows: ThreadRow[] | null | undefined;
  /** The transcript a feed attaches to, while one is live. */
  liveTranscriptId: string | null;
  surface: Surface;
  /** The viewer is connected in this room: the transcription switch and the transcribe button work. */
  seated: boolean;
  /** The desktop call window: links to a session open in the main window. */
  panel?: boolean;
  selection?: RoomThreadSelection;
  /** When the viewer joined this huddle; the dividers' anchor before any transcript. */
  sinceAt?: number;
  /** Who is seated now (the stage): the earlier calls listed above the thread are these people's. */
  people?: ReadonlyArray<{ id: string; name?: string }>;
  /** A link landed on a place in this call: it opens, scrolls into view and flashes. */
  focus?: CallAnchor | null;
  /** The stage covers the app, so a session opened from its thread would
   *  open out of sight: the stage shrinks when one opens. */
  onOpenedSession?: () => void;
  className?: string;
}) {
  const recording = isRecRoomKey(roomKey);
  const ended = !!call && call.status !== "live";
  // The tasks pulled from this call, and the one each action item became.
  const callTasks = useCallTasks(call);
  const post = useMutation(api.callChat.post);
  const [pending, setPending] = useState<Array<{ key: string; text: string; attachments: ChatAttachment[]; at: number }>>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Follow the tail while the call is live (the newest words are the point);
  // an ended call opens at the top, where the recap is. The stage only shows
  // the rail during a live huddle, so it always starts at the bottom, even
  // before the first word is transcribed.
  const stuckRef = useRef(surface === "stage" || (!!call && call.status === "live"));
  useWatchEffect(() => {
    // A rail that watched transcription start follows the new passage.
    if (liveTranscriptId) stuckRef.current = true;
  }, [liveTranscriptId]);
  // Images land anywhere on the thread; the composer's strip is where they
  // go (MessageInput installs the handler on dropFilesRef).
  const {
    dropFilesRef,
    isDragging: dragging,
    handleDragEnter: onDragEnter,
    handleDragOver: onDragOver,
    handleDragLeave: onDragLeave,
    handleDrop: onDrop,
  } = useConversationFileDrop();
  const idPrefix = useId();
  const draftKey = `huddle:${roomKey}`;
  const mentionTeamId = useInboxStore((s: any) => s.clientState?.ui?.active_team_id as string | undefined);
  const myUserId = useMyUserId();
  // The room's opt-out (liveRooms): "off" because somebody switched it off
  // reads differently from "nobody has started yet".
  const switchedOff = useRoomTranscribeOff(roomKey);
  // The huddle's record stays live through a switch to off (off is a gap in
  // it), so words are flowing only while the record is live and the room has
  // not opted out.
  const transcribing = !!liveTranscriptId && !switchedOff;
  const scribeError = useSyncExternalStore(subscribeScribe, () => getScribeStatus().error, () => null);
  // The viewer's own mute (callManager writes it) and the room's: every
  // seat muted means nobody can say anything for the scribe to hear.
  const muted = useInboxStore((s: any) => s.call?.roomKey === roomKey && !!s.call?.muted);
  const seats = useInboxStore((s: any) => ((s.callOccupancy?.[roomKey] ?? []) as any[]).length);
  const allMuted = useInboxStore((s: any) => {
    const r = (s.callOccupancy?.[roomKey] ?? []) as any[];
    return r.length > 0 && r.every((m) => m.muted);
  });

  const [storedDensity, setDensityState] = useState<Density>(() => readDensity(surface));
  // A recording is only spoken words and has no density control, so the
  // page's stored choice never applies to it: "hidden" would blank the page
  // and "folded" would leave every passage a preview with no way to unfold.
  const density: Density = recording ? "full" : storedDensity;
  const [overrides, setOverrides] = useState<Record<number, boolean>>({});
  const setDensity = (d: Density) => {
    setDensityState(d);
    setOverrides({});
    try {
      window.localStorage.setItem(DENSITY_KEY(surface), d);
    } catch {
      /* the choice lasts the session */
    }
  };

  const chatRows = useMemo<LocalRow[]>(() => {
    const server: ThreadRow[] = recording ? [] : rows ?? [];
    // A pending row retires once the server echoes a row of mine with the
    // same text and the same attached storage ids (image-only lines have
    // empty text, so text alone would retire the wrong row).
    const echoed = new Set(server.filter((r) => r.mine && !r.event).map((r) => echoKey(r.text, r.attachments)));
    const stillPending = pending.filter((p) => !echoed.has(echoKey(p.text, p.attachments)));
    return [
      ...server,
      ...stillPending.map<LocalRow>((p) => ({
        _id: p.key,
        user_id: myUserId ?? "",
        user_name: "you",
        user_image: undefined,
        text: p.text,
        attachments: p.attachments,
        at: p.at,
        mine: true,
        pending: true,
        agent: null,
      })),
    ];
  }, [rows, pending, recording, myUserId]);

  const segments = call?.segments;
  // Only rows the server has echoed split passages: the call page builds its
  // flat turn list from the same server rows, and a pending row's client
  // clock would move the indices under a selection until the echo landed.
  const breakAts = useMemo(() => chatRows.filter((r) => !r.pending).map((r) => r.at), [chatRows]);
  // A voice note whose lines carry voice keys reads as turns by speaker.
  const voices = recording && hasVoiceSpeakers(segments);
  const passages = useMemo(() => buildPassages(segments ?? [], breakAts, { recording: recording && !voices }), [segments, breakAts, recording, voices]);
  // Find (the page's header field, Cmd/Ctrl+F): the passages holding a match
  // open and show whatever the words control says, and the hook below
  // highlights and steps through the matches in the rendered thread.
  const [findQuery, setFindQuery] = useState("");
  const findInputRef = useRef<HTMLInputElement>(null);
  const hits = useMemo(() => passageHits(passages, findQuery), [passages, findQuery]);
  const find = useThreadFind(scrollRef, findQuery, () => {
    stuckRef.current = false;
  });
  const canFind = surface === "page";
  usePaneShortcutAction("call.find", () => {
    const input = findInputRef.current;
    if (!canFind || !input || !input.isConnected) return false;
    input.focus();
    input.select();
    return true;
  });
  // The huddle this thread shows: its record, kept while mounted so the rows
  // just written stay this huddle's while the stage reloads the call.
  const lastCallRef = useRef<{ id: string; at: number } | undefined>(undefined);
  if (call) lastCallRef.current = { id: String(call._id), at: call.started_at };
  const callId = lastCallRef.current?.id;
  const anchorAt = lastCallRef.current?.at;
  const sinceAnchor = anchorAt ?? sinceAt;
  const endedAt = call?.ended_at ?? undefined;
  const ofThisCall = (r: LocalRow) => ofCallThread(r, { callId, anchorAt, sinceAt, endedAt });
  // The thread is this huddle's alone (callThreadRows says why). Earlier
  // calls are reached as calls, one row each, matched on the people
  // (EarlierCalls).
  const visibleRows = useMemo(
    () => callThreadRows(chatRows, { callId, anchorAt, sinceAt, endedAt }),
    [chatRows, callId, anchorAt, sinceAt, endedAt],
  );
  const timeline = useMemo(() => mergeTimeline(passages, visibleRows), [passages, visibleRows]);

  const routes = call?.routes ?? [];
  // After the call the routes are history: the chips still say who was in
  // the room (roster), but nobody hears a line typed now and nobody is
  // working on it (agents).
  // The call's Scribe goes by its job's name everywhere in the thread.
  const scribeTarget = routes.find((r) => r.role === "scribe")?.target;
  const inRoom = useAgentsInRoom(routes);
  const roster = useMemo(() => (scribeTarget ? inRoom.map((a) => (a.target === scribeTarget ? { ...a, name: "Scribe" } : a)) : inRoom), [inRoom, scribeTarget]);
  const agents = transcribing ? roster : [];
  // Scribe works the board out of sight and never answers here: its chip
  // carries its dots, and the thread's tail waits only on agents that reply.
  const working = agents.filter((a) => a.working && a.target !== scribeTarget);
  const ownRoomId = sessionRoomConversationId(roomKey);
  // A session's own room has an agent before anyone adds one: the server
  // routes the session in the moment transcription starts (transcripts.ts
  // withDefaultRoutes). Its name is read here for the empty card, so the
  // card can promise who answers. Until the session row lands the name is
  // "new agent", which is nobody: the card says "this session's agent".
  const ownAgent = useAgentsInRoom(ownRoomId && routes.length === 0 ? [{ kind: "session", target: ownRoomId, added_by: "" }] : [])[0];
  const ownName = ownAgent?.row ? ownAgent.name : "this session's agent";
  // In an own room the empty card's button adds a second agent beside the
  // room's own; the words say so.
  const addLabel = ownRoomId ? "Add another agent" : "Add an agent";
  const addTitle = "Ring a teammate in, or bring in a role or an agent that hears the room";

  // The header's button and the empty card's open the call's one add list
  // (AddPeople.tsx): teammates, roles and agents.
  // The list offers the call's Scribe first while it is absent, as the call
  // controls' Add does (AddPeople): from a seat in the live huddle only.
  const scribeLive = useQueryNoThrow(api.transcripts.getLive, seated && liveTranscriptId ? { room_key: roomKey, tail: 1 } : "skip").data as ScribeLive;
  const scribe = useScribe(seated ? roomKey : null, scribeLive);
  // A removal pressed here takes Scribe's chip off at once (huddleSlice's
  // press), as useScribe shows it gone everywhere else in this window.
  const scribeLeaving = useInboxStore((st) => st.scribePresses[roomKey] === "remove");
  const { open: openAddAgent, adding } = useAddToCall({ roomKey, liveTranscriptId, routes, teamId: call?.team_id, scribe: seated && scribeLive ? scribe : undefined });
  const removeFeed = useRemoveLiveFeed(liveTranscriptId);
  const facesOn = useInboxStore((st) => teamHasFeature(st.teams, call?.team_id, "agent_faces"));
  // What an agent did is in the past once the call ended or nothing is live
  // (the stage after the switch went off): "was in the room", and none of
  // the present tense promise about what it does here.
  const past = ended || !transcribing;
  // The explanation of what an agent does is said once per call, on the
  // first agent event of this call; the later ones just say who came.
  // The recording runs this thread says were deleted, with the stretch each
  // had filmed: their start and stop lines read as gone, at that stretch's
  // edges (the times the delete's own line names).
  const deletedRuns = useMemo(
    () =>
      new Map(
        chatRows.flatMap((r) =>
          r.event === "record_deleted" && r.event_run_id ? [[r.event_run_id, r.event_span ?? null] as const] : [],
        ),
      ),
    [chatRows],
  );
  const explainEventId = past ? undefined : chatRows.find((r) => r.event === "agent_joined" && ofThisCall(r))?._id;
  // No room means the server has not let this client into the huddle yet
  // (or refused it), so nothing can be started; a refusal past that point
  // is most often another scribe, but the server does not say which.
  const transcribeAlone = () => {
    if (!getRoom()) return void toast.error("Not connected to the huddle yet. Try again in a moment.");
    void startTranscribing(roomKey).then((ok) => {
      if (!ok) toast.error("Could not start transcribing. Somebody else may be transcribing already.");
    });
  };

  // Adding is allowed while a live feed could attach: on the stage whenever
  // the huddle runs (adding starts transcription when nobody is scribing),
  // on the page only while the call is live. A recording has no room to add
  // anyone to, and an ended call has nothing to attach to.
  const canAdd = !recording && !ended && (surface === "stage" || transcribing);
  const canRemove = transcribing;
  // The room's own session route, when only that session's owner may take it off.
  const heldRoute = useInboxStore((st) => ownRouteHeldFrom(st, roomKey));

  // Follow the tail while the reader is at the bottom; a reader who scrolled
  // up to quote something keeps their place, and a count of what landed
  // below the fold meanwhile shows on a pill (team chat's), so a new line
  // never arrives in silence.
  const [behind, setBehind] = useState(0);
  const lastLenRef = useRef(timeline.length);
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stuckRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (stuckRef.current) setBehind((b) => (b ? 0 : b));
  };
  const scrollToEnd = (el: HTMLDivElement, smooth: boolean) => {
    // Smooth over a short distance, a jump over a long one: a stuck reader
    // never watches a long animated scroll, and a smooth scroll never
    // crosses the 160px line that onScroll reads as "scrolled away".
    const delta = el.scrollHeight - el.clientHeight - el.scrollTop;
    const behavior = smooth && delta > 0 && delta < 160 && !prefersReducedMotion() ? "smooth" : "auto";
    // The test DOM has no scrollTo.
    if (typeof el.scrollTo === "function") el.scrollTo({ top: el.scrollHeight, behavior });
    else el.scrollTop = el.scrollHeight;
  };
  const lastPassage = passages[passages.length - 1];
  const tailSize = lastPassage?.segments.length ?? 0;
  useWatchEffect(() => {
    const el = scrollRef.current;
    const grew = timeline.length - lastLenRef.current;
    const hadRows = lastLenRef.current > 0;
    lastLenRef.current = timeline.length;
    if (el && stuckRef.current) scrollToEnd(el, true);
    // Only a live room lands lines below a reader who scrolled up; the first
    // load of a call, and the page of an ended one, is history, not news.
    else if (grew > 0 && hadRows && !ended) setBehind((b) => b + grew);
  }, [timeline.length, tailSize, working.length]);
  // A fold that opens or closes changes the list's height over 200ms; a
  // stuck reader stays at the end when it settles.
  const onFoldSettled = (e: React.TransitionEvent) => {
    const el = scrollRef.current;
    if (el && stuckRef.current && e.propertyName === "grid-template-rows") scrollToEnd(el, false);
  };
  const jumpToEnd = () => {
    const el = scrollRef.current;
    if (!el) return;
    stuckRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    setBehind(0);
  };
  // Rows that arrive after the thread mounted rise in; opening the rail does
  // not animate the whole history.
  const mountedAt = useRef(Date.now());

  const send = (body: string, attachments: ChatAttachment[]) => {
    if (!body && attachments.length === 0) return;
    const key = `p:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    setPending((p) => [...p, { key, text: body, attachments, at: Date.now() }]);
    stuckRef.current = true;
    void post({
      room_key: roomKey,
      // The call page writes into the huddle it shows, ended or not.
      ...(surface === "page" && callId ? { transcript_id: callId as Id<"transcripts"> } : {}),
      text: body,
      attachments: attachments.length
        ? attachments.map((a) => ({
            storage_id: a.storage_id as Id<"_storage">,
            mime: a.mime,
            name: a.name,
            width: a.width,
            height: a.height,
          }))
        : undefined,
    }).catch(() => {
      setPending((p) => p.filter((x) => x.key !== key));
    });
  };

  // Stable, so the memoized rows that take it do not redraw with the thread.
  const openSession = useCallback(
    (id: string) => {
      if (panel) return void navigateMainWindow(`/conversation/${id}`);
      useInboxStore.getState().openSidePanel(id);
      onOpenedSession?.();
    },
    [panel, onOpenedSession],
  );

  // A meeting on another platform is talked in where it happens: its chat
  // reaches this thread through the bot, and nothing typed here could reach it.
  const composer = !recording && !isMeetRoomKey(roomKey);
  // The stage's box holds about 27 characters a line at the 272px rail (less
  // in a monospace theme), and a placeholder that wraps looks like a two line
  // draft: the promise that an agent hears a typed line is kept short there,
  // with a short name. The page has room to say "the room" and name the agent.
  const placeholder =
    surface === "stage"
      ? agents.length === 1
        ? `Message · ${clip(agents[0].name, 12)} hears you`
        : agents.length > 1
          ? "Message · the agents hear you"
          : "Message the room"
      : agents.length === 1
        ? `Message the room · ${clip(agents[0].name, 22)} hears you`
        : agents.length > 1
          ? "Message the room · the agents hear you"
          : "Message the room";

  const newestIndex = passages.length - 1;
  const activeIndex = selection?.activeIndex ?? null;
  // A passage of one turn has no head to fold under (PassageBlock renders
  // its turn row alone), so it is open in every density but hidden; the
  // folded density folds passages of two or more turns.
  const isOpen = (p: Passage) =>
    hits.has(p.index) ||
    (activeIndex !== null && p.turns.some((t) => t.index === activeIndex)) ||
    ((!recording || voices) && p.turns.length === 1) ||
    (overrides[p.index] ?? (density === "full" || (transcribing && p.index === newestIndex)));
  const toggle = (p: Passage) => {
    const opening = !isOpen(p);
    // Opening history pushes the tail down without a scroll event; a reader
    // who did that is reading, not following.
    if (opening && p.index !== newestIndex) stuckRef.current = false;
    setOverrides((o) => ({ ...o, [p.index]: opening }));
  };
  // One stable function for every passage, reading the latest fold state.
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  const onTogglePassage = useCallback((p: Passage) => toggleRef.current(p), []);

  // A link into the call: open what holds the place (its passages, or the
  // recap through RecapCard's focus), then bring it into view once, and
  // stop following the tail so a live call does not scroll away from it.
  // A clock pressed in the recap lands like a link, without leaving the page.
  const [jumped, setJumped] = useState<{ anchor: CallAnchor; n: number } | null>(null);
  const linkedKey = linkedFocus ? callAnchorKey(linkedFocus) : null;
  const [seenLinked, setSeenLinked] = useState(linkedKey);
  if (seenLinked !== linkedKey) {
    setSeenLinked(linkedKey);
    setJumped(null);
  }
  const focus = jumped?.anchor ?? linkedFocus;
  const focusKey = focus ? `${callAnchorKey(focus)}${jumped ? `#${jumped.n}` : ""}` : null;
  const landedRef = useRef<string | null>(null);
  const focusTurn =
    focus?.kind === "turns"
      ? passages.flatMap((p) => p.turns).find((t) => t.segments.some((sg) => sg.seq >= focus.from_seq && sg.seq <= focus.to_seq))
      : undefined;
  const hasSummary = !!call?.summary;
  const hasTopic = focus?.kind === "topic" && !!call?.notes && focus.index < call.notes.topics.length;
  useWatchEffect(() => {
    if (!focus || !focusKey || landedRef.current === focusKey) return;
    // Passage and turn indices shift when the typed rows land and split
    // passages; land on indices taken after they have.
    if (!recording && rows === undefined) return;
    if (focus.kind === "turns" ? !focusTurn : focus.kind === "topic" ? !hasSummary || !hasTopic : !hasSummary) return;
    landedRef.current = focusKey;
    stuckRef.current = false;
    if (focus.kind === "turns") {
      const held = passages.filter((p) =>
        p.turns.some((t) => t.segments.some((sg) => sg.seq >= focus.from_seq && sg.seq <= focus.to_seq)),
      );
      if (density === "hidden") setDensityState("full");
      setOverrides((o) => ({ ...o, ...Object.fromEntries(held.map((p) => [p.index, true])) }));
    }
    const selector =
      focus.kind === "turns" ? `[data-turn="${focusTurn!.index}"]` : `[data-call-anchor="${callAnchorKey(focus)}"]`;
    const land = (flash: boolean) => {
      const el = scrollRef.current?.querySelector<HTMLElement>(selector);
      if (!el) return;
      // The thread alone: scrollIntoView would move the page it sits in.
      scrollIntoContainer(el, { block: "center" });
      if (flash) {
        el.classList.add("cc-msg-flash");
        setTimeout(() => el.classList.remove("cc-msg-flash"), 1300);
      }
    };
    // After the fold has mounted what it holds. A timer, not a frame: frames
    // stall in a background tab and the link may open in one.
    setTimeout(() => land(true), 60);
    // Nested folds (Summary + Full notes) expand over 200ms when opened from closed.
    if (focus.kind === "topic") setTimeout(() => land(false), 240);
  }, [focusKey, focusTurn, hasSummary, hasTopic, rows === undefined]);

  // Event rows are the room's log, not its content: a room that has only
  // ever seen agents come and go is still empty.
  const empty = passages.length === 0 && visibleRows.every((r) => r.event);
  // The pick on its way shows as a chip until its route lands among the real ones.
  const joining = adding && !("id" in adding && routes.some((r) => r.target === adding.id)) ? adding : null;
  const scribeJoining = !scribeTarget && scribe.status === "joining";
  const showChips = routes.length > 0 || !!joining || scribeJoining;
  // Nothing to fold, open or hide until someone has spoken.
  const showDensity = !recording && passages.length > 0;
  const showSwitch = seated && !recording;
  const showFind = canFind && (passages.length > 0 || visibleRows.some((r) => !r.event));
  const showHead = showChips || canAdd || showDensity || showSwitch || showFind;
  // Only the density control: no band, no rule, it sits with the recap row.
  const quietHead = showHead && !showChips && !canAdd && !showSwitch;
  // The empty card leads while nobody is in the room; the header's own Add
  // button would be the same call twice, so it steps aside for the card.
  const emptyCard = empty && !recording && !ended && agents.length === 0;
  // The pinned line is about the silence since transcription started, not
  // about the room's history: a typed line from earlier does not say the
  // room is being listened to now.
  const listening = transcribing && !recording && passages.length === 0 && density !== "hidden" && agents.length > 0;
  // A muted room says nothing, so "listening" alone reads as a broken scribe
  // to somebody whose mic is off. The words name the silence; the switch
  // stays green, because transcription is on.
  const soloMuted = muted && seats <= 1;
  const listeningText =
    scribeError ??
    (soloMuted
      ? "Listening, but your mic is muted."
      : allMuted
        ? "Listening, but everyone is muted."
        : "Listening. Words show up here.");
  const listeningShort = scribeError ?? (soloMuted ? "Your mic is muted" : allMuted ? "Everyone is muted" : "No transcript yet");
  const wordsLine = ended && !recording && call ? recordedWordsLine(call) : null;
  const spokenHidden = density === "hidden" && passages.length > 0;

  return (
    <div
      className={`rt flex min-h-0 flex-col ${className ?? ""}`}
      data-surface={surface}
      onDragEnter={composer ? onDragEnter : undefined}
      onDragLeave={composer ? onDragLeave : undefined}
      onDragOver={composer ? onDragOver : undefined}
      onDrop={composer ? onDrop : undefined}
    >
      {dragging && (
        <div className="ch-drop-overlay" aria-hidden="true">
          <div className="ch-drop-card">Drop images to attach</div>
        </div>
      )}

      {/* The header: who is in the thread, the way to add an agent, how
          much of the spoken words to show, and the transcription switch.
          Nothing to show, no band. */}
      {showHead && (
        <div className={`rt-head${quietHead ? " rt-head-quiet" : ""}`}>
          {routes.map((r) => {
            const agent = r.kind === "session" ? roster.find((a) => a.target === r.target) : null;
            // The call's Scribe never has a face (transcriptsScribe seats it with none).
            const isScribe = r.role === "scribe";
            if (isScribe && scribeLeaving) return null;
            return (
              <span
                key={`${r.kind}:${r.target}`}
                className="rt-chip"
                title={agent ? `An agent in the room: it ${HEARS}. The arrow opens its session.` : undefined}
              >
                <FeedChip
                  route={r}
                  label={agent?.name}
                  removable={canRemove}
                  removeBlocked={r.kind === "session" && r.target === heldRoute ? OWN_ROUTE_HELD : null}
                  onRemove={() =>
                    // Scribe leaves through its own store action from a seat (one way out,
                    // shown at once); any other agent, or a reader outside the call, through the route.
                    isScribe && scribe.present
                      ? scribe.remove()
                      : void removeFeed(r.kind, r.target).catch((e) => toast.error(humanizeConvexError(e, "Could not take it out of the call")))
                  }
                />
                {agent?.working && transcribing && (
                  <WorkingDots className="text-sol-violet" title={`${agent.name} is working`} />
                )}
                {agent && !isScribe && transcribing && facesOn && liveTranscriptId && (
                  <AgentFaceToggle
                    on={r.face !== false}
                    name={agent.name}
                    onChange={(face) =>
                      void useInboxStore.getState().setCallAgentFace(liveTranscriptId, r.target, face).catch((e) =>
                        toast.error(humanizeConvexError(e, "Could not change the video avatar")),
                      )
                    }
                  />
                )}
                {agent && (
                  <button
                    type="button"
                    onClick={() => openSession(agent.id)}
                    className="rounded p-1 text-sol-text-dim transition-colors hover:text-sol-text"
                    title="Open the agent's session"
                    aria-label="Open the agent's session"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </button>
                )}
              </span>
            );
          })}
          {/* Scribe on its way (claimed, not yet seated): joining like any agent. */}
          {scribeJoining && (
            <span className="rt-chip" title="Joining the room">
              {/* Taking it out before it seats gives its claim back (useScribe.remove). */}
              <FeedChip route={{ kind: "session", target: "", mode: "live" }} label="Scribe" removable={canRemove} onRemove={scribe.remove} />
              <WorkingDots className="text-sol-violet" title="Scribe is joining" />
            </span>
          )}
          {joining && (
            <span className="rt-chip" title="Joining the room">
              <FeedChip
                route={{ kind: joining.kind === "new-session" ? "session" : joining.kind, target: "", mode: "live" }}
                label={joining.kind === "new-session" ? "new agent" : "label" in joining ? joining.label : undefined}
                removable={false}
                onRemove={() => {}}
              />
              <WorkingDots
                className="text-sol-violet"
                title={joining.kind === "new-session" ? "Starting the agent's session" : "Joining the room"}
              />
            </span>
          )}
          {canAdd && !emptyCard && (
            <button
              type="button"
              onClick={openAddAgent}
              className="rt-add"
              disabled={!!adding}
              title={adding ? "An agent is joining the room" : addTitle}
            >
              <UserPlus className="h-3 w-3" />
              <span className="rt-add-word">{surface === "stage" ? "Add" : "Add to the call"}</span>
            </button>
          )}
          <span className="rt-head-right">
            {/* On the stage the listening line is the first member of the
                controls' group and truncates in whatever room the chips
                leave. The switch beside it already pulses and says "on", so
                the line only says what is missing; the title has the long form. */}
            {listening && surface === "stage" && (
              <span className="rt-listening rt-head-listening" title={listeningText}>
                <span className="truncate">{listeningShort}</span>
              </span>
            )}
            {showFind && (
              <ThreadFindField
                query={findQuery}
                onQuery={setFindQuery}
                count={find.count}
                current={find.current}
                step={find.step}
                inputRef={findInputRef}
              />
            )}
            {showDensity && <DensityControl value={density} onChange={setDensity} />}
            {showSwitch && <TranscribeSwitch live={transcribing} />}
          </span>
        </div>
      )}

      {/* The room is being transcribed and nothing has been said yet: one
          status line pinned under the header, not a row in the timeline. The
          empty card below already says it when nobody is in the room. */}
      {listening && surface !== "stage" && (
        <p className="rt-note rt-listening">
          <LivePulseDot className="h-1.5 w-1.5" />
          {listeningText}
        </p>
      )}

      {/* What people said is content; the stage around this thread is chrome
          and turns selection off, so the list turns it back on. */}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        onTransitionEnd={onFoldSettled}
        className="rt-list min-h-0 flex-1 select-text overflow-y-auto"
      >
        {people && (
          <EarlierCalls people={people} exclude={callId} before={sinceAnchor} panel={panel} onOpen={onOpenedSession} />
        )}
        {call?.summary ? (
          <RecapCard
            summary={call.summary}
            items={call.action_items ?? []}
            live={!ended}
            callId={callPathRef(call)}
            focus={focus && focus.kind !== "turns" ? focusKey : null}
            taskFor={surface === "page" ? (item) => taskForItem(item, callTasks) : undefined}
            onMakeTask={surface === "page" ? (item) => makeCallTask(call, item) : undefined}
            notes={call.notes ?? null}
            notesStatus={call.notes_status}
            segments={call.segments}
            onJump={(from_seq, to_seq) => setJumped((j) => ({ anchor: { kind: "turns", from_seq, to_seq }, n: (j?.n ?? 0) + 1 }))}
          />
        ) : ended && !recording && passages.length > 0 ? (
          // A call with no spoken words has nothing a summary would cover:
          // the empty one says "No transcript." below, and one with only
          // typed lines needs no note over them.
          <p className="rt-note">
            {huddleSummaryFallback(call.summary_status)}
          </p>
        ) : null}

        {/* Lines are here and more should be: still being read, or lost. */}
        {wordsLine && !empty && <p className="rt-note" title={call?.transcribe_error ?? undefined}>{wordsLine}</p>}

        {/* The tasks pulled from the call, under its recap on the page. */}
        {surface === "page" && call && (call.summary || callTasks.length > 0) && <CallTasks call={call} tasks={callTasks} />}

        {/* How selecting works: one quiet line after the recap, before the
            first turn it explains, and only while a turn is open to click. */}
        {selection?.hint && density !== "hidden" && passages.some(isOpen) && <p className="rt-hint">{selection.hint}</p>}

        {spokenHidden && (
          <p className="rt-note">
            Spoken words hidden · {passages.length} passage{passages.length === 1 ? "" : "s"}{" "}
            <button type="button" className="rt-note-btn" onClick={() => setDensity("full")} title="Show every spoken word">
              show them
            </button>
          </p>
        )}

        {empty &&
          (recording ? (
            <p className="rt-note">
              {transcribing
                ? "Listening. The transcript appears as people speak. Your microphone hears the room."
                : "Nothing was transcribed."}
            </p>
          ) : ended ? (
            <p className="rt-note" title={call?.transcribe_error ?? undefined}>{wordsLine ?? NO_TRANSCRIPT}</p>
          ) : !emptyCard ? null : ownRoomId && !transcribing ? (
            // A session's own room: its agent joins the moment transcription
            // starts, so transcribing is the first act and adding is for a
            // second agent.
            <div className="rt-empty">
              <p>
                Switch transcription on and {ownName} {HEARS}.
              </p>
              <div className="rt-empty-actions">
                {seated && (
                  <button
                    type="button"
                    onClick={transcribeAlone}
                    className="rt-btn rt-btn-violet"
                    title={`Start transcribing: ${ownName} joins the room and answers here`}
                  >
                    <Captions className="h-3.5 w-3.5" />
                    Transcribe
                  </button>
                )}
                {canAdd && (
                  <button
                    type="button"
                    onClick={openAddAgent}
                    className="rt-btn rt-btn-green"
                    disabled={!!adding}
                    title={adding ? "An agent is joining the room" : addTitle}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    Add another agent
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="rt-empty">
              <p>
                {switchedOff
                  ? "Transcription is off for this huddle. Add an agent, or switch it back on, and what people say shows up here."
                  : transcribing
                    ? `Listening. What people say shows up here. Add an agent and it ${HEARS}.`
                    : `Add an agent to the room. It ${HEARS}.`}
              </p>
              <div className="rt-empty-actions">
                {canAdd && (
                  <button
                    type="button"
                    onClick={openAddAgent}
                    className="rt-btn rt-btn-violet"
                    disabled={!!adding}
                    title={adding ? "An agent is joining the room" : addTitle}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    {addLabel}
                  </button>
                )}
                {!transcribing && seated && (
                  <button type="button" onClick={transcribeAlone} className="rt-btn rt-btn-green" title="Transcribe the huddle with no agent: what people say shows up in this thread">
                    <Captions className="h-3.5 w-3.5" />
                    Transcribe without one
                  </button>
                )}
              </div>
            </div>
          ))}

        {recording && passages.length === 1 ? (
          // One short run of one microphone: the lines themselves, no fold
          // head over a single passage.
          <div className="rt-passage-body">
            <TranscriptTurnList
              turns={passages[0].turns}
              isSelected={selection?.isSelected}
              onTurnClick={selection?.onTurnClick}
              onTurnHold={selection?.onTurnHold}
              compact={!voices}
              activeIndex={activeIndex}
              activeSeq={selection?.activeSeq}
              filmed={selection?.filmed}
              callId={call ? callPathRef(call) : undefined}
            />
          </div>
        ) : (
          timeline.map((item, i) => {
            const hidden = item.kind === "passage" && density === "hidden" && !hits.has(item.index);
            if (hidden) return null;
            let node: React.ReactNode = null;
            if (item.kind === "passage") {
              node = (
                <PassageBlock
                  passage={item}
                  idPrefix={idPrefix}
                  open={isOpen(item)}
                  live={transcribing && item.index === newestIndex}
                  fresh={item.at > mountedAt.current}
                  recording={recording}
                  voices={voices}
                  dayOf={anchorAt}
                  onToggle={onTogglePassage}
                  selection={selection}
                  callId={call ? callPathRef(call) : undefined}
                />
              );
            } else if (item.kind === "event") {
              node = (
                <EventLine
                  row={item.row}
                  me={myUserId}
                  ownRoomId={ownRoomId}
                  ended={past}
                  explain={item.row._id === explainEventId}
                  fresh={item.at > mountedAt.current}
                  dayOf={anchorAt}
                  onOpen={openSession}
                  momentAt={selection?.momentAt}
                  deletedRuns={deletedRuns}
                />
              );
            } else {
              const prev = timeline[i - 1];
              const m = item.row as LocalRow;
              const sameAuthor =
                !!prev &&
                prev.kind === "chat" &&
                prev.row.user_name === m.user_name &&
                !!prev.row.agent === !!m.agent &&
                m.at - prev.at < 180_000;
              // The server's echo of a pending line takes the pending row's
              // place with the same words; it arrived already, so it does
              // not rise a second time.
              const fresh = m.at > mountedAt.current && !(m.mine && !m.pending);
              node = <ChatLine m={m} sameAuthor={sameAuthor} fresh={fresh} dayOf={anchorAt} stage={surface === "stage"} onOpen={openSession} />;
            }
            const key = item.kind === "passage" ? `p${item.index}` : item.row._id;
            return (
<Fragment key={key}>{node}</Fragment>
            );
          })
        )}
        {working.map((a) => (
          <div key={`working-${a.id}`} className="rt-working rt-in">
            {a.row ? (
              <SessionFace row={a.row} size={20} className="shrink-0" />
            ) : (
              <span className="flex h-5 w-5 items-center justify-center rounded-full bg-sol-violet/15">
                <AgentTypeIcon agentType={a.agentType} className="h-3 w-3" />
              </span>
            )}
            <span className="truncate">{a.name} is working</span>
            <WorkingDots />
          </div>
        ))}
      </div>

      {/* The pill sits above the foot whatever the composer's height, and
          above the list's edge when there is no composer. */}
      <div className="rt-tail">
        {behind > 0 && (
          <button type="button" className="ch-jump" onClick={jumpToEnd}>
            {behind} new {behind === 1 ? "line" : "lines"} ↓
          </button>
        )}
        {composer && (
          <div className="rt-foot">
            <div className="ch-composer ch-composer-flush">
              <MessageInput
                key={draftKey}
                conversationId={draftKey}
                bareComposer
                chatMentionMode
                mentionTeamId={mentionTeamId}
                composerPlaceholder={placeholder}
                onDropFiles={dropFilesRef}
                onGateSend={async (text, images) => {
                  const attachments = await settleComposerAttachments(images);
                  const content = text.trim();
                  if (!content && attachments.length === 0) return;
                  send(content, attachments);
                }}
              />
              <div className="rt-attach">
                <ComposerAttachButton dropRef={dropFilesRef} />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
});
