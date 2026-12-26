// One recording: what it was about, what somebody has to do about it, and
// every word, with the audio underneath.
//
// Tapping a line seeks the player to it. That is the thing a recording can do
// that a huddle transcript cannot — the audio and the words came out of the
// same file, so the timestamps are exact — and it is what makes a transcript
// worth scrolling instead of just reading the summary.
//
// Any call opens here, a huddle as well as a recording: a `cl-42` pill, a
// `cl-42@2:30` frame reference and a pasted call link all land on this
// screen, by short id or full id. A moment (`?t=150`) or lines (`?turns=5-9`)
// open scrolled to that line and marked, found by the rule the web page
// lights its line by (segmentAt). A part of the recap (`?part=topic-2`) opens
// scrolled to that part. A huddle's video plays on the web only for
// now, and the screen says so with the way there.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  StyleSheet,
  TouchableOpacity,
  View as RNView,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import * as Haptics from 'expo-haptics';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { isParkedDispatchError } from '@codecast/web/store/mutativeMiddleware';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { useCallDetail, useCallPlaces } from '@codecast/web/hooks/useSyncCalls';
import { callTitle } from '@codecast/web/lib/calls/roomLabels';
import { speakerColor, speakerShortName } from '@codecast/web/components/calls/speakers';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { useCallRecordings } from '@codecast/web/lib/calls/callRecordingsFeed';
import { playableFiles, videoAt } from '@codecast/web/lib/calls/callVideo';
import { api as _api } from '@codecast/convex/convex/_generated/api';
import {
  assignmentForVoice,
  callPathRef,
  callSpeakerRoster,
  hasVoiceSpeakers,
  isRecRoomKey,
  moveLineTarget,
  parseCallAnchor,
  parseCallMomentParam,
  recordingSpeakers,
  resolveLineSpeaker,
  segmentAt,
  isCallLive,
  type SpeakerAssignment,
  type SpeakerChoice,
} from '@codecast/shared/contracts';
import { memberListSig, rosterIdentity, useViewerIdentity } from '@codecast/web/hooks/useTeamRoster';
import { teamMembersOf } from '@codecast/web/lib/activeTeam';
import { buildEntityUrl, callRefId, formatCallTime, isConvexId } from '@codecast/shared/entities';
import { openWebPage } from '@/lib/links';
import { showActionSheet } from '@/lib/popups';
import { showNotice } from '@/lib/undoBar';
import { copyToClipboard } from '@/lib/clipboard';
import { Text as RNText } from '@/components/Themed';
import { FOLLOW_START, followStep, metricsOf, shouldSnap, type FollowEvent, type TranscriptFollow } from '@/lib/calls/transcriptFollow';
import { Theme, Spacing, FontSize, BorderRadius, CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { recordingState } from '@/lib/recordingStatus';
import { optionalNative } from '@/lib/optionalNative';
import { LivePulse, LiveRoomAction, useCallsOn, useLiveRooms } from '@/components/calls/LiveRooms';
import { SpeakerRow } from '@/components/calls/SpeakerRow';
import { CallNotesBlock } from '@/components/calls/CallNotesBlock';
import { SpeakerSheet, type SpeakerSheetTarget } from '@/components/calls/SpeakerSheet';
import { speakerTint } from '@/components/calls/speakerTint';

// Same lazy probe as lib/calls/ringtone.ts and lib/recorder.ts: a JS bundle
// newer than the installed binary must lose the player, not the screen.
let audio: typeof import('expo-audio') | null | undefined;
function getAudio() {
  if (audio !== undefined) return audio;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  audio = optionalNative('ExpoAudio', () => require('expo-audio'));
  return audio;
}

/** What the screen says while the server is still working on the recording.
 *  Every one of these is a real, reachable state — see lib/recordingStatus. */
const WAITING_COPY: Record<string, { title: string; detail: string }> = {
  recording: { title: 'Recording', detail: 'This one is still going.' },
  transcribing: {
    title: 'Getting the words',
    detail: 'The recording is being read. This takes about a minute for an hour of audio.',
  },
  summarizing: {
    title: 'Writing the summary',
    detail: 'The words are in. The summary and action items are next.',
  },
  no_words: {
    title: 'No words',
    detail: 'Nothing could be read from this recording. The audio is still here if there is any.',
  },
  no_summary: {
    title: 'Transcript only',
    detail: 'Too little was said to be worth summarizing.',
  },
};

const api = _api as any;

// Past the list header (index 0), so a header that grows holds the lines too.
const HOLD_FIRST_ROW = { minIndexForVisible: 1 };

export default function RecordingDetailScreen() {
  const Theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ id: string; t?: string; turns?: string; part?: string }>();
  const ref = params.id;
  // A short id (`cl-42`, what a pill carries) is resolved to the call's full
  // id, which the store keeps its detail under.
  const byShortId = !!ref && !isConvexId(ref);
  const resolved = useQueryNoThrow(api.transcripts.webGetCallRef, byShortId ? { ref } : 'skip').data;
  const id: string | undefined = byShortId ? (resolved?._id ? String(resolved._id) : undefined) : ref;
  // Off the store's persisted call detail; the list row the person tapped
  // names the page while a never-opened recording's detail is on its way.
  const detail = useCallDetail(id);
  const call = byShortId && resolved === null ? null : detail;
  const listRow = useInboxStore((s: any) => (id ? s.callList?.[id] : undefined));
  // The place the link named: a moment of the call, or a run of lines.
  const read = { get: (k: string) => ((params as any)[k] ?? null) as string | null };
  const atMs = parseCallMomentParam(read);
  const anchor = parseCallAnchor(read);

  const player = useRef<any>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const url: string | null = call?.recording_url ?? null;

  useEffect(() => {
    const a = getAudio();
    if (!a || !url) return;
    let p: any = null;
    try {
      p = a.createAudioPlayer(url);
      player.current = p;
    } catch {
      return;
    }
    const t = setInterval(() => {
      try {
        setPosition((p.currentTime ?? 0) * 1000);
        setPlaying(!!p.playing);
      } catch {}
    }, 500);
    return () => {
      clearInterval(t);
      player.current = null;
      try {
        p.pause();
        p.remove();
      } catch {}
    };
  }, [url]);

  const toggle = useCallback(() => {
    const p = player.current;
    if (!p) return;
    try {
      if (p.playing) p.pause();
      else p.play();
      setPlaying(!p.playing);
    } catch {}
  }, []);

  const seekTo = useCallback((ms: number) => {
    const p = player.current;
    if (!p) return;
    try {
      p.seekTo(ms / 1000);
      p.play();
      setPosition(ms);
    } catch {}
  }, []);

  // A huddle running now: its words arrive as they are said, the screen
  // follows them, and the room's own door (join, knock) sits on top.
  const huddle = !!call && !isRecRoomKey(call.room_key);
  const live = !!call && isCallLive(call);
  const room = useLiveRooms(useCallsOn()).find((r) => r.roomKey === call?.room_key);
  const place = useCallPlaces(call ? [call] : [])[String(call?._id)];
  // An untitled huddle running now is named like the card it was opened from.
  const title = useInboxStore((s: any) =>
    call ? (!call.title && room ? room.label : callTitle({ ...call, place }, s)) : listRow?.title || 'Recording',
  );
  const state = call ? recordingState(call as any) : null;
  const waiting = state && state !== 'ready' && !(live && huddle) ? WAITING_COPY[state] : null;
  const segments = call?.segments ?? [];

  // Who said each line of a voice note: its voices (spk:<n>) are named once
  // in call.speakers and every line resolves through that, so one assignment
  // renames every line in the same tick (the store's actions write the draft).
  // The active team's people (whom a voice may be assigned to), woken only
  // when who they are changes, never on presence heartbeats.
  const membersSig = useInboxStore((s: any) => memberListSig(teamMembersOf(s)));
  const team = useMemo(() => rosterIdentity(teamMembersOf(useInboxStore.getState())), [membersSig]); // eslint-disable-line react-hooks/exhaustive-deps -- the sig stands in for the churny array
  const viewer = useViewerIdentity();
  const teammates = useMemo(
    () => (viewer && !team.some((m) => m._id === viewer._id) ? [viewer, ...team] : team),
    [team, viewer],
  );
  // Names only: the server's names for the recording's team, then the roster.
  const speakerNames = call?.speaker_names;
  const roster = useMemo(() => callSpeakerRoster({ speaker_names: speakerNames }, teammates), [speakerNames, teammates]);
  const voices = !!call && !huddle && hasVoiceSpeakers(segments);
  const speakers = call?.speakers;
  const chips = useMemo(() => (voices ? recordingSpeakers(segments, speakers, roster) : []), [voices, segments, speakers, roster]);
  const [sheet, setSheet] = useState<SpeakerSheetTarget | null>(null);
  // The draft already shows the change; only a write that is truly lost says so
  // (a parked one is queued and delivers on the next drain).
  const saved = (p: unknown) =>
    Promise.resolve(p).catch((e) => {
      if (!isParkedDispatchError(e) && !wasDispatchFailureReported(e)) showNotice("Couldn't save who said that");
    });
  const store = () => useInboxStore.getState();
  const assign = (key: string, a: SpeakerAssignment) => saved(store().assignCallSpeaker(id!, key, a));
  const confirmVoice = (key: string) => {
    void Haptics.selectionAsync();
    void saved(store().confirmCallSpeaker(id!, key));
  };
  const pickSpeaker = (t: SpeakerSheetTarget, choice: SpeakerChoice) => {
    void Haptics.selectionAsync();
    if (t.kind === 'line') {
      const to = moveLineTarget(speakers, choice);
      if (to.key !== t.key) void saved(store().moveCallLineSpeaker(id!, t.seq, to.key));
      if (to.assign) void assign(to.key, to.assign);
      return;
    }
    const a = assignmentForVoice(speakers, choice);
    if (a) void assign(t.key, a);
  };
  const lineMenu = (item: any) =>
    showActionSheet(undefined, [
      ...(voices
        ? [{ label: 'Said by…', onPress: () => setSheet({ kind: 'line', key: item.speaker_id, seq: item.seq, text: item.text }) }]
        : []),
      { label: 'Copy text', onPress: () => void copyToClipboard(item.text) },
    ]);

  // The line the link named, marked until the person plays or taps.
  const focusIndex = (() => {
    if (!segments.length) return null;
    if (anchor?.kind === 'turns') {
      const i = segments.findIndex((s: any) => s.seq >= anchor.from_seq);
      return i >= 0 ? i : null;
    }
    return atMs !== null ? segmentAt(segments, atMs, { holdMs: Infinity })?.index ?? 0 : null;
  })();
  const focusSeq = focusIndex !== null ? segments[focusIndex]?.seq : null;
  const [marked, setMarked] = useState(true);
  const list = useRef<FlatList<any>>(null);
  // Following the newest line while the reader sits at the bottom
  // (lib/calls/transcriptFollow): their own scrolling stops it, scrolling
  // back down resumes it, and nothing moves while their finger is on it.
  const followState = useRef<TranscriptFollow>(FOLLOW_START);
  const [behind, setBehind] = useState(false);
  const listHeight = useRef(0);
  const contentHeight = useRef(0);
  const follow = live && focusIndex === null;
  const onFollow = (e: FollowEvent) => {
    followState.current = followStep(followState.current, e);
    setBehind(!followState.current.atEnd);
  };
  // To the measured bottom: scrollToEnd goes by the list's estimate, which
  // falls short of a long line that just arrived.
  const toNewest = () => list.current?.scrollToOffset({ offset: Math.max(0, contentHeight.current - listHeight.current), animated: false });
  // A clock in the notes: scroll to the first line it cites and mark it.
  const [jumpSeq, setJumpSeq] = useState<number | null>(null);
  const jumpTo = (seq: number) => {
    const i = segments.findIndex((s: any) => s.seq >= seq);
    if (i < 0) return;
    holdPart.current = false;
    setJumpSeq(segments[i].seq);
    setMarked(true);
    list.current?.scrollToIndex({ index: i, viewPosition: 0.3, animated: true });
  };
  // The part of the recap the link named. It sits in the list's header, whose
  // height keeps changing as what is above it arrives, so the screen stays on
  // it through every change of height until the reader touches the list.
  const head = useRef<RNView>(null);
  const part = useRef<RNView>(null);
  const holdPart = useRef(true);
  const landOnPart = () => {
    if (!holdPart.current || !part.current || !head.current) return;
    part.current.measureLayout(head.current, (_x, y) => {
      if (!holdPart.current) return;
      const end = Math.max(0, contentHeight.current - listHeight.current);
      list.current?.scrollToOffset({ offset: Math.min(Math.max(0, y - Spacing.lg), end), animated: false });
    });
  };
  const landed = useRef(false);
  useEffect(() => {
    if (landed.current || focusIndex === null) return;
    landed.current = true;
    // After the first layout, so the header above the lines has a height.
    requestAnimationFrame(() => list.current?.scrollToIndex({ index: focusIndex, viewPosition: 0.3, animated: false }));
  }, [focusIndex]);
  // The audio waits at the moment, not playing until asked.
  const seeked = useRef(false);
  useEffect(() => {
    const p = player.current;
    if (seeked.current || !p || atMs === null) return;
    seeked.current = true;
    try {
      p.seekTo(atMs / 1000);
      setPosition(atMs);
    } catch {}
  }, [url, atMs]);
  // The call's video, played by the phone itself: the same rows the web's
  // player reads (useCallRecordings: the call page's access check, URLs
  // presigned for a short window), and the same file the web would show at
  // this moment (videoAt), opened at its offset with a media fragment. The
  // viewer needs no session, which a sheet opened on the web page would
  // (it shares no cookies with the app, so a private call asks for a fresh
  // sign in). With no file at the moment, the call's web page is the way.
  const recs = useCallRecordings(call?.filmed ? id : null);
  const videoFiles = (recs?.recordings ?? []).map((r) => ({ ...r, id: r._id }));
  const atVideo = recs
    ? atMs !== null
      ? videoAt(videoFiles, recs.call_started_at, atMs)
      : (() => {
          const first = playableFiles(videoFiles).find((f) => f.kind === 'composite') ?? playableFiles(videoFiles)[0];
          return first ? { file: first, seconds: 0 } : null;
        })()
    : null;
  const videoUrl = atVideo?.file.url
    ? `${atVideo.file.url}#t=${Math.floor(atVideo.seconds)}`
    : call?.filmed
      ? buildEntityUrl('call', atMs !== null ? callRefId(String(call._id), null, atMs) : String(call._id))
      : null;

  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      <RNView style={styles.header}>
        <TouchableOpacity
          onPress={() => router.back()}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          activeOpacity={0.6}
        >
          <FontAwesome name="angle-left" size={24} color={Theme.textMuted} />
        </TouchableOpacity>
        <RNText style={styles.headerTitle} numberOfLines={1}>
          {title}
        </RNText>
      </RNView>
      {live && huddle ? (
        <RNView style={styles.liveBar}>
          <LivePulse color={Theme.green} size={7} />
          <RNText style={styles.liveText}>Live</RNText>
          <RNView style={{ flex: 1 }} />
          {room ? <LiveRoomAction row={room} /> : null}
        </RNView>
      ) : null}

      {call === undefined ? (
        <RNView style={styles.center}>
          <ActivityIndicator color={Theme.textMuted0} />
        </RNView>
      ) : call === null ? (
        <RNView style={styles.center}>
          <RNText style={styles.hint}>This call is not yours to open.</RNText>
        </RNView>
      ) : (
        <FlatList
          ref={list}
          data={segments}
          // A voice renamed changes no line, only who each line resolves to.
          extraData={chips}
          onScrollToIndexFailed={(info) => {
            // Lines not measured yet: land near, then exactly once they are.
            list.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false });
            setTimeout(() => list.current?.scrollToIndex({ index: info.index, viewPosition: 0.3, animated: false }), 60);
          }}
          keyExtractor={(s: any) => String(s.seq)}
          // Only the reader's own scrolling decides: the follow's scrolls land
          // short of a line not measured yet, and must not stop the follow.
          onTouchStart={() => (holdPart.current = false)}
          onScrollBeginDrag={() => onFollow({ kind: 'begin' })}
          onScrollEndDrag={(e) => onFollow({ kind: 'release', metrics: metricsOf(e), velocityY: e.nativeEvent.velocity?.y ?? 0 })}
          onMomentumScrollBegin={() => onFollow({ kind: 'momentumBegin' })}
          onMomentumScrollEnd={(e) => onFollow({ kind: 'settle', metrics: metricsOf(e) })}
          onLayout={(e) => (listHeight.current = e.nativeEvent.layout.height)}
          onContentSizeChange={(_w, h) => {
            contentHeight.current = h;
            if (shouldSnap(follow, followState.current)) toNewest();
            landOnPart();
          }}
          // A row measured above the reader (or the header growing) must not
          // move the line they are reading: hold the first visible row.
          maintainVisibleContentPosition={HOLD_FIRST_ROW}
          contentContainerStyle={styles.listContent}
          ListHeaderComponent={
            <RNView ref={head} collapsable={false}>
            <RNView style={[styles.head, styles.headTop]}>
              <RNText style={styles.when}>
                {/* Seconds are noise on a line about a meeting. */}
                {new Date(call.started_at).toLocaleString(undefined, {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                })}
                {call.ended_at ? `  ·  ${formatCallTime(call.ended_at - call.started_at)}` : ''}
              </RNText>

              {url ? (
                <RNView style={styles.player}>
                  <TouchableOpacity
                    onPress={() => {
                      setMarked(false);
                      toggle();
                    }}
                    style={styles.playBtn} activeOpacity={0.7}>
                    <FontAwesome name={playing ? 'pause' : 'play'} size={16} color="#fff" />
                  </TouchableOpacity>
                  <RNText style={styles.playerTime}>{formatCallTime(position)}</RNText>
                  <RNText style={styles.playerHint} maxFontSizeMultiplier={CHROME_FONT_CAP}>
                    Tap any line to jump there
                  </RNText>
                </RNView>
              ) : null}

            </RNView>

            {/* Edge to edge, so the chips scroll under the screen's edges. */}
            {chips.length ? (
              <RNView style={styles.speakerRow}>
                <SpeakerRow chips={chips} onOpen={(key) => setSheet({ kind: 'voice', key })} onConfirm={confirmVoice} />
              </RNView>
            ) : null}

            <RNView style={[styles.head, styles.headRest]}>
              {videoUrl ? (
                <RNView style={styles.videoNote}>
                  <RNText style={[styles.hint, styles.videoText]}>
                    {atVideo
                      ? atMs !== null
                        ? `This call has video. Plays in a viewer at ${formatCallTime(atMs)}.`
                        : 'This call has video. Plays in a viewer.'
                      : atMs !== null
                        ? `This call has video. It plays on the web, at ${formatCallTime(atMs)}.`
                        : 'This call has video. It plays on the web.'}
                  </RNText>
                  <TouchableOpacity onPress={() => void openWebPage(videoUrl)} activeOpacity={0.6} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                    <RNText style={styles.videoLink}>Open video</RNText>
                  </TouchableOpacity>
                </RNView>
              ) : null}

              {waiting ? (
                <RNView style={styles.waiting}>
                  <RNText style={styles.waitingTitle}>{waiting.title}</RNText>
                  <RNText style={styles.hint}>{waiting.detail}</RNText>
                </RNView>
              ) : null}

              {call.summary ? (
                <RNView ref={anchor?.kind === 'summary' ? part : undefined} collapsable={false} style={styles.block}>
                  <RNText style={styles.blockLabel}>SUMMARY</RNText>
                  <RNText style={styles.summary}>{call.summary}</RNText>
                </RNView>
              ) : null}

              {call.action_items?.length ? (
                <RNView style={styles.block}>
                  <RNText style={styles.blockLabel}>ACTION ITEMS</RNText>
                  {call.action_items.map((a: string, i: number) => (
                    <RNView
                      key={i}
                      ref={anchor?.kind === 'action' && anchor.index === i ? part : undefined}
                      collapsable={false}
                      style={[styles.actionRow, anchor?.kind === 'action' && anchor.index === i && styles.actionHere]}
                    >
                      <RNText style={styles.actionBullet}>·</RNText>
                      <RNText style={styles.action}>{a}</RNText>
                    </RNView>
                  ))}
                </RNView>
              ) : null}

              {call.summary && segments.length ? (
                <CallNotesBlock
                  notes={call.notes ?? null}
                  status={call.notes_status}
                  segments={segments}
                  onJump={jumpTo}
                  callRef={callPathRef(call)}
                  focusTopic={anchor?.kind === 'topic' ? anchor.index : null}
                  focusRef={part}
                />
              ) : null}

              {segments.length ? (
                <RNText style={[styles.blockLabel, styles.transcriptLabel]}>TRANSCRIPT</RNText>
              ) : null}
            </RNView>
            </RNView>
          }
          renderItem={({ item, index }: { item: any; index: number }) => {
            const here = (position >= item.t0 && position < item.t1) || (marked && !playing && item.seq === (jumpSeq ?? focusSeq));
            // A line names who said it when the speaker changes: a huddle's
            // members, and a voice note's voices once they were told apart.
            // A legacy recording is one microphone and names nobody.
            const turn = segments[index - 1]?.speaker_id !== item.speaker_id;
            const who = voices && turn ? resolveLineSpeaker(item, speakers, roster) : null;
            const speaker = huddle && turn ? speakerShortName(item.speaker_name, item.speaker_id) : null;
            return (
              <>
              {who ? (
                <TouchableOpacity
                  onPress={() => setSheet({ kind: 'voice', key: who.key })}
                  activeOpacity={0.6}
                  style={styles.turnHead}
                  accessibilityRole="button"
                  accessibilityLabel={`${who.suggested ? `Maybe ${who.name}` : who.name}. Change who this is`}
                >
                  <RNText style={[styles.speaker, styles.turnName, { color: speakerTint(Theme, who.key) }, who.suggested && styles.turnSuggested]}>
                    {who.suggested ? `${who.name}?` : who.name}
                  </RNText>
                </TouchableOpacity>
              ) : speaker ? (
                <RNText style={[styles.speaker, { color: (Theme as any)[speakerColor(String(item.speaker_id)).replace('text-sol-', '')] }]}>
                  {speaker}
                </RNText>
              ) : null}
              <TouchableOpacity
                style={[styles.line, here && styles.lineHere]}
                onPress={() => {
                  setMarked(false);
                  seekTo(item.t0);
                }}
                onLongPress={() => lineMenu(item)}
                activeOpacity={0.6}
                disabled={!url && !voices}
              >
                <RNText style={styles.lineTime}>{formatCallTime(item.t0)}</RNText>
                <RNText style={styles.lineText}>{item.text}</RNText>
              </TouchableOpacity>
              </>
            );
          }}
        />
      )}
      {follow && behind ? (
        <TouchableOpacity
          style={[styles.newest, { bottom: insets.bottom + Spacing.md }]}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel="Jump to the newest line"
          onPress={() => {
            followState.current = FOLLOW_START;
            setBehind(false);
            toNewest();
          }}
        >
          <FontAwesome name="arrow-down" size={11} color={Theme.text} />
          <RNText style={styles.newestText} maxFontSizeMultiplier={CHROME_FONT_CAP}>Newest</RNText>
        </TouchableOpacity>
      ) : null}
      <SpeakerSheet
        target={sheet}
        chips={chips}
        teammates={teammates}
        onPick={pickSpeaker}
        onConfirm={confirmVoice}
        onClose={() => setSheet(null)}
      />
    </SafeAreaView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: Theme.bg },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: Theme.borderLight,
    backgroundColor: Theme.bgAlt,
  },
  headerTitle: { flex: 1, fontSize: FontSize.lg, fontWeight: '600', color: Theme.text },
  liveBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: Theme.borderLight,
  },
  newest: {
    position: 'absolute',
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: Spacing.md,
    paddingVertical: 8,
    borderRadius: BorderRadius.pill,
    backgroundColor: Theme.bgHighlight,
    borderWidth: 1,
    borderColor: Theme.borderLight,
  },
  newestText: { fontSize: FontSize.sm, fontWeight: '600', color: Theme.text },
  liveText: { fontSize: FontSize.sm, fontWeight: '600', color: Theme.green, fontVariant: ['tabular-nums'] },
  speaker: {
    fontSize: FontSize.sm,
    fontWeight: '600',
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.md,
  },
  turnHead: { alignSelf: 'flex-start' },
  turnName: { paddingBottom: 2 },
  turnSuggested: { fontStyle: 'italic', fontWeight: '400' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: Spacing.xxl },

  listContent: { paddingBottom: Spacing.xxxl },
  head: { padding: Spacing.lg, gap: Spacing.lg },
  headTop: { paddingBottom: 0 },
  headRest: { paddingTop: Spacing.lg },
  speakerRow: { paddingTop: Spacing.lg },
  when: { fontSize: FontSize.xs, color: Theme.textMuted0 },

  player: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    backgroundColor: Theme.bgAlt,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
  },
  playBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: Theme.accentAmber,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playerTime: { fontSize: FontSize.md, color: Theme.text, fontVariant: ['tabular-nums'] },
  playerHint: { flex: 1, fontSize: FontSize.xs, color: Theme.textMuted0, textAlign: 'right' },

  waiting: {
    backgroundColor: Theme.bgInset,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
    gap: Spacing.xs,
  },
  waitingTitle: { fontSize: FontSize.sm, fontWeight: '600', color: Theme.text },
  hint: { fontSize: FontSize.sm, color: Theme.textMuted, lineHeight: 18 },
  videoNote: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    backgroundColor: Theme.bgInset,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
  },
  videoText: { flex: 1 },
  videoLink: { fontSize: FontSize.sm, fontWeight: '600', color: Theme.blue },

  block: { gap: Spacing.sm },
  blockLabel: { fontSize: FontSize.xs, color: Theme.textMuted0, letterSpacing: 1 },
  transcriptLabel: { paddingTop: Spacing.sm },
  summary: { fontSize: FontSize.md, color: Theme.text, lineHeight: 22 },
  actionRow: { flexDirection: 'row', gap: Spacing.sm },
  actionHere: { backgroundColor: Theme.bgHighlight, borderRadius: BorderRadius.sm },
  actionBullet: { fontSize: FontSize.md, color: Theme.accentAmber },
  action: { flex: 1, fontSize: FontSize.md, color: Theme.text, lineHeight: 22 },

  line: {
    flexDirection: 'row',
    gap: Spacing.md,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
  },
  lineHere: { backgroundColor: Theme.bgHighlight },
  lineTime: {
    fontSize: FontSize.xs,
    color: Theme.textMuted0,
    fontVariant: ['tabular-nums'],
    paddingTop: 3,
    width: 48,
  },
  lineText: { flex: 1, fontSize: FontSize.md, color: Theme.text, lineHeight: 22 },
}));
