"use client";

// The calls page: every transcribed huddle as a first-class object — live
// calls streaming at the top, history below, each with its exact
// speaker-attributed transcript and the auto-generated summary/action items.
// Attribution is structural (one audio track = one speaker), so "who said
// what" is never a diarization guess. The same objects are available to
// agents via `cast calls` / `cast call <id>`.
//
// The transcript is a working surface, not a record: select turns (click,
// then shift/click or click again to extend) and hand them to an agent
// session — a fresh one by default, opening beside the page so the agent
// answers inline. The words, the room's typed lines, the agents' answers
// and the recap read as one thread (components/calls/RoomThread.tsx).

import { useRecordCallRecordingOpen } from "../../lib/accessLogOpen";
import { DeleteCallButton } from "../../components/calls/DeleteCallButton";
import { useWorkspaceCallsOn } from "../../lib/teamFeatures";
import { callOnlyMine, personalViewerOf } from "../../lib/calls/personalCalls";
import { useContext, useMemo, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { DocTypeMark } from "../../components/docs/DocTypeMark";
import { api } from "@codecast/convex/convex/_generated/api";
import { ShareControl } from "../../components/ShareControl";
import { KeyCap } from "../../components/KeyCap";
import { hasVoiceSpeakers, isCallLive, policyTeamOf, recordedWordsLine } from "@codecast/shared/contracts";
import { SpeakerAttribution, SpeakerStrip } from "../../components/calls/SpeakerAttribution";
import { useNamedSegments } from "../../components/calls/speakerRoster";
import { GuestInvite } from "../../components/calls/GuestDoor";
import { GuestTag, ParticipantTag } from "../../components/calls/GuestTag";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useCallDetail, useCallList, useCallPlaces } from "../../hooks/useSyncCalls";
import { AuthGuard } from "../../components/AuthGuard";
import { DashboardLayout } from "../../components/DashboardLayout";
import { toast } from "sonner";
import { CALL_LINK_REFUSED_WORDS, RECORDING_LINK_REFUSED_WORDS, callAnchorHref, callPathRef, callViewParam, humanizeConvexError, isMeetRoomKey, isRecRoomKey, isRoomlessKey, lineFrameMs, lineSeekMs, parseCallAnchor, parseCallMomentParam, parseCallShareParam, parseCallViewParam, type CallView } from "@codecast/shared/contracts";
import { callRefId } from "@codecast/shared/entities";
import { joinCall } from "../../lib/calls/callManager";
import { callTitle, type CallPlace } from "../../lib/calls/roomLabels";
import { isConvexId, useInboxStore, useMyUserId } from "../../store/inboxStore";
import { RevealInBandCtx } from "../../lib/revealHost";
import { DetailListCtx } from "../../lib/detailSplitContext";
import { RoomThread } from "../../components/calls/RoomThread";
import { CallSearchField, CallSearchHits } from "../../components/calls/CallSearch";
import { termsOf, useCallSearch } from "../../hooks/useCallSearch";
import { usePaneShortcutAction } from "../../shortcuts/ShortcutProvider";
import type { ClickedLine } from "../../components/calls/TranscriptTurns";
import type { CallMoment } from "../../components/calls/RoomThreadRows";
import { buildPassages, flatTurns, type ThreadRow, type TranscriptSegment } from "../../components/calls/roomThreadModel";
import { turnsAnchor } from "../../components/calls/transcriptTurnModel";
import { copyCallFrameLink, copyCallLink } from "../../lib/calls/callLinks";
import { copyText } from "../../lib/copyText";
import {
  callVideoNotice,
  callVideoRuns,
  filmedSpans,
  lineSeqAt,
  playableFiles,
  shownMomentNear,
  turnIndexAt,
  videoStretches,
  type CallVideoRun,
} from "../../lib/calls/callVideo";
import { deleteRecordingRun, toVideoFile, useCallRecordings, useRoomRecordingOn } from "../../hooks/useRoomRecording";
import { LiveNowSection, RecordMeetingButton, SeatedHuddleRecord } from "../../components/calls/CallsPageAside";
import { MeetingBotsSection } from "../../components/calls/MeetingBotField";
import {
  CallVideoNoticeLine,
  CallVideoPlaceholder,
  CallVideoPlayer,
  DeleteRecordingButton,
  type CallVideoHandle,
} from "../../components/calls/CallVideoPlayer";
import { CallLinkGuestNote, ShareVideoSwitch } from "../../components/calls/ShareVideoSwitch";
import { CallVideoStretchChip } from "../../components/calls/CallVideoStretchChip";
import { SharedFrames } from "../../components/calls/SharedFrames";
import { PageHeader } from "../../components/ui/page-header";
import { useIsModernStyle } from "../../hooks/useVisualStyle";
import { CallLegacyHeader, CallSkeletonLegacyHead, CallsListLegacyHead } from "./CallsLegacyHeader";
import { Button } from "../../components/ui/button";
import {
  openFeedTargetPicker,
  useSendExcerpt,
  type FeedTarget,
  type TranscriptExcerpt,
} from "../../components/calls/useCallFeed";
import { firstName, fmtCallLength, speakerColor } from "../../components/calls/speakers";
import { formatCallTime } from "@codecast/shared/entities";
import { CallSessionChips } from "../../components/calls/CallSessionChips";
import { CallFollowThrough } from "../../components/calls/CallFollowThrough";
import { useMutation } from "convex/react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import {
  ArrowDownToLine,
  Bot,
  Check,
  ChevronLeft,
  Copy,
  Link2,
  Lock,
  Phone,
  PhoneCall,
  Radio,
  Mic,
  PanelLeft,
  PanelLeftClose,
  Send,
  Sparkles,
  Users,
  Video,
  X,
} from "lucide-react";
import "../../components/calls/recorder.css";
import "../../components/calls/callMedia.css";

import { useMountEffect } from "../../hooks/useMountEffect";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useMediaMoment } from "../../hooks/useMediaMoment";
import { useCoarsePointer } from "../../hooks/useCoarsePointer";
import { callLineEl, seekCallMedia, showCallLine, useCallMomentLanding, type CallMediaTarget } from "../../hooks/useCallMomentLanding";
import { RecordingMark } from "../../components/calls/RecordingMark";
import { RecorderMic } from "../../components/calls/RecorderMic";
import { fmtClock as fmtWhen } from "../../components/triggerCadence";
import { FeatureUpsell } from "../../components/agentFeatures/FeatureUpsell";

// A stable empty list, so a call page still loading asks no place query.
const NO_CALLS: any[] = [];

// An unshared recording's readers: you, plus the teammates it identified (its huddle, a voice it named).
const readersLabel = (c: any) => (c.rec_readers ? `you + ${c.rec_readers} ${c.rec_readers === 1 ? "teammate" : "teammates"}` : "private");

/** Where a recording of mine stands in triage, at a glance: who can read it
 *  (the creator, plus teammates it identified) or the team its creator shared it into. Read-only here — the
 *  detail header holds the control. */
function RecordingScopeChip({ call }: { call: any }) {
  const me = useMyUserId();
  const teams = useInboxStore((s) => s.teams);
  if (!isRoomlessKey(call.room_key) || !me || call.started_by !== me) return null;
  if (!call.rec_shared) {
    return (
      <span className="flex shrink-0 items-center gap-1 text-meta text-sol-text-dim">
        {call.rec_readers ? <Users className="h-2.5 w-2.5" /> : <Lock className="h-2.5 w-2.5" />} {readersLabel(call)}
      </span>
    );
  }
  const team = (teams || []).find((t: any) => String(t._id) === String(call.team_id));
  return (
    <span className="flex shrink-0 items-center gap-1 text-meta text-sol-cyan">
      <Users className="h-2.5 w-2.5" /> {team?.name ?? "team"}
    </span>
  );
}

