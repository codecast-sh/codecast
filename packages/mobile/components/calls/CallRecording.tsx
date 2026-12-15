import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useRouter } from "expo-router";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import { useQuery } from "convex/react";
import { useInboxStore, useMyUserId } from "@codecast/web/store/inboxStore";
import { roomRecordingLive, type RoomRecordingFields } from "@codecast/web/lib/calls/roomRecordingFields";
import { owedStopNotice, RECORD_ASK, RECORDING_SAVING_WORDS, RECORDING_SHARED_WORDS, RECORDING_STARTED_TITLE, roomRunWatch, stopNoticeCard, useRoomRecordingEnded, watchRoomRun, type StopNoticeCard } from "@codecast/web/lib/calls/roomRecordingEnd";
import { pressRoomRecording, pressedRunOf, useRecordingCooling } from "@codecast/web/lib/calls/recordingPress";
import { useRoomTranscribeOff, useRoomWordsPublic } from "@codecast/web/hooks/useRoomTranscribeOff";
import { useCoarseNow } from "@codecast/web/hooks/useCoarseNow";
import { formatCallTime } from "@codecast/shared/entities";
import { isRecordingFilming } from "@codecast/shared/contracts";
import { mobileRouteForUrl } from "@/lib/linkRoutes";
import { openAppRoute } from "@/lib/links";
import { api } from "@codecast/convex/convex/_generated/api";
import { Text } from "@/components/Themed";
import { CHROME_FONT_CAP, SolarizedLight as Theme } from "@/constants/Theme";
import { LivePulse } from "@/components/calls/LiveRooms";
import { recNoticeStyles } from "@/components/calls/RecordingNotice";
import { useConfirmStopRecording, useRecordingField, useRoomRecordingMark } from "@/lib/calls/recordingMark";
import { appAlert } from "@/lib/popups";
import { Captions } from "@/components/calls/CallControls";
import { styles } from "@/components/calls/callStageStyles";

// The room is being recorded (convex callRecordings, filmed on LiveKit's
// servers): the same red REC every other call surface wears, read off the
// room's callRooms row (the store's one home for it, fed with the live rooms
// by the sync bridge), so it costs no query of its own and works against a
// server that predates recording (the flag is simply absent). Anyone in the
// call may start it or stop it, so the mark's place offers exactly that.
// Stops this phone has told its person about, by stopNoticeKey: collapsing
// the call screen and coming back does not say one twice.
export const toldStops = new Set<string>();
export const stopTold = (key: string) => toldStops.has(key);

/** The web's wait after a stop (recordingPress useRecordingCooling), read
 *  off the room's row. */
export function useRoomRecordingCooling(roomKey: string | null): boolean {
  return useRecordingCooling(useRecordingField(roomKey, "recording_status"), useRecordingField(roomKey, "recording_stop_requested_at"));
}

/** Start recording for everyone, asked first: the room is filmed and every
 *  person in it is told, so it is never one stray tap. The press is the
 *  web's (lib/calls/recordingPress): the mark moves the moment Record is
 *  tapped, one press per room is in flight, and a press that does not land
 *  is undone and said. */
export function useConfirmStartRecording(roomKey: string | null): () => void {
  return () =>
    appAlert(RECORD_ASK.title, RECORD_ASK.lines(roomKey).join("\n\n"), [
      { text: "Cancel", style: "cancel" },
      {
        text: RECORD_ASK.record,
        onPress: () => {
          if (!roomKey) return;
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          void pressRoomRecording(roomKey, true, (message) => appAlert("Couldn't start recording", message));
        },
      },
    ]);
}

export function RecordingBadge({ roomKey, canStart }: { roomKey: string | null; canStart: boolean }) {
  const recording = isRecordingFilming(useRoomRecordingMark(roomKey).status);
  // The file's time 0; null while the room is still starting to be filmed.
  const startedAt = useRecordingField(roomKey, "recording_started_at");
  // The run's video goes out with the call's public link: said on the mark
  // itself, since a phone has no tooltip to carry it (the web's
  // RecordingMark says it in its title).
  const shared = !!useRecordingField(roomKey, "recording_video_shared");
  const cooling = useRoomRecordingCooling(roomKey);
  const confirmStop = useConfirmStopRecording(roomKey);
  if (!recording) {
    if (!canStart) return null;
    // The last run is still being written: said where REC was, still and
    // grey (red means filming now). Starting a run lives in "more".
    if (!cooling) return null;
    return (
      <View style={[styles.recordBtn, styles.recordBtnQuiet]} accessibilityLabel={RECORDING_SAVING_WORDS}>
        <View style={[styles.recordDot, styles.recordDotOff]} />
        <Text style={styles.recordText} maxFontSizeMultiplier={CHROME_FONT_CAP}>saving</Text>
      </View>
    );
  }
  return (
    <Pressable
      onPress={confirmStop}
      hitSlop={8}
      style={({ pressed }) => [styles.recBadge, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel={`${RECORDING_STARTED_TITLE}.${shared ? ` ${RECORDING_SHARED_WORDS}` : ""} Tap to stop it`}
    >
      <LivePulse color={Theme.red} size={6} />
      <Text style={styles.recText} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>REC</Text>
      {shared && <PublicGlyph color={Theme.red} />}
      {startedAt ? <RecordingClock startedAt={startedAt} /> : null}
    </Pressable>
  );
}

/** Time filmed so far, read the way the web's RecordingMark reads it (the
 *  shared formatCallTime on the shared one-second clock), so a person can
 *  tell a recording that began a moment ago from one an hour old before
 *  deciding to stop it. Its own component, so only the clock re-renders. */
export function RecordingClock({ startedAt }: { startedAt: number }) {
  const now = useCoarseNow(1000);
  return <Text style={[styles.recText, styles.recClock]} maxFontSizeMultiplier={CHROME_FONT_CAP}>{formatCallTime(Math.max(0, now - startedAt))}</Text>;
}

// The room's words are being transcribed: a live record and the room not
// switched off, the rule the web stage's thread dot follows (green there,
// green here). The same getLive question Captions asks, so one subscription
// answers both. Quiet: a fact about the room, not a control.
export function useRoomTranscribing(roomKey: string | null): { on: boolean; public: boolean } {
  const live = useQuery(api.transcripts.getLive, roomKey ? { room_key: roomKey, tail: 3 } : "skip");
  const off = useRoomTranscribeOff(roomKey);
  // The words reach anyone with the call's public link as they are said.
  const wordsPublic = useRoomWordsPublic(roomKey);
  // A record Record made with nobody scribing it yet (started_by null) holds
  // no words until a client claims it.
  return { on: !!live && !!live.started_by && !off, public: wordsPublic };
}

/** A chip's "public": a globe, where the web's tooltip would say it in words
 *  (the chip's accessibility label still does). A phone's header has no room
 *  for the word beside REC and transcribing on an SE-sized screen. */
export function PublicGlyph({ color }: { color: string }) {
  return <Ionicons name="globe-outline" size={10} color={color} style={styles.publicGlyph} />;
}

/** How a run ended, said to everyone in the room (the words and the rule
 *  the web's notice uses: lib/calls/roomRecordingEnd): who stopped it or why
 *  it stopped by itself, and where the video went, with a way to open it.
 *  Whoever pressed Stop is not told they stopped it, only where the file
 *  went once it lands, and whoever pressed Record for a run LiveKit refused
 *  is told why, even though the REC mark never came on. A run that stopped
 *  by itself while the huddle goes on (it failed, hit a limit, the room
 *  stood empty) stays until it is dismissed, and offers to record again;
 *  the rest go by themselves (stopNoticeCard, the web's rule). */
export function RecordingEndNotice({ roomKey }: { roomKey: string | null }) {
  const router = useRouter();
  const me = useMyUserId();
  const filming = isRecordingFilming(useRoomRecordingMark(roomKey).status);
  const unavailable = useRecordingField(roomKey, "recording_unavailable");
  const confirmStart = useConfirmStartRecording(roomKey);
  const status = useRecordingField(roomKey, "recording_status");
  const runId = useRecordingField(roomKey, "recording_run_id");
  const end = useRoomRecordingEnded(roomKey);
  const watch = useRef(roomRunWatch(null));
  const [card, setCard] = useState<StopNoticeCard | null>(null);
  useEffect(() => {
    if (watch.current.room !== roomKey) {
      watch.current = roomRunWatch(roomKey);
      setCard(null);
    }
    if (!roomKey) return;
    const row = (useInboxStore.getState().callRooms as any)?.[roomKey] as RoomRecordingFields | undefined;
    const { running } = watchRoomRun(watch.current, roomRecordingLive(row) ?? null, end, pressedRunOf(roomKey), stopTold, Date.now());
    // A newer run is the news now; the last one's line goes.
    if (running) setCard(null);
    const owed = owedStopNotice(watch.current, end, me, stopTold, Date.now());
    if (!owed || owed.how === "wait") return;
    if (watch.current.stop === owed.stop) watch.current.stop = null;
    if (owed.how === "drop") return;
    toldStops.add(owed.key);
    const next = stopNoticeCard(owed.how, owed.end, me);
    setCard(next);
    if (next.failed || next.sticky) void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
  }, [roomKey, status, runId, end?.run_id, end?.status, me]);
  useEffect(() => {
    if (!card || card.sticky || card.failed) return;
    const timer = setTimeout(() => setCard((cur) => (cur === card ? null : cur)), 10_000);
    return () => clearTimeout(timer);
  }, [card]);
  if (!card) return null;
  const route = card.href ? mobileRouteForUrl(card.href) : null;
  // Somebody already pressed again, or LiveKit is refusing every recording:
  // the old run's card has nothing to offer but itself.
  const again = card.sticky && !unavailable && !filming;
  return (
    <View style={[recNoticeStyles.recNotice, card.failed ? recNoticeStyles.recNoticeFailed : recNoticeStyles.recNoticeEnded]} accessibilityRole="alert">
      <View style={[recNoticeStyles.recNoticeDot, { backgroundColor: card.failed ? Theme.orange : Theme.textDim }]} />
      <View style={recNoticeStyles.recNoticeBody}>
        <Text style={recNoticeStyles.recNoticeTitle}>{card.title}</Text>
        {!!card.body && <Text style={recNoticeStyles.recNoticeText}>{card.body}</Text>}
        <View style={recNoticeStyles.recNoticeActions}>
          <Pressable onPress={() => setCard(null)} hitSlop={6} style={({ pressed }) => [recNoticeStyles.recNoticeBtn, pressed && styles.pressed]}>
            <Text style={recNoticeStyles.recNoticeBtnText}>Got it</Text>
          </Pressable>
          {again && (
            // The card stays while the question is up: a Cancel there keeps
            // it, and the run the answer starts clears it (a newer run is
            // the news).
            <Pressable
              onPress={confirmStart}
              hitSlop={6}
              style={({ pressed }) => [recNoticeStyles.recNoticeBtn, pressed && styles.pressed]}
              accessibilityLabel="Record this call again for everyone"
            >
              <Text style={[recNoticeStyles.recNoticeBtnText, { color: Theme.red }]}>Record again</Text>
            </Pressable>
          )}
          {route && (
            <Pressable
              onPress={() => {
                setCard(null);
                openAppRoute(router, route);
              }}
              hitSlop={6}
              style={({ pressed }) => [recNoticeStyles.recNoticeBtn, pressed && styles.pressed]}
              accessibilityLabel="Open the call at the recording"
            >
              <Text style={recNoticeStyles.recNoticeBtnText}>Open</Text>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}