function CallListRow({ call, selected, place, below }: { call: any; selected: boolean; place?: CallPlace | null; below?: React.ReactNode }) {
  const live = isCallLive(call);
  // A recording sits in the same list under the same idiom — it is a call
  // object like any other — and the glyph is the whole difference: a
  // microphone rather than a telephone, because one voice in a room is not
  // the same thing as a huddle.
  const recording = isRecRoomKey(call.room_key);
  // A meeting on another platform our bot sat in wears the bot.
  const meeting = isMeetRoomKey(call.room_key);
  // A huddle somebody filmed wears a camera where the others wear a phone
  // (`filmed` comes off the record, so the list reads no recordings), and
  // one being filmed right now says REC by its clock, from the room's flag
  // the stage reads.
  const filmed = (!recording || !!call.screen) && !!call.filmed;
  const filmingNow = useRoomRecordingOn(live && !recording ? call.room_key : null);
  const people: any[] = call.participants || [];
  // No lines and nothing was filmed: only typed lines keep it listed.
  const wordsLine = recording ? null : recordedWordsLine(call);
  const silent = !recording && !meeting && !live && !filmed && !wordsLine && people.length === 0;
  // A string out of the selector, so the row re-renders only when the name
  // itself changes, not on every write to the collections it reads.
  const title = useInboxStore((s) =>
    callTitle({ ...call, place }, s as any, { untitled: silent ? "Typed huddle, no transcript" : undefined }),
  );
  return (
    <div className={`border-b border-sol-border/15 border-l-2 ${selected ? "border-l-sol-cyan bg-sol-bg-alt/60" : "border-l-transparent"}`}>
    <Link
      href={callAnchorHref(callPathRef(call))}
      className="block px-4 py-3 transition-colors hover:bg-sol-bg-alt/40"
    >
      {/* Titles take two lines: a run of huddles held in one place share a
          prefix, and one line cut them all to the same words. The glyph and
          the length sit on the first line. */}
      <div className="flex items-start gap-2">
        <span className="flex h-[18px] shrink-0 items-center">
        {live ? (
          // A still dot: a list row runs no infinite animation (the typing
          // budget), and the green alone says live.
          <span className="relative flex h-2 w-2 shrink-0" title="Live" aria-label="Live" role="img">
            <span className="relative inline-flex h-2 w-2 rounded-full bg-sol-green ring-2 ring-sol-green/25" />
          </span>
        ) : recording ? (
          <Mic className="h-3 w-3 shrink-0 text-sol-text-dim" />
        ) : meeting ? (
          <span className="flex shrink-0" title="Meeting a bot attended" aria-label="Meeting a bot attended" role="img">
            <Bot className="h-3 w-3 text-sol-text-dim" aria-hidden="true" />
          </span>
        ) : filmed ? (
          <span className="flex shrink-0" title="Has video" aria-label="Has video" role="img">
            <Video className="h-3 w-3 text-sol-text-muted" aria-hidden="true" />
          </span>
        ) : (
          <Phone className="h-3 w-3 shrink-0 text-sol-text-dim" />
        )}
        </span>
        {/* An ended huddle with no transcript is only listed when something was
            typed or answered in it (the history drops empty ones), so it says
            that, quietly, and the eye lands on the calls with a name. */}
        <span
          className={`line-clamp-2 min-w-0 flex-1 break-words text-[13px] leading-[18px] ${
            silent ? "font-normal text-sol-text-muted" : "font-medium text-sol-text"
          }`}
        >
          {title}
        </span>
        {filmingNow && <RecordingMark size="dot" className="h-[18px]" />}
        <span className={`shrink-0 text-meta leading-[18px] ${live ? "text-sol-green" : "text-sol-text-dim"}`}>
          {fmtCallLength(call)}
        </span>
      </div>
      <div className="mt-1 flex items-center gap-2 pl-4">
        <span className="shrink-0 text-meta text-sol-text-dim">{fmtWhen(call.started_at)}</span>
        <RecordingScopeChip call={call} />
        {recording ? (
          // One microphone never fills participants, so the row reads the
          // transcript itself: how many lines it has, or where it stands.
          <span className="text-meta italic text-sol-text-dim">
            {call.last_seq > 0
              ? `${call.last_seq} line${call.last_seq === 1 ? "" : "s"}`
              : live
                ? "listening"
                : call.transcribe_status === "pending"
                  ? "transcribing…"
                  : "no transcript"}
          </span>
        ) : live && people.length === 0 ? (
          <span className="text-meta italic text-sol-text-dim">no transcript yet</span>
        ) : silent ? null : (
          <>
          {/* What a filmed call holds, said on the line itself, so a call
              filmed with no transcript still says what it is. */}
          {(filmed || wordsLine) && <span className={`${wordsLine ? "min-w-0 truncate" : "shrink-0"} text-meta text-sol-text-muted`}>{people.length > 0 ? "video ·" : wordsLine ?? (call.last_seq > 0 ? "video" : "video, no transcript")}</span>}
          <span className="min-w-0 truncate text-meta">
            {people.map((p: any, i: number) => (
              <span key={p.id} className={speakerColor(p.id)}>
                {firstName(p.name)}
                <ParticipantTag identity={p.id} name={p.name} className="ml-1 align-[1px]" />
                {i < people.length - 1 ? ", " : ""}
              </span>
            ))}
          </span>
          </>
        )}
      </div>
    </Link>
    {below}
    </div>
  );
}

/** The triage control: a recording starts with its creator and the teammates it
 *  identifies as its readers, and this is
 *  where they file it into a team (or take it back). Creator-only — for
 *  everyone else the scope is a fact, not a knob — and the server enforces
 *  the same rule (transcripts.setRecordingScope). */
function RecordingScopePicker({ call }: { call: any }) {
  const me = useMyUserId();
  const teams = useInboxStore((s) => s.teams);
  const setScope = useMutation(api.transcripts.setRecordingScope);
  if (!isRoomlessKey(call.room_key) || !me || call.started_by !== me) return null;

  // A just-created team carries an optimistic stub id until the server row
  // lands; sharing against it would 404 — same rule as TeamSwitcher's invite.
  const shareable = (teams || []).filter((t: any) => isConvexId(String(t._id)));
  const sharedTeam = call.rec_shared
    ? (teams || []).find((t: any) => String(t._id) === String(call.team_id))
    : null;
  const pick = (teamId: string | null) =>
    void setScope({
      transcript_id: call._id,
      ...(teamId ? { team_id: teamId as any } : {}),
    }).catch((err) => toast.error(humanizeConvexError(err)));

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-meta transition-colors ${
            call.rec_shared
              ? "border-sol-cyan/40 text-sol-cyan hover:bg-sol-cyan/10"
              : "border-sol-border text-sol-text-dim hover:text-sol-text"
          }`}
          title="Who can open this recording"
        >
          {call.rec_shared ? (
            <>
              <Users className="h-3 w-3" /> {sharedTeam?.name ?? "team"}
            </>
          ) : (
            <>
              {call.rec_readers ? <Users className="h-3 w-3" /> : <Lock className="h-3 w-3" />} {readersLabel(call)}
            </>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>Who can open this recording</DropdownMenuLabel>
        {!call.rec_shared && call.rec_readers > 0 && (
          <DropdownMenuItem disabled>
            <Users className="mr-1.5 h-3.5 w-3.5" /> You + teammates it identified ({call.rec_readers})
            <Check className="ml-auto h-3.5 w-3.5" />
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={() => pick(null)}>
          <Lock className="mr-1.5 h-3.5 w-3.5" /> Only you
          {!call.rec_shared && !call.rec_readers && <Check className="ml-auto h-3.5 w-3.5" />}
        </DropdownMenuItem>
        {shareable.map((t: any) => (
          <DropdownMenuItem key={String(t._id)} onClick={() => pick(String(t._id))}>
            <Users className="mr-1.5 h-3.5 w-3.5" /> {t.name}
            {call.rec_shared && String(call.team_id) === String(t._id) && (
              <Check className="ml-auto h-3.5 w-3.5" />
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The call page before its record answers: the header painted from the
 *  history list's row when the list has it (title, when, how long), and the
 *  thread's shape under it, so the page does not open on a word and then
 *  jump. Only the header is drawn from the row; nothing else is guessed (no
 *  video box, since the list cannot say whether the call was filmed). */
function CallDetailSkeleton({ preview, lead }: { preview?: any; lead?: React.ReactNode }) {
  const bar = "rounded bg-sol-text-muted/10 animate-pulse motion-reduce:animate-none";
  const meta = preview?.started_at ? (
    <>
      <span>{fmtWhen(preview.started_at)}</span>
      <span>{fmtCallLength(preview)}</span>
    </>
  ) : (
    <div className={`${bar} h-3.5 w-40`} />
  );
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col" aria-busy="true">
      <PageHeader legacy={<CallSkeletonLegacyHead lead={lead} title={preview?.title} bar={bar} meta={meta} />} title={preview?.title || "Call"} {...callPlace(lead)}>
        <div className="flex items-center gap-3 text-meta text-sol-text-dim">{meta}</div>
      </PageHeader>
      <div className="space-y-4 px-6 pt-5" aria-hidden="true">
        {[64, 88, 52, 76, 40].map((w, i) => (
          <div key={i} className="flex gap-2.5">
            <div className={`${bar} mt-0.5 h-4 w-4 shrink-0 rounded-full`} />
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className={`${bar} h-3 w-20`} />
              <div className={`${bar} h-3`} style={{ width: `${w}%` }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Modern: with the list folded away, the press that unfolds it stands before
 *  the call's name. The back control already names Calls, so no crumb repeats it. */
const callPlace = (lead: React.ReactNode | undefined, recording = false) =>
  lead ? { crumbs: null, glyph: <span className="flex items-center gap-1.5">{lead}{recording && <Mic className="size-4 text-sol-text-muted" aria-hidden />}</span> } : { crumbs: undefined };

function CallDetail({ id, preview, lead }: { id: string; preview?: any; lead?: React.ReactNode }) {
  // A live call's transcript streams into this subscription in real time
  // (segments appear as people speak), and every push lands in the store, so
  // a call opened before paints from cache on the next visit instead of a
  // skeleton.
  const call = useCallDetail(id);
  // The room this viewer is connected in, as a string: the whole call
  // object changes on every speaking report, and the page only asks which
  // room the viewer is seated in.
  const mySeatedRoom = useInboxStore((s) => (s.call.phase === "connected" ? s.call.roomKey : null));
  // A recording has no room: nobody can join it, and it has no room chat for
  // those affordances to open, whoever else may read it.
  const recording = isRecRoomKey(call?.room_key);
  // A recording with a picture: a screen recording somebody sent to a
  // session (convex screenRecordings). Its video is a call file like a
  // huddle's, so the player and the line seeks are the huddle's.
  const filmable = !recording || !!call?.screen;
  // No room behind it at all (a recording, or a meeting a bot attended on
  // another platform): nobody to join. A meeting still has a chat (its own,
  // relayed by the bot, and its agents' replies) and a video (the bot's, once
  // copied); a recording has neither.
  const roomless = isRoomlessKey(call?.room_key);
  const sendExcerpt = useSendExcerpt();
  // Over the moment the room empties, though the record waits out its grace.
  const isLive = !!call && isCallLive(call);
  // This huddle's thread: what was typed and what the agents answered. Read
  // here, not in the thread, because the passages the thread folds the words
  // into break on these lines, and the selection below indexes those same
  // passages' turns.
  const rows = useQueryNoThrow(
    api.callChat.list,
    call?.room_key && !recording ? { room_key: call.room_key, transcript_id: call._id } : "skip",
  ).data as ThreadRow[] | null | undefined;

  // Selection: an anchor turn and an end turn — a contiguous range, like
  // text selection but snapped to speaker turns.
  const [anchor, setAnchor] = useState<number | null>(null);
  const [end, setEnd] = useState<number | null>(null);
  const [sentTick, setSentTick] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement>(null);

  // The huddle's video (convex callRecordings, read through the store). A
  // recording ("rec:") has its own audio and never a video, so it is not
  // asked. A run deleted here leaves the page in the same frame (store
  // deleteCallRecording) and comes back, with the reason, if the server
  // refuses. Asked by the call's full id, the name every other surface asks
  // under (the share switch, a frame embed), though the page may have been
  // opened as `cl-42`: one question, so one subscription between them.
  // The room is being filmed right now: the store's flag, the one the rail's
  // row for the same room reads, so the header says it in the same frame.
  const roomRecording = useRoomRecordingOn(call?.room_key);
  // Asked only of a call somebody filmed: the record says so (`filmed`, set
  // the moment Record is pressed, so it turns on reactively), and so does the
  // room's live flag. A huddle nobody filmed never subscribes, and a live one
  // would otherwise re-run the question on every line said.
  const callRecs = useCallRecordings(filmable && call && (call.filmed || roomRecording) ? String(call._id) : null);
  const videoFiles = useMemo(() => (callRecs?.recordings ?? []).map(toVideoFile), [callRecs]);
  const hasVideo = useMemo(() => playableFiles(videoFiles).length > 0, [videoFiles]);
  // A regulated team's audit log gets one entry when this call's recording is opened here (lib/accessLogOpen).
  useRecordCallRecordingOpen(call?._id ? String(call._id) : null, call?.team_id ? String(call.team_id) : null, hasVideo);
  const videoRuns = useMemo(() => callVideoRuns(videoFiles), [videoFiles]);
  // Which part of the call has video: the header says it, and the lines said
  // in it carry a rail, so a reader knows before clicking which lines play.
  const stretches = useMemo(
    () => (callRecs ? videoStretches(filmedSpans(videoFiles, callRecs.call_started_at)) : []),
    [videoFiles, callRecs?.call_started_at],
  );
  const videoNotice = callVideoNotice(videoRuns);
  const playerRef = useRef<CallVideoHandle | null>(null);
  // A moment asked for (a line clicked, a `?t=` link) that no video shows:
  // said under the picture until the next seek that lands, so the picture
  // and the lit line never disagree without a word.
  const [missed, setMissed] = useState<number | null>(null);
  const removeRun = (run: CallVideoRun) => {
    const anyId = run.composite?.id ?? run.screens[0]?.id;
    if (anyId) deleteRecordingRun(anyId);
  };
  // Media the transcript follows: the audio of a recording, the video of a
  // recorded huddle. Either makes a click on a line a seek.
  const seekable = recording || hasVideo;
  const detailRef = useRef<HTMLDivElement>(null);
  // The passages are the thread's model of the words, so the flat turn list
  // the selection indexes is exactly what the thread renders, in order.
  const segments = call?.segments;
  // A voice note whose lines carry voice keys: turns by speaker, a speaker
  // row under the audio, and every name one press from the picker. The
  // thread decides the same way (RoomThread), so the turn indices agree.
  const voices = recording && hasVoiceSpeakers(segments);
  // Each line named as its voice is now: the turns, the thread's previews and
  // aria labels, and an excerpt sent to an agent all read these.
  const named = useNamedSegments<TranscriptSegment>(call, segments, voices);
  const threadCall = useMemo(() => (call && named !== segments ? { ...call, segments: named } : call), [call, named, segments]);
  const turns = useMemo(
    () => flatTurns(buildPassages(named ?? [], (rows ?? []).map((r) => r.at), { recording: recording && !voices })),
    [named, rows, recording, voices],
  );
  // Where the call's media is (ms since the call started) and whether it is
  // playing: the audio of a recording, or the video of a recorded huddle.
  // The line being said lights from this, and the page re-renders only when
  // that line (or play and pause) moves.
  const media = useMediaMoment(turns);
  const mediaAt = media.at;
  const setMediaAt = media.set;
  const [selLo, selHi] =
    anchor === null ? [null, null] : end === null ? [anchor, anchor] : [Math.min(anchor, end), Math.max(anchor, end)];
  const selectedCount = selLo === null ? 0 : (selHi as number) - selLo + 1;

  const clearSelection = () => {
    setAnchor(null);
    setEnd(null);
  };

  useMountEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // An Esc a popover or menu already took (the speaker picker) is theirs.
      if (e.key === "Escape" && !e.defaultPrevented) clearSelection();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Selection, and where the media stood, reset when the viewer moves to
  // another call.
  useWatchEffect(() => {
    clearSelection();
    setMediaAt(null);
    setMissed(null);
    setFollowing(true);
  }, [id]);

  // A link into the call (callAnchorHref): turns open selected, the recap's
  // summary or an action item opens the recap. The thread scrolls to it.
  const searchParams = useSearchParams();
  const router = useRouter();
  const focus = useMemo(() => parseCallAnchor(searchParams), [searchParams]);
  const landed = useRef<string | null>(null);
  useWatchEffect(() => {
    if (focus?.kind !== "turns" || turns.length === 0) return;
    // The typed and event rows split passages, and with them every later
    // turn's index: an index taken before they load names another turn.
    if (!recording && rows === undefined) return;
    const key = `${id}:${focus.from_seq}-${focus.to_seq}`;
    if (landed.current === key) return;
    const hit = turns
      .map((t, i) => (t.segments.some((sg: any) => sg.seq >= focus.from_seq && sg.seq <= focus.to_seq) ? i : -1))
      .filter((i) => i >= 0);
    if (hit.length === 0) return;
    landed.current = key;
    setAnchor(hit[0]);
    setEnd(hit[hit.length - 1]);
  }, [id, focus, turns, rows, recording]);

  // A link to a moment (`?t=754`, what `cl-42@12:34` opens) lands there
  // (useCallMomentLanding), once the recordings have answered whether there
  // is video.
  const momentMs = useMemo(() => parseCallMomentParam(searchParams), [searchParams]);
  // And on the picture it names: a frame of a shared screen opens on that
  // screen, not on the room the player otherwise starts from.
  const momentView = useMemo(() => parseCallViewParam(searchParams), [searchParams]);
  const mediaTarget: CallMediaTarget = { hasVideo, player: playerRef, audio: audioRef, media, setMissed };
  // A view picked in the player goes into the address in place (no history
  // entry), beside whatever `t` it already holds, so a reload or a copied
  // address opens on the picture that was up. `t` is left alone: rewriting
  // it as the video plays would churn the address every second, and the
  // landing is keyed on it, so a changed view alone never seeks again.
  const writeView = (view: CallView | null) => {
    const params = new URLSearchParams(window.location.search);
    const was = parseCallViewParam(params);
    if (!!was === !!view && (was?.identity ?? null) === (view?.identity ?? null)) return;
    params.delete("view");
    // Appended as callViewParam spells it, the way a built link carries it,
    // rather than re-encoded by URLSearchParams.
    const spelled = callViewParam(view);
    const qs = [params.toString(), spelled ? `view=${spelled}` : ""].filter(Boolean).join("&");
    router.replace(`${window.location.pathname}${qs ? `?${qs}` : ""}`, { scroll: false });
  };
  useCallMomentLanding({
    scope: id,
    momentMs,
    view: momentView,
    turns,
    ready: recording || callRecs !== undefined,
    target: mediaTarget,
    lineEl: (i, seq) => lineEl(i, seq),
  });

  // While it plays, the thread follows the line being said, the way lyrics
  // follow a song: only while the reader is following. A wheel or a touch in
  // the thread is the reader reading something else, and so is a line that
  // went out of view without the page moving it there; the page then leaves
  // the scroll alone and offers the way back. A line clicked, or the way
  // back taken, follows again.
  // The i-th turn's element, or the line `seq` inside it: the line being
  // said is what follows the picture, since one turn can run for minutes.
  const lineEl = (i: number, seq: number | null = null) => callLineEl(detailRef.current, i, seq);
  const [following, setFollowing] = useState(true);
  const playingIndex = seekable && mediaAt?.playing ? turnIndexAt(turns, mediaAt.ms) : null;
  const playingSeq = playingIndex === null ? null : lineSeqAt(turns[playingIndex], mediaAt!.ms);
  const followed = useRef<{ i: number; seq: number | null } | null>(null);
  useWatchEffect(() => {
    if (playingIndex === null) return;
    const prev = followed.current;
    followed.current = { i: playingIndex, seq: playingSeq };
    if (!following) return;
    const root = threadRef.current?.getBoundingClientRect();
    const was = prev === null ? null : lineEl(prev.i, prev.seq)?.getBoundingClientRect();
    if (root && was && (was.bottom < root.top || was.top > root.bottom)) return setFollowing(false);
    const el = lineEl(playingIndex, playingSeq);
    if (el) showCallLine(el, true);
  }, [playingIndex, playingSeq]);
  const threadRef = useRef<HTMLDivElement>(null);
  const threadShown = !!call;
  useWatchEffect(() => {
    const root = threadRef.current;
    if (!root) return;
    const away = () => setFollowing(false);
    root.addEventListener("wheel", away, { passive: true });
    root.addEventListener("touchmove", away, { passive: true });
    return () => {
      root.removeEventListener("wheel", away);
      root.removeEventListener("touchmove", away);
    };
  }, [threadShown]);
  const backToMoment = () => {
    setFollowing(true);
    const i = mediaAt ? turnIndexAt(turns, mediaAt.ms, true) : null;
    const el = i === null ? null : lineEl(i, lineSeqAt(turns[i], mediaAt!.ms));
    if (el) showCallLine(el, true);
  };

  const live = isLive;

  // Named by the one rule the history list uses, so a row and the page it
  // opens never call the same call two things.
  const places = useCallPlaces(call ? [call] : NO_CALLS);
  const title = useInboxStore((s) => (call ? callTitle({ ...call, place: places[String(call._id)] }, s as any) : ""));
  // Touch screens select lines by press and hold (onTurnHold below).
  const coarse = useCoarsePointer();
  if (call === undefined) return <CallDetailSkeleton preview={preview} lead={lead} />;
  if (call === null) {
    return <div className="p-8 text-sm text-sol-text-dim">Call not found (or not yours to see).</div>;
  }

  const inThisRoom = !!mySeatedRoom && mySeatedRoom === call.room_key;
  // The people row lists who was heard (participants, the voices the
  // scribe transcribed). Outsiders are the one group the room let in on
  // purpose, so the ones not heard are listed too, apart, as guests: the
  // record's attendance, matched to the speakers by identity on the server
  // (callGuestsOnRecord's `spoke`), so two guests who typed one name stay
  // two and a guest who renamed is listed once. "Did not speak" is only said
  // when the whole call was transcribed and is over: otherwise silence on
  // the record is not silence in the room.
  const silentGuests: Array<{ name: string; joined_at: number }> = (call.guests ?? []).filter((g: { spoke?: boolean }) => !g.spoke);
  // Every guest by name, for what the public link would show (the share popover).
  const guestNames: string[] = (call.guests ?? []).map((g: { name: string }) => g.name);
  const heardAll = !live && (segments?.length ?? 0) > 0 && !(rows ?? []).some((r) => r.event === "transcribe_off" && (!r.transcript_id || r.transcript_id === String(call._id)));

  const buildExcerpt = (which: "selection" | "all"): TranscriptExcerpt => {
    const chosen =
      which === "selection" && selLo !== null
        ? turns.slice(selLo, (selHi as number) + 1).flatMap((t) => t.segments)
        : (named ?? []);
    return {
      segments: chosen,
      transcriptId: String(call._id),
      title: call.title,
      startedAt: call.started_at,
      live,
      partial: which === "selection" && selectedCount > 0 && selectedCount < turns.length,
    };
  };

  const onPick = (which: "selection" | "all") => (t: FeedTarget, note?: string) => {
    const excerpt = buildExcerpt(which);
    void sendExcerpt(t, excerpt, note).then(() => {
      setSentTick(t.kind === "new-doc" ? "saved to doc" : "sent. The agent replies in the side panel.");
      setTimeout(() => setSentTick(null), 3500);
    });
    if (which === "selection") clearSelection();
  };

  const isSelected = (i: number) => selLo !== null && i >= selLo && i <= (selHi as number);
  const seekTo = (ms: number) => seekCallMedia(mediaTarget, ms);

  // A recording's start or stop in the thread jumps to the picture it is
  // about (shownMomentNear snaps a press to the file's first frame). Where no
  // video shows it (the run was deleted, or never filmed), the line still
  // says when it was on the call's clock, without the jump.
  const momentAt = (at: number): CallMoment => {
    const startedAt = callRecs?.call_started_at ?? call.started_at;
    const ms = hasVideo && callRecs ? shownMomentNear(videoFiles, startedAt, at - startedAt) : null;
    if (ms === null) return { label: formatCallTime(Math.max(0, at - startedAt)), onSeek: null };
    return {
      label: formatCallTime(ms),
      onSeek: () => {
        setFollowing(true);
        seekTo(ms);
      },
    };
  };

  // A finger has no Shift key: on a touch screen a press and hold on a line
  // starts a selection, and while one is open a tap extends it instead of
  // seeking (a tap with nothing selected still shows that moment).
  const onTurnHold = (i: number) => {
    setAnchor(i);
    setEnd(null);
  };
  const onTurnClick = (i: number, e: React.MouseEvent, line: ClickedLine) => {
    if (seekable && !e.shiftKey && !(coarse && anchor !== null)) {
      setFollowing(true);
      seekTo(lineSeekMs(stretches, line));
      return;
    }
    if (anchor === null) return setAnchor(i);
    if (e.shiftKey || anchor !== null) {
      if (i === anchor && end === null) return clearSelection();
      setEnd(i);
    }
  };

  // Playing, the line lights while its words are said; paused (or landed on
  // a moment between lines), the line last said stays lit.
  const activeIndex = seekable && mediaAt ? turnIndexAt(turns, mediaAt.ms, !mediaAt.playing) : null;
  const activeSeq = activeIndex === null ? null : lineSeqAt(turns[activeIndex], mediaAt!.ms);
  const callRef = callRecs?.short_id ?? call.short_id ?? String(call._id);
  const ofThisCall = (r: ThreadRow) => !r.transcript_id || r.transcript_id === String(call._id);
  // Deleted: this window's own delete says so in the same frame (the store's
  // mark), and the thread's line says so for everyone else.
  const recordingDeleted =
    !hasVideo && !videoNotice && (!!callRecs?.deleted_here_at || (rows ?? []).some((r) => r.event === "record_deleted" && ofThisCall(r)));
  // The thread says this call was filmed before the recordings have answered:
  // hold the player's place, so the words do not jump down when it lands.
  const videoExpected = !recording && callRecs === undefined && (rows ?? []).some((r) => r.event === "record_on" && ofThisCall(r));

  // The header's parts, built once: Classic's header (CallsLegacyHeader) and
  // Modern's bar draw the same marks, meta, delete and share.
  const marks = (
    <>
          {live && (
            <span
              className={`flex shrink-0 items-center gap-1.5 text-meta font-medium ${
                recording ? "text-sol-red" : "text-sol-green"
              }`}
            >
              <Radio className="h-3.5 w-3.5" /> {recording ? "RECORDING" : "LIVE"}
            </span>
          )}
          {/* A huddle being filmed says so in the same words a recording
              does, beside LIVE: the label is the room's, for whoever opens
              the page. */}
          {live && !recording && roomRecording && <RecordingMark size="pill" />}
    </>
  );
  const meta = (
    <>
          <span>{fmtWhen(call.started_at)}</span>
          <span>{fmtCallLength(call)}</span>
          {/* Which part of the call has video, in the call's own clock: the
              player sits under the whole call, and only these stretches of
              it play. */}
          <CallVideoStretchChip stretches={stretches} />
          <RecordingScopePicker call={call} />
          {recording && live && <RecorderMic transcriptId={String(call._id)} />}
          {(call.participants || []).length > 0 && (
            <span className="flex flex-wrap items-center gap-1.5">
              {(call.participants || []).map((p: any) => (
                <span
                  key={p.id}
                  className={`flex items-center gap-1 rounded-md bg-sol-bg-alt/60 px-1.5 py-0.5 font-mono text-meta ${speakerColor(p.id)}`}
                >
                  {firstName(p.name)}
                  <ParticipantTag identity={p.id} name={p.name} />
                </span>
              ))}
            </span>
          )}
          {silentGuests.length > 0 && (
            <span className="flex flex-wrap items-center gap-1.5">
              {(call.participants || []).length > 0 && <span className="text-sol-text-dim" aria-hidden>·</span>}
              {silentGuests.map((g) => (
                <span
                  key={`${g.name}:${g.joined_at}`}
                  title={`${firstName(g.name)} joined from a guest link${heardAll ? " and did not speak" : ""}`}
                  className="flex items-center gap-1 rounded-md bg-sol-bg-alt/40 px-1.5 py-0.5 font-mono text-meta text-sol-text-dim"
                >
                  {firstName(g.name)}
                  <GuestTag />
                </span>
              ))}
            </span>
          )}
          <CallSessionChips
            callId={String(call._id)}
            sessions={call.sessions || []}
            // The thread's head shows the sessions the call feeds: once is enough.
            inThread={recording ? undefined : new Set((call.routes || []).filter((r: any) => r.kind === "session").map((r: any) => String(r.target)))}
          />
          {/* The call's board (callStage): what the room and its agents drew
              together, kept after the call. */}
          {call.board && (
            <Link
              href={`/docs/${call.board.doc_id}`}
              className="flex items-center gap-1 rounded-md bg-sol-cyan/10 px-1.5 py-0.5 font-mono text-meta text-sol-cyan hover:bg-sol-cyan/15"
              title={call.board.title}
            >
              <DocTypeMark type="board" size={12} />
              board
            </Link>
          )}
          {sentTick && <span className="text-sol-green">{sentTick}</span>}
    </>
  );
  const del = <DeleteCallButton call={call} live={live} title={title} />;
  const share = (
          <ShareControl
            label={recording ? "recording" : "call"}
            path={callAnchorHref(callPathRef(call))}
            // Reached from the room's thread (a line saying the call or its
            // video went public): open where it can be taken down.
            defaultOpen={parseCallShareParam(searchParams)}
            publicShare={{
              kind: "call",
              id: String(call._id),
              token: call.share_token,
              team: policyTeamOf("calls", call),
              // In the call or a team admin opens the link; any reader closes it.
              openRefusal: call.can_share_link === false ? (isRecRoomKey(call.room_key) ? RECORDING_LINK_REFUSED_WORDS : CALL_LINK_REFUSED_WORDS) : null,
            }}
            linkExtra={
              <>
                <CallLinkGuestNote linkOn={!!call.share_token} canShare={call.can_share_link !== false} guests={guestNames} />
                {callRecs && videoRuns.some((r) => r.composite?.status === "ready") && (
                  <ShareVideoSwitch
                    call={String(call._id)}
                    shared={callRecs.video_shared}
                    linkOn={!!call.share_token}
                    canShare={callRecs.can_share_video ?? true}
                    later={callRecs.video_later ?? 0}
                    guests={guestNames}
                  />
                )}
                {/* Pictures of the call anyone can open by their own
                    links (cast call snap --share), each to take down. */}
                {callRecs && <SharedFrames call={String(call._id)} />}
              </>
            }
          />
  );
  const guestRoom = live && !roomless ? call.room_key : null;
  const onJoin = live && !roomless && !inThisRoom ? () => void joinCall(call.room_key, { intent: "deliberate" }) : null;
  const onSend = turns.length > 0 ? () => openFeedTargetPicker({ title: "Send the whole call to…", gesture: "send", withNote: true, onPick: onPick("all") }) : null;

  return (
    <SpeakerAttribution call={call} enabled={voices}>
    <div ref={detailRef} className="flex h-full min-h-0 min-w-0 flex-col">
      {/* Header: what this call was, who spoke, the ways in. */}
      <PageHeader
        legacy={<CallLegacyHeader lead={lead} recording={recording} title={title} marks={marks} meta={meta} del={del} share={share} guestRoom={guestRoom} onJoin={onJoin} onSend={onSend} />}
        title={title}
        {...callPlace(lead, recording)}
        icon={recording ? Mic : undefined}
        actions={<>
          {marks}
          {del}
          {guestRoom && (
            <GuestInvite
              roomKey={guestRoom}
              align="end"
              trigger={({ open, toggle }) => (
                <Button variant={open ? "secondary" : "outline"} size="sm" onClick={toggle} aria-expanded={open} title="Invite someone outside the team: a link they join from in a browser, no account">
                  <Link2 /> Invite guest
                </Button>
              )}
            />
          )}
          {onJoin && <Button variant="green" size="sm" onClick={onJoin}><PhoneCall /> Join</Button>}
          {onSend && <Button variant="outline" size="sm" onClick={onSend} title="Send the whole transcript to an agent session or doc"><Sparkles /> Send to agent</Button>}
        </>}
        share={share}
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-meta text-sol-text-dim">{meta}</div>
      </PageHeader>

      {/* The media and the thread that follows it (components/calls/callMedia.css):
          stacked on a laptop, side by side on a wide screen when there is a
          picture to stand beside the words. */}
      <div className="call-media">
      <div className="call-media-body" data-side={filmable && (hasVideo || videoExpected) ? "" : undefined}>
      <div className="call-media-side">
      {/* The huddle's video, in step with the thread, or what to know about
          it while there is none to play: being filmed, saving, failed,
          deleted. */}
      {filmable && (hasVideo || videoNotice || recordingDeleted) && callRecs && (
        <div className="shrink-0 space-y-2 px-6 pt-4">
          {videoNotice && <CallVideoNoticeLine notice={videoNotice} quiet={!live} onDelete={() => removeRun(videoNotice.run)} />}
          {hasVideo && (
            <CallVideoPlayer
              files={videoFiles}
              callStartedAt={callRecs.call_started_at}
              handleRef={playerRef}
              onTime={media.onTime}
              missedMs={missed}
              onJump={(ms) => {
                setFollowing(true);
                seekTo(ms);
              }}
              refreshing={!!callRecs.refreshing}
              onViewPick={writeView}
              segments={segments}
              actions={({ callMs, file, now }) => {
                const run = videoRuns.find((r) => r.id === (file.run_id ?? file.id));
                const moment = callRefId(callRef, null, callMs);
                // Two things to copy, each named by what lands on the
                // clipboard: the reference (which a message draws as this
                // frame, and which teaches its own syntax) and a link. The
                // copy icon says the verb; the words stay short so the bar
                // keeps one line with the screen view's sound control.
                const copy = "flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-white/[0.06] hover:text-sol-text";
                return (
                  <>
                    <button
                      type="button"
                      onClick={() => void copyText(callRefId(callRef, null, now()), "Moment copied")}
                      className={copy}
                      title="Copy this moment as a reference. Pasted in a message, it shows the call at this frame"
                    >
                      <Copy className="h-3 w-3" /> <span className="tabular-nums text-sol-text-secondary">{moment}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => copyCallFrameLink(callPathRef(call), now(), file)}
                      className={copy}
                      title={file.kind === "screen" ? "Copy a link that opens the call at this moment, on this screen" : "Copy a link that opens the call at this moment"}
                    >
                      <Link2 className="h-3 w-3" /> Link
                    </button>
                    {run?.canDelete && (
                      <>
                        <span className="mx-0.5 h-3.5 w-px shrink-0 bg-white/[0.1]" aria-hidden="true" />
                        <DeleteRecordingButton onConfirm={() => removeRun(run)} />
                      </>
                    )}
                  </>
                );
              }}
            />
          )}
          {recordingDeleted && <p className="text-[12px] italic text-sol-text-dim">The recording of this call was deleted.</p>}
        </div>
      )}
      {videoExpected && (
        <div className="shrink-0 px-6 pt-4">
          <CallVideoPlaceholder />
        </div>
      )}

      {call.recording_url && (
        <div className="shrink-0 px-6 pt-4">
          <div className="mb-1.5 flex items-center gap-1.5 text-mark font-medium uppercase tracking-wide text-sol-text-dim">
            <Mic className="h-3 w-3" /> Audio
          </div>
          <audio
            ref={audioRef}
            controls
            preload="metadata"
            src={call.recording_url}
            className="w-full max-w-lg"
            onTimeUpdate={(e) => media.onTime(e.currentTarget.currentTime * 1000, !e.currentTarget.paused)}
            onPause={(e) => media.onTime(e.currentTarget.currentTime * 1000, false)}
          />
          {voices && (
            <div className="mt-2.5">
              <SpeakerStrip segments={segments} />
            </div>
          )}
        </div>
      )}
      </div>

      {/* The room's one thread: the words as passages (open by default here),
          the typed lines, the agents' answers, who came and went, and the
          recap. Turn selection rides on the passages' turns. Never shorter
          than about six lines, however much the video takes. */}
      <div ref={threadRef} className="call-media-thread">
      <RoomThread
        roomKey={call.room_key}
        call={threadCall}
        rows={rows}
        liveTranscriptId={live ? id : null}
        surface="page"
        seated={inThisRoom}
        className="min-h-0 flex-1"
        focus={focus}
        selection={{
          isSelected,
          onTurnClick,
          onTurnHold,
          activeIndex,
          // The rails are for a call whose words follow media.
          ...(seekable ? { activeSeq, filmed: stretches } : {}),
          // A rec: voice note has no recording events to place.
          momentAt: recording ? undefined : momentAt,
          // What a press does, as gestures and keys, not instructions.
          hint:
            selectedCount === 0
              ? coarse
                ? hasVideo || (recording && call.recording_url)
                  ? `Tap · ${hasVideo ? "see that moment" : "play from there"} · Press and hold · select`
                  : "Press and hold · select"
                : recording || hasVideo
                  ? (
                    <>
                      {hasVideo || call.recording_url ? `Click · ${hasVideo ? "see that moment" : "play from there"} · ` : null}
                      <KeyCap>Shift</KeyCap> + click · select
                    </>
                  )
                  : "Click · select a turn · click another · extend"
              : null,
        }}
      />
      {/* The way back to the line being said, while the video plays and the
          reader has scrolled off to read something else. */}
      {!following && mediaAt?.playing && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <button
            type="button"
            onClick={backToMoment}
            className="pointer-events-auto flex items-center gap-1.5 rounded-full bg-sol-bg-alt px-3 py-1.5 font-mono text-meta text-sol-text-secondary shadow-xl ring-1 ring-sol-border/40 transition-colors animate-in fade-in slide-in-from-bottom-1 duration-150 hover:text-sol-text motion-reduce:animate-none"
          >
            <ArrowDownToLine className="h-3.5 w-3.5" /> Back to the moment
          </button>
        </div>
      )}
      </div>
      </div>
      </div>

      {/* The selection action bar: an in-flow footer, never absolute — the
          tab shell's transformed ancestors hijack absolute/fixed containing
          blocks (the fixed-under-transform trap). */}
      {selectedCount > 0 && (
        <div className="z-20 flex shrink-0 justify-center border-t border-sol-border/20 py-2.5">
          <div className="relative flex items-center gap-2 rounded-xl border border-sol-border bg-sol-bg-alt px-3 py-2 shadow-2xl">
            <span className="text-[12px] text-sol-text-muted">
              {selectedCount} turn{selectedCount === 1 ? "" : "s"} selected
            </span>
            <button
              onClick={() =>
                openFeedTargetPicker({
                  title: `Send ${selectedCount} turn${selectedCount === 1 ? "" : "s"} to…`,
                  gesture: "send",
                  withNote: true,
                  onPick: onPick("selection"),
                })
              }
              className="flex items-center gap-1.5 rounded-md bg-sol-violet/15 px-2.5 py-1 text-[12px] font-medium text-sol-violet transition-colors hover:bg-sol-violet/25"
            >
              <Send className="h-3 w-3" /> Send to agent
            </button>
            <button
              onClick={() =>
                copyCallLink(
                  callPathRef(call),
                  turnsAnchor(turns.slice(selLo!, (selHi as number) + 1)),
                  // With video the link also waits at the first line's moment,
                  // the second `cast call snap` frames for that line.
                  hasVideo && turns[selLo!]?.segments[0] ? lineFrameMs(turns[selLo!].segments[0]) : undefined,
                )
              }
              className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[12px] font-medium text-sol-text-muted transition-colors hover:bg-sol-bg/60 hover:text-sol-text"
              title={
                hasVideo
                  ? "Copy a link that opens the call on these turns, the video waiting at the first"
                  : "Copy a link that opens the call on these turns"
              }
            >
              <Link2 className="h-3 w-3" /> Copy link
            </button>
            <button
              onClick={clearSelection}
              className="rounded p-1 text-sol-text-dim transition-colors hover:text-sol-text"
              title="Clear selection (Esc)"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
    </SpeakerAttribution>
  );
}

export default function CallsPage() {
  const params = useParams() as { id?: string };
  const selectedId = params?.id ?? null;
  // A call's address is its short id (`/calls/cl-42?t=150`, callPathRef),
  // the name the header, the toolbar and every citation give it. The page
  // reads it as it is and never rewrites the bar: the cached list answers it
  // on the first frame, the server for a call older than the cached page.
  const shortRef = selectedId && /^cl-\d+$/i.test(selectedId) ? selectedId.toLowerCase() : null;
  const callsOn = useWorkspaceCallsOn();
  // Always asked, whatever the ACTIVE team's calls feature says: recordings
  // are personal — they land here from every team and from none — and the
  // server already answers with exactly what this viewer may read (a huddle
  // only under its own team's feature gate, a recording for its creator
  // and the teammates it identified). Gating the query on the active team made someone's private
  // recordings vanish when they switched teams.
  // Local first: the history paints from the cached list on the first frame
  // and the live answer only keeps it current. A skeleton is honest only
  // while nothing is cached and nothing has answered.
  // Personal lists only the calls nobody else can read (callOnlyMine), its
  // page walked from the viewer's own calls; a team workspace lists
  // everything the viewer may read. A link to any readable call still opens,
  // whichever list it is in.
  const personalViewer = useInboxStore(personalViewerOf);
  const { calls: readable, ready: callsReady, error: callsError, retry: retryCalls } = useCallList(100, personalViewer);
  const calls = useMemo(
    () => (personalViewer === null ? readable : readable.filter((r) => callOnlyMine(r, personalViewer))),
    [readable, personalViewer],
  );
  const places = useCallPlaces(calls);
  const cachedShort = shortRef ? readable.find((r) => r.short_id === shortRef)?._id : undefined;
  const byShort = useQueryNoThrow(
    api.transcripts.webGetCallRef,
    shortRef && !cachedShort ? { ref: shortRef } : "skip",
  ).data as { _id: string } | null | undefined;
  // The call's full id, what its data is keyed by. Undefined while a short
  // id is being looked up, null when no call of the viewer's answers to it.
  const callId: string | null | undefined = !shortRef
    ? selectedId
    : cachedShort
      ? String(cachedShort)
      : byShort === undefined
        ? undefined
        : byShort
          ? String(byShort._id)
          : null;
  const { liveCalls, pastCalls, transcribedRoomKeys } = useMemo(() => {
    const rows = calls;
    const live = rows.filter(isCallLive);
    return {
      liveCalls: live,
      pastCalls: rows.filter((r) => !isCallLive(r)),
      transcribedRoomKeys: new Set<string>(live.map((r) => r.room_key).filter(Boolean)),
    };
  }, [calls]);
  // History narrowed to the calls somebody filmed: a selector over the same
  // rows (the record's `filmed`), offered once there is one to find.
  const [videoOnly, setVideoOnly] = useState(false);
  // Search: the list narrows to the calls that match, each with what matched.
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const search = useCallSearch(calls, places, query);
  const terms = useMemo(() => termsOf(query.trim()), [query]);
  const anyFilmed = pastCalls.some((r) => r.filmed);
  const shownPast = videoOnly && anyFilmed ? pastCalls.filter((r) => r.filmed) : pastCalls;
  // A call is its own page: with one open, the history folds away (a
  // per-device choice, reopened from the call's header), and a call shown
  // inside a reveal band has no history at all, since the band already
  // frames exactly one object.
  const inBand = useContext(RevealInBandCtx);
  const listPref = useInboxStore((s) => s.clientState?.ui?.calls_list_open === true);
  const showList = !selectedId || (!inBand && listPref);
  const setListOpen = (open: boolean) => useInboxStore.getState().updateClientUI({ calls_list_open: open });
  // Cmd/Ctrl+F searches the list while no call is open; an open call's
  // thread takes the chord for its own find.
  usePaneShortcutAction("call.find", () => {
    const input = searchRef.current;
    if (selectedId || !input?.isConnected) return false;
    input.focus();
    input.select();
    return true;
  });
  const listToggle = selectedId && !inBand && !listPref ? (
    <button
      type="button"
      onClick={() => setListOpen(true)}
      title="Show all calls"
      aria-label="Show all calls"
      className="hidden shrink-0 rounded p-1 text-sol-text-dim transition-colors hover:bg-sol-bg-alt hover:text-sol-text md:inline-flex"
    >
      <PanelLeft className="h-4 w-4" />
    </button>
  ) : undefined;
  const modern = useIsModernStyle();
  // The list head's parts, drawn by whichever header is up.
  const hideList = selectedId ? () => setListOpen(false) : undefined;
  // What a voice note is and who sees it is on the button's title and the
  // row's privacy chip, not in a paragraph here.
  const records = <><SeatedHuddleRecord /><RecordMeetingButton />{callsOn && <MeetingBotsSection />}</>;
  // Huddles off: a state with its way to act, Settings › Team.
  const huddlesOff = !callsOn && (
    <button
      type="button"
      onClick={() => useInboxStore.getState().openSettingsModal("team")}
      title={
        personalViewer === null
          ? "Huddles are off for this team. A team admin turns them on in Settings › Team. Your voice notes stay here either way."
          : "Huddles are off in every team of yours, and Personal borrows them from one. A team admin turns them on in Settings › Team. Your voice notes stay here either way."
      }
      className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-sol-yellow/40 px-2 py-0.5 text-meta text-sol-yellow transition-colors hover:bg-sol-yellow/10"
    >
      Huddles off · Settings
    </button>
  );

  return (
    <AuthGuard>
      <DashboardLayout>
        {/* Master and detail side by side from md up (the breakpoint the
            sidebar folds at). Below it one at a time: the list until a call
            is picked, then the call alone with a way back, so a frame link
            opened on a phone lands on a page the width of the phone. */}
        <div className="flex h-full min-h-0">
          <div className={`${!showList ? "hidden" : selectedId ? "hidden md:flex" : "flex"} w-full shrink-0 flex-col border-r border-sol-border/20 md:w-72`}>
            {/* With a call open, the call's header heads the pane: the list's
                keeps its own row (and no back control) rather than moving
                into the pane strip beside it, even while the list is hidden. */}
            <DetailListCtx.Provider value={!!selectedId}>
            <PageHeader
              legacy={<CallsListLegacyHead onHide={hideList} records={records} huddlesOff={huddlesOff} />}
              title="Calls"
              icon={Phone}
              count={calls.length > 0 ? calls.length : null}
              actions={hideList && (
                <button type="button" onClick={hideList} title="Hide the list" aria-label="Hide the list" className="rounded p-1 text-sol-text-dim transition-colors hover:bg-sol-bg-alt hover:text-sol-text">
                  <PanelLeftClose className="h-3.5 w-3.5" />
                </button>
              )}
            >
              <div className="-mt-2.5 w-full">{records}</div>
              {huddlesOff}
            </PageHeader>
            </DetailListCtx.Provider>
            {calls.length > 0 && (
              <div className="shrink-0 px-3 pb-2">
                <CallSearchField value={query} onChange={setQuery} inputRef={searchRef} />
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {search.results ? (
                <>
                  <div className="flex items-center justify-between bg-sol-bg-alt/30 px-4 py-1.5">
                    <span className="text-mark font-medium uppercase tracking-wide text-sol-text-dim">
                      {search.results.length === 0 && !search.searching
                        ? "No calls match"
                        : `${search.results.length} call${search.results.length === 1 ? "" : "s"}`}
                    </span>
                    {search.searching && <span className="cs-searching text-meta text-sol-text-dim">searching words</span>}
                  </div>
                  {search.results.map((r) => (
                    <CallListRow
                      key={r.call._id}
                      call={r.call}
                      selected={String(r.call._id) === callId}
                      place={places[String(r.call._id)]}
                      below={<CallSearchHits result={r} terms={terms} />}
                    />
                  ))}
                </>
              ) : (
              <>
              {callsOn && <LiveNowSection transcribedRoomKeys={transcribedRoomKeys} />}
              {calls.length === 0 && callsError ? (
                <div className="p-4 text-[12px] leading-relaxed text-sol-text-dim">
                  Your calls could not be loaded.{" "}
                  <button type="button" onClick={retryCalls} className="text-sol-cyan hover:underline">
                    Try again
                  </button>
                </div>
              ) : calls.length === 0 && !callsReady ? (
                <div className="p-4 text-[12px] text-sol-text-dim">Loading…</div>
              ) : calls.length === 0 ? (
                <div
                  className="p-4 text-[12px] leading-relaxed text-sol-text-dim"
                  title="A huddle with transcription on, or a voice note, lands here with a live transcript and, when it ends, a summary and action items."
                >
                  No calls yet
                </div>
              ) : (
                <>
                  {liveCalls.length > 0 && (
                    <div className="bg-sol-bg-alt/30 px-4 py-1.5 text-mark font-medium uppercase tracking-wide text-sol-green">
                      Live ({liveCalls.length})
                    </div>
                  )}
                  {liveCalls.map((r) => (
                    <CallListRow key={r._id} call={r} selected={String(r._id) === callId} place={places[String(r._id)]} />
                  ))}
                  {pastCalls.length > 0 && (
                    <div className="flex items-center justify-between bg-sol-bg-alt/30 px-4 py-1.5">
                      <span className="text-mark font-medium uppercase tracking-wide text-sol-text-dim">History</span>
                      {anyFilmed && (
                        <button
                          type="button"
                          onClick={() => setVideoOnly((v) => !v)}
                          aria-pressed={videoOnly}
                          title={videoOnly ? "Show every call" : "Show only calls with video"}
                          className={`flex items-center gap-1 rounded px-1.5 py-0.5 text-meta transition-colors ${
                            videoOnly ? "bg-sol-cyan/15 text-sol-cyan" : "text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text"
                          }`}
                        >
                          <Video className="h-3 w-3" aria-hidden="true" />
                          with video
                        </button>
                      )}
                    </div>
                  )}
                  {shownPast.map((r) => (
                    <CallListRow key={r._id} call={r} selected={String(r._id) === callId} place={places[String(r._id)]} />
                  ))}
                </>
              )}
              </>
              )}
            </div>
          </div>
          <div className={`${selectedId ? "flex" : "hidden md:flex"} relative min-w-0 flex-1 flex-col`}>
            {selectedId && !inBand && (!modern || showList) && (
              // Back to the list, without the moment or the anchor: the
              // list has no place in a call to keep. (Modern, with the list
              // folded: the call's header carries this as its crumb.)
              <Link
                href="/calls"
                className="flex shrink-0 items-center gap-1 border-b border-sol-border/20 px-3 py-2 text-[12px] text-sol-text-muted transition-colors hover:text-sol-text md:hidden"
              >
                <ChevronLeft className="h-4 w-4" /> Calls
              </Link>
            )}
            <div className="relative min-h-0 flex-1">
              {callId ? (
                <CallDetail id={callId} preview={readable.find((r) => String(r._id) === callId)} lead={listToggle} />
              ) : callId === undefined ? (
                <CallDetailSkeleton lead={listToggle} />
              ) : selectedId ? (
                <div className="p-8 text-sm text-sol-text-dim">Call not found (or not yours to see).</div>
              ) : (
                // The board when the active team had calls lately; the plain
                // hint otherwise (no calls yet, huddles off, a personal workspace).
                <CallFollowThrough
                  calls={callsOn ? calls : NO_CALLS}
                  fallback={
                    <div className="flex h-full items-center justify-center">
                      <div className="max-w-xs text-center text-sol-text-dim">
                        <Phone className="mx-auto mb-2 h-6 w-6 opacity-40" />
                        <div className="text-sm">Select a call</div>
                        <p className="mt-1.5 text-[12px] leading-relaxed text-sol-text-dim/80">
                          Every huddle lands in the list with its transcript, and its video when someone recorded it. Your voice notes are here too.
                        </p>
                      </div>
                        <FeatureUpsell
                          slug="calls"
                          variant="inline"
                          className="mt-5 rounded-md border text-left"
                          reason="Let agents read these transcripts, so what was decided on a call reaches the work."
                        />
                    </div>
                  }
                />
              )}
            </div>
          </div>
        </div>
      </DashboardLayout>
    </AuthGuard>
  );
}
