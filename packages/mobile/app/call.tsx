import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Animated,
  BackHandler,
  Image,
  KeyboardAvoidingView,
  PixelRatio,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import { useQuery } from "convex/react";
import { useInboxStore, useMyUserId } from "@codecast/web/store/inboxStore";
import { roomRecordingLive, type RoomRecordingFields } from "@codecast/web/lib/calls/roomRecordingFields";
import {
  owedStopNotice,
  RECORD_ASK,
  RECORDING_SAVING_WORDS,
  RECORDING_SHARED_WORDS,
  RECORDING_STARTED_TITLE,
  TRANSCRIPT_SHARED_WORDS,
  roomRunWatch,
  stopNoticeCard,
  useRoomRecordingEnded,
  watchRoomRun,
  type StopNoticeCard,
} from "@codecast/web/lib/calls/roomRecordingEnd";
import { pressRoomRecording, pressedRunOf, useRecordingCooling } from "@codecast/web/lib/calls/recordingPress";
import { useRoomTranscribeOff, useRoomWordsPublic } from "@codecast/web/hooks/useRoomTranscribeOff";
import { useOutgoingRings, useRoomDescription } from "@codecast/web/hooks/useCallRoom";
import { useCoarseNow } from "@codecast/web/hooks/useCoarseNow";
import { teamMembersOf } from "@codecast/web/lib/activeTeam";
import type { ThreadRow } from "@codecast/web/components/calls/roomThreadModel";
import { formatCallTime } from "@codecast/shared/entities";
import { getLivekit } from "@/lib/calls/livekitNative";
import {
  guestIdFromIdentity,
  isRecordingFilming,
  markedName,
  parseRoomKey,
} from "@codecast/shared/contracts";
import { mobileRouteForUrl } from "@/lib/linkRoutes";
import { openAppRoute } from "@/lib/links";

// VideoTrack from the guarded native module: on a binary without the LiveKit
// natives it is null and the stage renders avatars only (joinCall refuses to
// connect there anyway, so no video track can exist).
// Resolved at render, so the route module does not load LiveKit at boot.
function VideoTrack(props: any) {
  const View = getLivekit()?.VideoTrack as any;
  return View ? <View {...props} /> : null;
}
import { Track } from "livekit-client";
import { api } from "@codecast/convex/convex/_generated/api";
import { Text } from "@/components/Themed";
import { StatusBar } from "expo-status-bar";
// The call stage is always dark (Solarized base03), whatever the app scheme:
// its `Theme.bgAlt` reads are light-on-dark contrast, so pin the light palette.
import { CHROME_FONT_CAP, SolarizedLight as Theme, useTheme } from "@/constants/Theme";
import {
  flipCamera,
  getCallSnapshot,
  getRoom,
  joinCall,
  leaveCall,
  ringInto,
  setCamera,
  setMuted,
  setSpeaker,
  subscribeCall,
  type CallSnapshot,
} from "@/lib/calls/callManager";
import { RingBanner, useIncomingRing, type RingRow } from "@/components/calls/CallOverlay";
import { LivePulse } from "@/components/calls/LiveRooms";
import { acceptInvite, declineInvite } from "@/lib/calls/callManager";
import { stopRinging } from "@/lib/calls/ringtone";
import { GuestDoor, useGuestInvite, useGuestRemover } from "@/components/calls/GuestDoor";
import { RecordingNotice, recNoticeStyles } from "@/components/calls/RecordingNotice";
import { useConfirmStopRecording, useRecordingField, useRoomRecordingMark } from "@/lib/calls/recordingMark";
import { appAlert, showActionSheet, type SheetItem } from "@/lib/popups";
import { boardButtonRoom, callBoardRoute } from "@/lib/calls/callBoardRoute";
import { CallThread } from "@/components/calls/CallThread";
import { useCallThreadUnread } from "@/components/calls/useCallThreadUnread";
import { FadeGradient } from "@/components/CollapsibleBody";
import { useKeyboardUp } from "@/components/chat/ChatComposerBar";
import { STAGE_GAP, stageGrid, stageMode, type Box } from "@/lib/calls/stageLayout";

// The call stage, phone-shaped. The same design intents as the web stage,
// re-derived for a hand-held portrait screen:
//   1. The header says WHERE: the room's name, how many are in it, and the
//      REC mark while it is filmed.
//   2. The people fill the stage. Alone, your own tile does; with others,
//      they share it in the grid that gives each the most room and you float
//      in a corner, the way a phone call shows you. A tapped face, or a
//      shared screen, takes the stage and the rest wait in a strip under it.
//   3. Captions ride a lane of their own under the stage while the huddle is
//      transcribed, left-aligned with the speaker first, the way a
//      transcript reads.
//   4. The thread is a sheet under the faces, not a screen over them: the
//      call stays in view while you read and type (the web's rail).
//   5. One thumb row of controls: mute · camera · audio · thread · more ·
//      leave. Everything rarer is behind "more". Backgrounding the app does
//      NOT leave the call (UIBackgroundModes audio keeps it alive): leaving
//      is always the red button.
export default function CallScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const call = useSyncExternalStore(subscribeCall, getCallSnapshot, getCallSnapshot);

  // The stage exists only while a call does; a call ending (any path) closes it.
  useEffect(() => {
    if (call.phase === "idle") router.back();
  }, [call.phase, router]);

  const ring = useIncomingRing();
  const onJoinRing = (r: RingRow) => {
    stopRinging();
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    void acceptInvite(String(r._id), r.room_key);
  };
  const onDeclineRing = (r: RingRow) => {
    stopRinging();
    void declineInvite(String(r._id));
  };

  const connected = call.phase === "connected";
  const [threadOpen, setThreadOpen] = useState(false);
  const thread = useCallThreadUnread(connected ? call.roomKey : null, threadOpen);
  const transcribing = useRoomTranscribing(call.roomKey);
  // Typing in the thread: the faces fold away so the lines get the room.
  const typing = useKeyboardUp(threadOpen);
  const addPeople = useAddPeople(call);
  const more = useMoreSheet(call, transcribing.on, addPeople);
  const toggleThread = () => {
    void Haptics.selectionAsync();
    setThreadOpen((o) => !o);
  };
  // Android's back closes the open thread before it folds the call away.
  useEffect(() => {
    if (!threadOpen) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      setThreadOpen(false);
      return true;
    });
    return () => sub.remove();
  }, [threadOpen]);

  // A failed join is not a call: no controls, no captions — the reason, a
  // retry, and a way out. (The pill says "huddle failed" for the same phase.)
  if (call.phase === "error") {
    return (
      <View style={[styles.root, { paddingTop: insets.top }]}>
        <StatusBar style="light" />
        <View style={styles.header}>
          <Text style={styles.headerTitle} maxFontSizeMultiplier={CHROME_FONT_CAP}>huddle</Text>
        </View>
        <View style={styles.errorStage}>
          <Ionicons name="alert-circle-outline" size={34} color={Theme.orange} />
          <Text style={styles.errorTitle}>Couldn't join</Text>
          <Text style={styles.errorText}>{call.error ?? "Something went wrong."}</Text>
          <View style={styles.errorActions}>
            {call.roomKey && (
              <Pressable
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                  void joinCall(call.roomKey!);
                }}
                style={({ pressed }) => [styles.errorBtn, styles.errorBtnPrimary, pressed && styles.pressed]}
                accessibilityLabel="Try again"
              >
                <Text style={styles.errorBtnPrimaryText}>Try again</Text>
              </Pressable>
            )}
            <Pressable
              onPress={() => void leaveCall()}
              style={({ pressed }) => [styles.errorBtn, pressed && styles.pressed]}
              accessibilityLabel="Close"
            >
              <Text style={styles.errorBtnText}>Close</Text>
            </Pressable>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      {/* The stage is always dark, so the clock and battery are light on any phone scheme. */}
      <StatusBar style="light" />
      <RingBanner ring={ring} top={insets.top + 6} onJoin={onJoinRing} onDecline={onDeclineRing} switching />
      <StageHeader call={call} transcribing={transcribing} onCollapse={() => router.back()} />
      <RecordingNotice roomKey={call.roomKey} />
      <RecordingEndNotice roomKey={call.roomKey} />
      <GuestDoor roomKey={call.roomKey} />

      <View style={threadOpen ? undefined : styles.flex1}>
        {!(threadOpen && typing) && <Stage call={call} compact={threadOpen} onAddPeople={addPeople} />}
        {!threadOpen && <AgentPeek row={thread.latest} onOpen={toggleThread} />}
      </View>

      {threadOpen && call.roomKey ? (
        <ThreadSheet
          roomKey={call.roomKey}
          rows={thread.rows}
          call={call}
          transcribing={transcribing.on}
          onClose={toggleThread}
        />
      ) : (
        <>
          <Captions roomKey={call.roomKey} on={transcribing.on} />
          {call.error && (
            <View style={styles.errorBar}>
              <Ionicons name="warning-outline" size={13} color={Theme.orange} />
              <Text style={styles.errorBarText} maxFontSizeMultiplier={CHROME_FONT_CAP}>{call.error}</Text>
            </View>
          )}
          <View style={[styles.controls, { paddingBottom: Math.max(insets.bottom, 12) }]}>
            <ControlButton
              icon={call.muted ? "mic-off" : "mic"}
              tone={call.pending === "mic" ? "idle" : call.muted ? "danger" : "idle"}
              disabled={call.pending === "mic"}
              label={call.pending === "mic" ? "asking…" : call.muted ? "unmute" : "mute"}
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                void setMuted(!call.muted);
              }}
            />
            <ControlButton
              icon={call.cameraOn ? "videocam" : "videocam-off"}
              tone={call.cameraOn && call.pending !== "camera" ? "on" : "idle"}
              disabled={call.pending === "camera"}
              label={call.pending === "camera" ? "asking…" : "camera"}
              onPress={() => {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                void setCamera(!call.cameraOn);
              }}
            />
            <ControlButton
              icon={call.speakerOn ? "volume-high" : "ear"}
              tone={call.speakerOn ? "on" : "idle"}
              label={call.speakerOn ? "speaker" : "earpiece"}
              onPress={() => {
                void Haptics.selectionAsync();
                void setSpeaker(!call.speakerOn);
              }}
            />
            <ControlButton
              icon="chatbubble-ellipses"
              tone="idle"
              disabled={!connected}
              label="thread"
              badge={thread.unread}
              badgeAgent={!!thread.latest?.agent}
              dot={transcribing.on}
              onPress={toggleThread}
              a11y={
                (thread.unread > 0 ? `Open the thread, ${thread.unread} new line${thread.unread === 1 ? "" : "s"}` : "Open the thread") +
                (transcribing.on ? `. This call is being transcribed.${transcribing.public ? ` ${TRANSCRIPT_SHARED_WORDS}` : ""}` : "")
              }
            />
            <ControlButton icon="ellipsis-horizontal" tone="idle" disabled={!connected} label="more" onPress={more} a11y="More: add people, guest link, board, transcription, recording" />
            <ControlButton
              icon="call"
              tone="leave"
              label="leave"
              onPress={() => {
                void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
                void leaveCall();
              }}
            />
          </View>
        </>
      )}
    </View>
  );
}

/** WHERE this is: collapse, the room's name with how many are in it, and
 *  the room's facts (filmed, transcribed, public) on the right. */
function StageHeader({
  call,
  transcribing,
  onCollapse,
}: {
  call: CallSnapshot;
  transcribing: { on: boolean; public: boolean };
  onCollapse: () => void;
}) {
  const { label } = useRoomDescription(call.roomKey);
  const count = call.participants.length;
  const sub =
    call.phase === "connecting"
      ? "connecting…"
      : call.reconnecting
        ? "reconnecting…"
        : `${count} in the call`;
  return (
    <View style={styles.header}>
      <Pressable
        hitSlop={10}
        onPress={onCollapse}
        style={({ pressed }) => [styles.collapseBtn, pressed && styles.pressed]}
        accessibilityRole="button"
        accessibilityLabel="Collapse. The call continues"
      >
        <Ionicons name="chevron-down" size={20} color={Theme.bgAlt} />
      </Pressable>
      <View style={styles.headerTitles}>
        <Text style={styles.headerTitle} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>
          {label || "huddle"}
        </Text>
        <View style={styles.headerSubRow}>
          <Text style={[styles.headerSub, call.reconnecting && { color: Theme.yellow, opacity: 1 }]} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>
            {sub}
          </Text>
          {transcribing.on && call.phase === "connected" && (
            <View style={styles.headerFact} accessibilityLabel={`This call is being transcribed.${transcribing.public ? ` ${TRANSCRIPT_SHARED_WORDS}` : ""}`}>
              <View style={styles.greenDot} />
              <Text style={[styles.headerSub, { color: Theme.green, opacity: 1 }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>
                transcribing
              </Text>
              {transcribing.public && <Ionicons name="globe-outline" size={10} color={Theme.green} />}
            </View>
          )}
        </View>
      </View>
      <RecordingBadge roomKey={call.roomKey} canStart={call.phase === "connected"} />
    </View>
  );
}

type Person = CallSnapshot["participants"][number];
type CamRef = { participant: any; publication: any; source: any };
type ScreenTile = { id: string; ref: CamRef; owner: string; isLocal: boolean };

/** Track references, straight from the Room (the snapshot's participants
 *  carry flags; the video objects live on the Room itself). */
function useStageTracks(call: CallSnapshot): { cams: Map<string, CamRef>; screen: ScreenTile | null } {
  const room = getRoom();
  return useMemo(() => {
    const cams = new Map<string, CamRef>();
    let screen: ScreenTile | null = null;
    if (room) {
      for (const p of [room.localParticipant, ...room.remoteParticipants.values()]) {
        const scr = p.getTrackPublication(Track.Source.ScreenShare);
        if (!screen && scr?.track && (p.isLocal || scr.isSubscribed)) {
          screen = { id: `screen:${p.identity}`, ref: { participant: p, publication: scr, source: Track.Source.ScreenShare }, owner: p.name || p.identity, isLocal: p.isLocal };
        }
        const cam = p.getTrackPublication(Track.Source.Camera);
        if (cam?.track && !cam.isMuted && (p.isLocal || cam.isSubscribed)) {
          cams.set(p.identity, { participant: p, publication: cam, source: Track.Source.Camera });
        }
      }
    }
    return { cams, screen };
    // call.participants is the change signal for track topology.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, call.participants]);
}

/** The people. Grid, focus or alone (lib/calls/stageLayout), or, with the
 *  thread open, one strip of small tiles so the sheet gets the screen. */
function Stage({ call, compact, onAddPeople }: { call: CallSnapshot; compact: boolean; onAddPeople: () => void }) {
  const [box, setBox] = useState<Box | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const { cams, screen } = useStageTracks(call);
  const speaking = useMemo(() => new Set(call.speaking), [call.speaking]);
  const removeGuest = useGuestRemover(call.roomKey);
  const { ringingLine, settledLine } = useOutgoingRings(call.roomKey);
  const self = call.participants.find((p) => p.isLocal) ?? null;
  const remotes = call.participants.filter((p) => !p.isLocal);
  // One or two others: you float in the corner, the way a phone call shows
  // you. More, and you take a seat in the grid, where a corner would cover
  // somebody.
  const floatSelf = remotes.length <= 2;
  const mode = stageMode({ focusId, screenId: screen?.id ?? null, remoteIds: remotes.map((p) => p.identity) });

  // A guest's face, held, asks whether to put them out (useGuestRemover);
  // anyone else's face is not a button for that.
  const onLongPress = (p: Person) => {
    const guestId = guestIdFromIdentity(p.identity);
    if (!guestId || !removeGuest) return;
    removeGuest(guestId, firstName(p.name ?? ""));
  };
  const onTap = (id: string) => {
    void Haptics.selectionAsync();
    setFocusId((f) => (f === id ? null : id));
  };
  const tile = (p: Person, style: any, size: "full" | "small" = "full") => (
    <PersonTile
      key={p.identity}
      person={p}
      cam={cams.get(p.identity) ?? null}
      speaking={speaking.has(p.identity)}
      style={style}
      size={size}
      onPress={p.isLocal ? undefined : () => onTap(p.identity)}
      onLongPress={() => onLongPress(p)}
    />
  );

  if (compact) {
    return (
      <View style={[styles.stripStage, call.reconnecting && styles.dimmed]}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.stripRow}>
          {screen && <ScreenTileView screen={screen} style={styles.stripScreen} small />}
          {remotes.map((p) => tile(p, styles.stripTile, "small"))}
          {self && tile(self, styles.stripTile, "small")}
        </ScrollView>
      </View>
    );
  }

  const note =
    call.phase === "connecting" ? "connecting…" : ringingLine ?? settledLine ?? (remotes.length === 0 ? "just you so far" : null);

  return (
    <View style={styles.stage}>
      <View style={[styles.stageBody, call.reconnecting && styles.dimmed]} onLayout={(e) => setBox(e.nativeEvent.layout)}>
        {box && mode.kind === "alone" && self && (
          <View style={styles.aloneWrap}>
            {cams.get(self.identity) ? (
              tile(self, { width: box.width, height: box.height })
            ) : (
              <View style={styles.aloneAvatar}>
                <Avatar person={self} size={112} speaking={speaking.has(self.identity)} />
                {note && <Text style={styles.dimNote} maxFontSizeMultiplier={CHROME_FONT_CAP}>{note}</Text>}
                {call.phase === "connected" && !ringingLine && (
                  <Pressable onPress={onAddPeople} style={({ pressed }) => [styles.addBtn, pressed && styles.pressed]} accessibilityRole="button" accessibilityLabel="Add people: ring teammates into this call">
                    <Ionicons name="person-add-outline" size={14} color={Theme.bgAlt} />
                    <Text style={styles.addBtnText} maxFontSizeMultiplier={CHROME_FONT_CAP}>Add people</Text>
                  </Pressable>
                )}
              </View>
            )}
            {cams.get(self.identity) && note && (
              <View style={styles.notePill}>
                <Text style={styles.notePillText} maxFontSizeMultiplier={CHROME_FONT_CAP}>{note}</Text>
              </View>
            )}
          </View>
        )}
        {box && mode.kind === "grid" && <GridStage people={floatSelf || !self ? remotes : [...remotes, self]} box={box} render={tile} />}
        {box && mode.kind === "focus" && (
          <View style={styles.focusWrap}>
            {mode.screen && screen ? (
              <Pressable style={styles.hero} onPress={() => focusId && onTap(focusId)} accessibilityLabel="Shared screen">
                <ScreenTileView screen={screen} style={styles.fill} />
              </Pressable>
            ) : (
              (() => {
                const p = remotes.find((r) => r.identity === mode.id);
                return p ? tile(p, styles.hero) : null;
              })()
            )}
            {focusId && <Pressable
              onPress={() => {
                void Haptics.selectionAsync();
                setFocusId(null);
              }}
              hitSlop={8}
              style={({ pressed }) => [styles.unfocusBtn, pressed && styles.pressed]}
              accessibilityRole="button"
              accessibilityLabel="Show everyone"
            >
              <Ionicons name="grid-outline" size={15} color={Theme.bgAlt} />
            </Pressable>}
            {(() => {
              // In focus you wait in the strip with the rest, not over the hero.
              const rest = [...remotes.filter((p) => p.identity !== mode.id), ...(self ? [self] : [])];
              const showScreen = screen && !mode.screen;
              return (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filmstrip} contentContainerStyle={[styles.stripRow, styles.stripRowFlush]}>
                  {showScreen && (
                    <Pressable onPress={() => onTap(screen!.id)} accessibilityLabel="Show the shared screen">
                      <ScreenTileView screen={screen!} style={styles.stripScreen} small />
                    </Pressable>
                  )}
                  {rest.map((p) => tile(p, styles.stripTile, "small"))}
                </ScrollView>
              );
            })()}
          </View>
        )}
        {box && mode.kind === "grid" && floatSelf && self && <SelfView person={self} cam={cams.get(self.identity) ?? null} speaking={speaking.has(self.identity)} />}
      </View>
      {call.reconnecting && (
        <View style={styles.reconnecting} pointerEvents="none">
          <View style={[styles.greenDot, { backgroundColor: Theme.yellow }]} />
          <Text style={styles.reconnectingText} maxFontSizeMultiplier={CHROME_FONT_CAP}>reconnecting</Text>
        </View>
      )}
    </View>
  );
}

function GridStage({ people, box, render }: { people: Person[]; box: Box; render: (p: Person, style: any) => React.ReactNode }) {
  const grid = stageGrid(people.length, box);
  const rows: Person[][] = [];
  for (let i = 0; i < people.length; i += grid.cols) rows.push(people.slice(i, i + grid.cols));
  return (
    <View style={styles.grid}>
      {rows.map((row, i) => (
        <View key={i} style={styles.gridRow}>
          {row.map((p) => render(p, grid.tile))}
        </View>
      ))}
    </View>
  );
}

/** One person: their camera, else their face on a card. Name, mute and the
 *  speaking ring the same either way. */
function PersonTile({
  person,
  cam,
  speaking,
  style,
  size,
  onPress,
  onLongPress,
}: {
  person: Person;
  cam: CamRef | null;
  speaking: boolean;
  style: any;
  size: "full" | "small";
  onPress?: () => void;
  onLongPress?: () => void;
}) {
  const small = size === "small";
  const name = person.isLocal ? "you" : participantName(person.identity, person.name);
  const [tileBox, setTileBox] = useState<Box | null>(null);
  const avatarSize = small ? 40 : Math.max(48, Math.min(112, Math.min(tileBox?.width ?? 200, tileBox?.height ?? 200) * 0.36));
  return (
    <Pressable
      style={[styles.tile, small && styles.tileSmall, style]}
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={400}
      onLayout={(e) => setTileBox(e.nativeEvent.layout)}
      accessibilityRole={onPress ? "button" : undefined}
      accessibilityLabel={`${name}${person.micMuted ? ", muted" : ""}${speaking ? ", speaking" : ""}`}
    >
      {cam ? (
        <VideoTrack trackRef={cam} style={styles.fill} objectFit="cover" mirror={person.isLocal} />
      ) : (
        <View style={styles.tileFace}>
          <Avatar person={person} size={avatarSize} speaking={false} />
        </View>
      )}
      <View style={[styles.plate, small && styles.plateSmall]}>
        {person.micMuted && <Ionicons name="mic-off" size={small ? 9 : 11} color={Theme.red} />}
        <Text style={[styles.plateText, small && styles.plateTextSmall]} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>
          {name}
        </Text>
      </View>
      <View pointerEvents="none" style={[styles.tileRing, speaking && styles.tileRingOn]} />
    </Pressable>
  );
}

function Avatar({ person, size, speaking }: { person: Person; size: number; speaking: boolean }) {
  return (
    <View style={[styles.avatar, { width: size, height: size, borderRadius: size / 2 }, speaking && styles.avatarSpeaking]}>
      {person.image ? (
        <Image source={{ uri: person.image }} style={{ width: "100%", height: "100%", borderRadius: size / 2 }} />
      ) : (
        <Text style={[styles.avatarLetter, { fontSize: size * 0.38 }]} maxFontSizeMultiplier={1}>
          {(person.name || "?").charAt(0).toUpperCase()}
        </Text>
      )}
    </View>
  );
}

/** You, floating over the stage's corner while others hold it, with the
 *  flip button on your own camera. */
function SelfView({ person, cam, speaking }: { person: Person; cam: CamRef | null; speaking: boolean }) {
  return (
    <View style={styles.selfView}>
      {cam ? (
        <VideoTrack trackRef={cam} style={styles.fill} objectFit="cover" mirror />
      ) : (
        <View style={styles.tileFace}>
          <Avatar person={person} size={44} speaking={false} />
        </View>
      )}
      {person.micMuted && (
        <View style={styles.selfMute}>
          <Ionicons name="mic-off" size={10} color={Theme.red} />
        </View>
      )}
      {cam && (
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync();
            void flipCamera();
          }}
          hitSlop={8}
          style={({ pressed }) => [styles.flipBtn, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Flip camera"
        >
          <Ionicons name="camera-reverse" size={14} color={Theme.bgAlt} />
        </Pressable>
      )}
      <View pointerEvents="none" style={[styles.tileRing, speaking && styles.tileRingOn]} />
    </View>
  );
}

function ScreenTileView({ screen, style, small }: { screen: ScreenTile; style: any; small?: boolean }) {
  return (
    <View style={[styles.screenTile, style]}>
      <VideoTrack trackRef={screen.ref} style={styles.fill} objectFit="contain" />
      <View style={[styles.plate, small && styles.plateSmall]}>
        <Ionicons name="desktop-outline" size={small ? 9 : 11} color={Theme.bgAlt} />
        <Text style={[styles.plateText, small && styles.plateTextSmall]} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>
          {screen.isLocal ? "your screen" : participantName(screen.ref.participant.identity, screen.owner, "'s screen")}
        </Text>
      </View>
    </View>
  );
}

/** The thread as a sheet under the faces: its own header with the room's
 *  transcription switch and your mic, so the two things a person reaches
 *  for while reading need no trip back to the control row. */
function ThreadSheet({
  roomKey,
  rows,
  call,
  transcribing,
  onClose,
}: {
  roomKey: string;
  rows: ThreadRow[] | null | undefined;
  call: CallSnapshot;
  transcribing: boolean;
  onClose: () => void;
}) {
  const AppTheme = useTheme();
  const toggleTranscribe = useTranscribeToggle(roomKey, transcribing);
  return (
    <KeyboardAvoidingView style={styles.sheetWrap} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={[styles.sheet, { backgroundColor: AppTheme.bg }]}>
        <View style={[styles.sheetHead, { borderBottomColor: AppTheme.border }]}>
          <Text style={[styles.sheetTitle, { color: AppTheme.text }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>Thread</Text>
          <Pressable
            onPress={toggleTranscribe}
            hitSlop={6}
            style={({ pressed }) => [
              styles.sheetChip,
              { borderColor: transcribing ? Theme.green : AppTheme.border },
              pressed && styles.pressed,
            ]}
            accessibilityRole="switch"
            accessibilityState={{ checked: transcribing }}
            accessibilityLabel={transcribing ? "Transcribing. Tap to stop for everyone" : "Not transcribing. Tap to transcribe this call"}
          >
            {transcribing ? <LivePulse color={Theme.green} size={5} /> : <Ionicons name="text-outline" size={11} color={AppTheme.textMuted} />}
            <Text style={[styles.sheetChipText, { color: transcribing ? Theme.green : AppTheme.textMuted }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>
              {transcribing ? "transcribing" : "transcribe"}
            </Text>
          </Pressable>
          <View style={styles.flex1} />
          <Pressable
            onPress={() => {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              void setMuted(!call.muted);
            }}
            disabled={call.pending === "mic"}
            hitSlop={6}
            style={({ pressed }) => [styles.sheetIcon, call.muted && { backgroundColor: "rgba(220,50,47,0.14)" }, pressed && styles.pressed]}
            accessibilityRole="button"
            accessibilityLabel={call.muted ? "Unmute" : "Mute"}
          >
            <Ionicons name={call.muted ? "mic-off" : "mic"} size={17} color={call.muted ? Theme.red : AppTheme.text} />
          </Pressable>
          <Pressable
            onPress={onClose}
            hitSlop={6}
            style={({ pressed }) => [styles.sheetIcon, pressed && styles.pressed]}
            accessibilityRole="button"
            accessibilityLabel="Close the thread"
          >
            <Ionicons name="chevron-down" size={19} color={AppTheme.text} />
          </Pressable>
        </View>
        <CallThread roomKey={roomKey} rows={rows} />
      </View>
    </KeyboardAvoidingView>
  );
}

/** The room's transcription switch (the web's TranscribeControls): off
 *  says "don't transcribe" to every client in the huddle, on clears that and
 *  the room's scribe starts again. Asked first when it stops, since it stops
 *  for everyone. */
function useTranscribeToggle(roomKey: string | null, on: boolean): () => void {
  return () => {
    if (!roomKey) return;
    const set = (off: boolean) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      void useInboxStore.getState().setRoomTranscribeOff(roomKey, off);
    };
    if (!on) return set(false);
    appAlert("Stop transcribing?", "It stops for everyone in the call. The words so far stay in the thread.", [
      { text: "Cancel", style: "cancel" },
      { text: "Stop", style: "destructive", onPress: () => set(true) },
    ]);
  };
}

/** Everything rarer than the thumb row, in one sheet: add people, the guest
 *  link, the board, transcription, recording, and the pages behind the call. */
function useMoreSheet(call: CallSnapshot, transcribing: boolean, addPeople: () => void): () => void {
  const router = useRouter();
  const roomKey = call.roomKey;
  const invite = useGuestInvite(call.phase === "connected" ? roomKey : null);
  const live = useQuery(api.transcripts.getLive, roomKey ? { room_key: roomKey, tail: 3 } : "skip") as { transcript_id?: string } | null | undefined;
  const boardRoom = boardButtonRoom(call.phase, roomKey, live);
  const toggleTranscribe = useTranscribeToggle(roomKey, transcribing);
  const filming = isRecordingFilming(useRoomRecordingMark(roomKey).status);
  const configured = useRecordingField(roomKey, "recording_configured");
  const unavailable = useRecordingField(roomKey, "recording_unavailable");
  const cooling = useRoomRecordingCooling(roomKey);
  const confirmStart = useConfirmStartRecording(roomKey);
  const confirmStop = useConfirmStopRecording(roomKey);
  const parsed = roomKey ? parseRoomKey(roomKey) : null;

  // Off the call to another screen: the call folds to its pill first, as the
  // web stage collapses, so the page opens over the app, not under the call.
  const leaveTo = (href: string) => {
    const route = mobileRouteForUrl(href);
    if (!route) return;
    router.back();
    setTimeout(() => openAppRoute(router, route), 350);
  };

  return () => {
    void Haptics.selectionAsync();
    const items: SheetItem[] = [{ label: "Add people", detail: "Ring teammates into this call", icon: "user-plus", onPress: addPeople }];
    if (invite) items.push({ label: "Guest link", detail: invite.state, icon: "link", onPress: invite.open });
    if (boardRoom) items.push({ label: "Board", detail: "The call's themes and notes", icon: "layout", onPress: () => router.push(callBoardRoute(boardRoom) as any) });
    items.push(
      transcribing
        ? { label: "Stop transcribing", detail: "For everyone in the call", icon: "type", onPress: toggleTranscribe }
        : { label: "Transcribe", detail: "Captions and a transcript for everyone", icon: "type", onPress: toggleTranscribe },
    );
    if (filming) items.push({ label: "Stop recording", icon: "stop-circle", destructive: true, onPress: confirmStop });
    else if (cooling) items.push({ label: "Recording is saving", detail: RECORDING_SAVING_WORDS, icon: "circle", onPress: () => {} });
    else if (configured === true)
      items.push(
        unavailable
          ? { label: "Record", detail: unavailable, icon: "circle", onPress: () => appAlert("Recording is unavailable", unavailable) }
          : { label: "Record", detail: "Film the call for everyone", icon: "circle", onPress: confirmStart },
      );
    if (call.cameraOn) items.push({ label: "Flip camera", icon: "refresh-cw", onPress: () => void flipCamera() });
    if (live?.transcript_id) items.push({ label: "Open the call page", detail: "The whole transcript and summary", icon: "file-text", onPress: () => leaveTo(`/calls/${live.transcript_id}`) });
    if (parsed?.kind === "session") items.push({ label: "Open the session", detail: "The session this huddle is about", icon: "external-link", onPress: () => leaveTo(`/conversation/${parsed.conversationId}`) });
    showActionSheet(undefined, items);
  };
}

/** Ring teammates into the call: the team's people not already in it, one
 *  tap each (calls.invite, the web's Add people). */
function useAddPeople(call: CallSnapshot): () => void {
  const me = useMyUserId();
  return () => {
    const roomKey = call.roomKey;
    if (!roomKey) return;
    const here = new Set(call.participants.map((p) => p.identity));
    const members = (teamMembersOf(useInboxStore.getState()) as any[]).filter((m) => {
      const id = String(m._id);
      return id !== me && !here.has(id);
    });
    if (members.length === 0) return appAlert("Everyone's here", "Every teammate is already in this call.");
    showActionSheet(
      "Ring into this call",
      members.slice(0, 12).map((m) => ({
        label: m.name ?? m.email ?? "Teammate",
        icon: "phone-call" as const,
        onPress: () => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          void ringInto(roomKey, [String(m._id)]);
        },
      })),
    );
  };
}

// An agent answered in the call. People are watching faces, so the answer
// rises over the bottom of the stage like a line the agent says (the web's
// AgentReplyPeek): it stays for its reading time, never stacks (a newer
// answer takes its place), and goes when the thread is opened.
const peekShown = new Set<string>();
function peekMs(text: string): number {
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.min(45_000, 8_000 + words * 330);
}

function AgentPeek({ row, onOpen }: { row: ThreadRow | null; onOpen: () => void }) {
  const [shown, setShown] = useState<ThreadRow | null>(null);
  const fade = useRef(new Animated.Value(0)).current;
  const id = row?.agent ? String(row._id) : null;
  useEffect(() => {
    if (!id || !row) {
      setShown(null);
      return;
    }
    if (peekShown.has(id)) return;
    peekShown.add(id);
    setShown(row);
    fade.setValue(0);
    Animated.timing(fade, { toValue: 1, duration: 220, useNativeDriver: true }).start();
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Soft);
    const t = setTimeout(() => {
      Animated.timing(fade, { toValue: 0, duration: 180, useNativeDriver: true }).start(() => setShown(null));
    }, peekMs(row.text));
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  if (!shown?.agent) return null;
  const name = shown.agent.name ?? shown.agent.title ?? "agent";
  return (
    <Animated.View style={[styles.peekWrap, { opacity: fade, transform: [{ translateY: fade.interpolate({ inputRange: [0, 1], outputRange: [8, 0] }) }] }]}>
      <Pressable onPress={onOpen} style={({ pressed }) => [styles.peek, pressed && styles.pressed]} accessibilityRole="button" accessibilityLabel={`${name} answered: ${shown.text}. Open the thread`}>
        <View style={styles.peekHead}>
          <Ionicons name="sparkles" size={11} color={Theme.violet} />
          <Text style={styles.peekName} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>{name}</Text>
          <Ionicons name="arrow-up-outline" size={11} color={Theme.textMuted0} style={{ transform: [{ rotate: "45deg" }] }} />
        </View>
        <Text style={styles.peekText} numberOfLines={3} maxFontSizeMultiplier={CHROME_FONT_CAP}>{shown.text}</Text>
      </Pressable>
      <Pressable onPress={() => setShown(null)} hitSlop={10} style={styles.peekClose} accessibilityRole="button" accessibilityLabel="Dismiss">
        <Ionicons name="close" size={12} color={Theme.textMuted0} />
      </Pressable>
    </Animated.View>
  );
}

// The room is being recorded (convex callRecordings, filmed on LiveKit's
// servers): the same red REC every other call surface wears, read off the
// room's callRooms row (the store's one home for it, fed with the live rooms
// by the sync bridge), so it costs no query of its own and works against a
// server that predates recording (the flag is simply absent). Anyone in the
// call may start it or stop it, so the mark's place offers exactly that.
// Stops this phone has told its person about, by stopNoticeKey: collapsing
// the call screen and coming back does not say one twice.
const toldStops = new Set<string>();
const stopTold = (key: string) => toldStops.has(key);

/** The web's wait after a stop (recordingPress useRecordingCooling), read
 *  off the room's row. */
function useRoomRecordingCooling(roomKey: string | null): boolean {
  return useRecordingCooling(useRecordingField(roomKey, "recording_status"), useRecordingField(roomKey, "recording_stop_requested_at"));
}

/** Start recording for everyone, asked first: the room is filmed and every
 *  person in it is told, so it is never one stray tap. The press is the
 *  web's (lib/calls/recordingPress): the mark moves the moment Record is
 *  tapped, one press per room is in flight, and a press that does not land
 *  is undone and said. */
function useConfirmStartRecording(roomKey: string | null): () => void {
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

function RecordingBadge({ roomKey, canStart }: { roomKey: string | null; canStart: boolean }) {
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
function RecordingClock({ startedAt }: { startedAt: number }) {
  const now = useCoarseNow(1000);
  return <Text style={[styles.recText, styles.recClock]} maxFontSizeMultiplier={CHROME_FONT_CAP}>{formatCallTime(Math.max(0, now - startedAt))}</Text>;
}

// The room's words are being transcribed: a live record and the room not
// switched off, the rule the web stage's thread dot follows (green there,
// green here). The same getLive question Captions asks, so one subscription
// answers both. Quiet: a fact about the room, not a control.
function useRoomTranscribing(roomKey: string | null): { on: boolean; public: boolean } {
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
function PublicGlyph({ color }: { color: string }) {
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
function RecordingEndNotice({ roomKey }: { roomKey: string | null }) {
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

/** A participant's first name, marked in words when they are a guest (a
 *  person from outside the team on a link) or an agent's face: a phone's
 *  name plate has no room for the web's badge, and neither may pass for a
 *  teammate. The words are the shared markedName, from the mark the web's badge
 *  reads. `what` names something of theirs ("'s screen") and goes before
 *  the mark: "riley's screen (guest)". */
function participantName(identity: string, name: string | undefined, what = ""): string {
  return markedName(firstName(name ?? ""), identity, name, what);
}


function firstName(name: string): string {
  return name.split("@")[0].split(/\s+/)[0].toLowerCase() || "teammate";
}

// Attributed captions in a lane of their own under the stage (the web's
// CaptionsLane): the speaker first, then the words, left-aligned the way a
// transcript reads. The lane keeps its height while the huddle is
// transcribed so the controls under it never jump with a sentence, and
// clips its oldest line off the top, so the newest words are never cut.
// Captions older than this are noise, not context: joining a huddle an hour
// into a lulled transcript must not resurface the last thing said.
const CAPTION_MAX_AGE_MS = 45_000;
const CAPTION_LINE_HEIGHT = 19;
const CAPTION_LINES = 3;
const CAPTIONS_HEIGHT = CAPTION_LINES * CAPTION_LINE_HEIGHT;

function Captions({ roomKey, on }: { roomKey: string | null; on: boolean }) {
  const live = useQuery(api.transcripts.getLive, roomKey ? { room_key: roomKey, tail: 3 } : "skip");
  // The query only re-renders on new segments; aging OUT needs a clock.
  const now = useCoarseNow(5_000);
  const [linesHeight, setLinesHeight] = useState(0);
  // The lane holds CAPTION_LINES lines at the size the person's text setting
  // draws them (capped like the rest of the stage's chrome).
  const captionsHeight = Math.ceil(CAPTIONS_HEIGHT * Math.min(PixelRatio.getFontScale(), CHROME_FONT_CAP));
  if (!on || !live) return null;
  const fresh = live.tail.filter((seg: any) => !seg.at || now - seg.at < CAPTION_MAX_AGE_MS).slice(-CAPTION_LINES);
  return (
    <View style={[styles.captions, { height: captionsHeight }]} accessibilityLiveRegion="polite">
      {fresh.length === 0 ? (
        <Text style={styles.captionIdle} maxFontSizeMultiplier={CHROME_FONT_CAP}>listening…</Text>
      ) : (
        <View style={styles.captionLines} onLayout={(e) => setLinesHeight(e.nativeEvent.layout.height)}>
          {fresh.map((seg: any, i: number, arr: any[]) => (
            <View key={seg.seq} style={styles.captionRow}>
              <Text style={styles.captionSpeaker} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>
                {participantName(seg.speaker_id ?? "", seg.speaker_name)}
              </Text>
              <Text style={[styles.captionLine, i === arr.length - 1 && styles.captionLatest]} maxFontSizeMultiplier={CHROME_FONT_CAP}>
                {seg.text}
              </Text>
            </View>
          ))}
        </View>
      )}
      {fresh.length > 0 && linesHeight > captionsHeight && (
        <FadeGradient colors={[Theme.assistantBubble, Theme.assistantBubble + "00"]} style={styles.captionFade} pointerEvents="none" />
      )}
    </View>
  );
}

type Tone = "idle" | "on" | "danger" | "leave";

/** A round control with its word under it. State reads by tint, never by
 *  outline (the web's control bar): cyan on, red muted, red-filled leave. */
function ControlButton({
  icon,
  label,
  onPress,
  tone,
  disabled,
  badge = 0,
  badgeAgent,
  dot,
  a11y,
}: {
  icon: any;
  label: string;
  onPress: () => void;
  tone: Tone;
  disabled?: boolean;
  badge?: number;
  badgeAgent?: boolean;
  dot?: boolean;
  a11y?: string;
}) {
  const { width } = useWindowDimensions();
  // Six slots across the narrowest phone: the circle gives way before the row overflows.
  const size = Math.min(54, Math.floor((width - 24) / 6) - 8);
  const iconColor = tone === "leave" ? "#fff" : tone === "danger" ? Theme.red : tone === "on" ? Theme.cyan : Theme.bgAlt;
  return (
    <Pressable
      onPress={disabled ? undefined : onPress}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled }}
      accessibilityLabel={a11y ?? label}
      style={({ pressed }) => [styles.ctl, disabled && styles.ctlDisabled, pressed && !disabled && styles.ctlPressed]}
    >
      <View style={[styles.ctlCircle, { width: size, height: size, borderRadius: size / 2 }, ctlTone[tone]]}>
        <Ionicons name={icon} size={Math.round(size * 0.42)} color={iconColor} style={tone === "leave" ? styles.hangupIcon : undefined} />
        {badge > 0 ? (
          <View style={[styles.badge, badgeAgent && { backgroundColor: Theme.violet }]}>
            <Text style={styles.badgeText} maxFontSizeMultiplier={1}>{badge > 9 ? "9+" : badge}</Text>
          </View>
        ) : dot ? (
          <View style={styles.ctlDot} />
        ) : null}
      </View>
      <Text style={[styles.ctlLabel, tone === "danger" && { color: Theme.red, opacity: 1 }]} numberOfLines={1} maxFontSizeMultiplier={1.1}>
        {label}
      </Text>
    </Pressable>
  );
}

const FAINT = "rgba(253,246,227,0.10)";
const TILE_BG = "#03303b";

const ctlTone: Record<Tone, any> = {
  idle: { backgroundColor: FAINT },
  on: { backgroundColor: "rgba(42,161,152,0.22)" },
  danger: { backgroundColor: "rgba(220,50,47,0.20)" },
  leave: { backgroundColor: Theme.red },
};

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: "#002b36" },
  flex1: { flex: 1 },
  pressed: { opacity: 0.6 },
  dimmed: { opacity: 0.45 },

  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingLeft: 10,
    paddingRight: 14,
    paddingTop: 4,
    paddingBottom: 10,
  },
  collapseBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: FAINT, alignItems: "center", justifyContent: "center" },
  headerTitles: { flex: 1, minWidth: 0, gap: 1 },
  headerTitle: { fontSize: 15, fontWeight: "600", color: Theme.bgAlt },
  headerSubRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  headerSub: { fontSize: 11.5, color: Theme.bgAlt, opacity: 0.55 },
  headerFact: { flexDirection: "row", alignItems: "center", gap: 4 },
  greenDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: Theme.green },
  publicGlyph: { marginLeft: 3 },

  recBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingLeft: 6,
    paddingRight: 9,
    height: 28,
    borderRadius: 14,
    backgroundColor: "rgba(220,50,47,0.16)",
    borderWidth: 1,
    borderColor: "rgba(220,50,47,0.35)",
  },
  recText: { fontSize: 11, fontWeight: "700", letterSpacing: 0.6, color: Theme.red },
  recClock: { marginLeft: 4, fontWeight: "500", letterSpacing: 0, fontVariant: ["tabular-nums"] },
  recordBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 9,
    height: 28,
    borderRadius: 14,
    backgroundColor: FAINT,
  },
  recordDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: Theme.red, opacity: 0.85 },
  recordText: { fontSize: 11, color: Theme.bgAlt, opacity: 0.75 },
  recordBtnQuiet: { opacity: 0.55 },
  recordDotOff: { backgroundColor: Theme.textDim, opacity: 0.6 },

  errorStage: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 32, gap: 10 },
  errorTitle: { fontSize: 18, color: Theme.bgAlt },
  errorText: { fontSize: 13, color: Theme.textMuted0, textAlign: "center", lineHeight: 19 },
  errorActions: { flexDirection: "row", gap: 12, marginTop: 14 },
  errorBtn: { paddingHorizontal: 18, paddingVertical: 10, borderRadius: 10, backgroundColor: FAINT },
  errorBtnPrimary: { backgroundColor: Theme.green },
  errorBtnPrimaryText: { fontSize: 13, color: "#fff" },
  errorBtnText: { fontSize: 13, color: Theme.bgAlt },

  stage: { flex: 1, paddingHorizontal: 10 },
  stageBody: { flex: 1 },
  fill: { width: "100%", height: "100%" },
  aloneWrap: { flex: 1 },
  aloneAvatar: { flex: 1, alignItems: "center", justifyContent: "center", gap: 18 },
  dimNote: { fontSize: 13, color: Theme.bgAlt, opacity: 0.55 },
  addBtn: { flexDirection: "row", alignItems: "center", gap: 7, height: 38, paddingHorizontal: 16, borderRadius: 19, backgroundColor: FAINT },
  addBtnText: { fontSize: 13, color: Theme.bgAlt },
  notePill: {
    position: "absolute",
    top: 12,
    alignSelf: "center",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 12,
    backgroundColor: "rgba(0,27,34,0.75)",
  },
  notePillText: { fontSize: 12, color: Theme.bgAlt },
  grid: { flex: 1, justifyContent: "center", gap: STAGE_GAP },
  gridRow: { flexDirection: "row", justifyContent: "center", gap: STAGE_GAP },
  focusWrap: { flex: 1, gap: STAGE_GAP },
  hero: { flex: 1, width: "100%" },
  filmstrip: { flexGrow: 0 },

  tile: { borderRadius: 18, overflow: "hidden", backgroundColor: TILE_BG },
  tileSmall: { borderRadius: 12 },
  tileFace: { flex: 1, alignItems: "center", justifyContent: "center" },
  tileRing: { ...StyleSheet.absoluteFillObject, borderRadius: 18, borderWidth: 0, borderColor: Theme.cyan },
  tileRingOn: { borderWidth: 2.5 },
  plate: {
    position: "absolute",
    left: 8,
    bottom: 8,
    maxWidth: "85%",
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8,
    backgroundColor: "rgba(0,27,34,0.72)",
  },
  plateSmall: { left: 4, bottom: 4, paddingHorizontal: 5, paddingVertical: 1, borderRadius: 5 },
  plateText: { fontSize: 12, color: Theme.bgAlt },
  plateTextSmall: { fontSize: 10 },
  avatar: { backgroundColor: Theme.textMuted, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  avatarSpeaking: { borderWidth: 3, borderColor: Theme.cyan },
  avatarLetter: { color: Theme.bgAlt },

  selfView: {
    position: "absolute",
    right: 10,
    bottom: 10,
    width: 92,
    height: 124,
    borderRadius: 14,
    overflow: "hidden",
    backgroundColor: TILE_BG,
    borderWidth: 1,
    borderColor: "rgba(253,246,227,0.14)",
    shadowColor: "#000",
    shadowOpacity: 0.35,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
  },
  selfMute: { position: "absolute", left: 6, bottom: 6, width: 18, height: 18, borderRadius: 9, backgroundColor: "rgba(0,27,34,0.8)", alignItems: "center", justifyContent: "center" },
  flipBtn: { position: "absolute", right: 6, top: 6, width: 26, height: 26, borderRadius: 13, backgroundColor: "rgba(0,27,34,0.65)", alignItems: "center", justifyContent: "center" },

  screenTile: { borderRadius: 14, overflow: "hidden", backgroundColor: "#001b22" },
  stripStage: { height: 112, paddingBottom: 8 },
  stripRow: { gap: 8, paddingHorizontal: 10, alignItems: "stretch" },
  stripRowFlush: { paddingHorizontal: 0 },
  stripTile: { width: 78, height: 104 },
  unfocusBtn: { position: "absolute", top: 10, right: 10, width: 34, height: 34, borderRadius: 17, backgroundColor: "rgba(0,27,34,0.7)", alignItems: "center", justifyContent: "center" },
  stripScreen: { width: 160, height: 104 },

  reconnecting: {
    position: "absolute",
    top: 10,
    alignSelf: "center",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
    backgroundColor: "rgba(0,27,34,0.9)",
    borderWidth: 1,
    borderColor: "rgba(181,137,0,0.45)",
  },
  reconnectingText: { fontSize: 12, color: Theme.yellow },

  sheetWrap: { flex: 1 },
  sheet: { flex: 1, borderTopLeftRadius: 18, borderTopRightRadius: 18, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth, borderBottomWidth: 0, borderColor: "rgba(253,246,227,0.16)" },
  sheetHead: { flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: 16, paddingRight: 8, height: 50, borderBottomWidth: StyleSheet.hairlineWidth },
  sheetTitle: { fontSize: 15, fontWeight: "600" },
  sheetChip: { flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 9, height: 26, borderRadius: 13, borderWidth: 1 },
  sheetChipText: { fontSize: 11.5 },
  sheetIcon: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center" },

  peekWrap: { position: "absolute", left: 14, right: 14, bottom: 10 },
  peek: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 14,
    backgroundColor: "rgba(16,32,52,0.94)",
    borderWidth: 1,
    borderColor: "rgba(108,113,196,0.55)",
    shadowColor: "#000",
    shadowOpacity: 0.4,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
    gap: 3,
  },
  peekHead: { flexDirection: "row", alignItems: "center", gap: 5, paddingRight: 18 },
  peekName: { fontSize: 11.5, fontWeight: "600", color: Theme.violet, flexShrink: 1 },
  peekText: { fontSize: 13, lineHeight: 18, color: Theme.bgAlt },
  peekClose: { position: "absolute", right: 8, top: 7, padding: 2 },

  captions: {
    marginHorizontal: 18,
    marginTop: 8,
    marginBottom: 4,
    overflow: "hidden",
    justifyContent: "flex-end",
  },
  // Pinned to the lane's floor: a block taller than the lane loses its
  // oldest line off the top, never the newest off the bottom.
  captionLines: { position: "absolute", left: 0, right: 0, bottom: 0 },
  captionRow: { flexDirection: "row", gap: 10 },
  captionFade: { position: "absolute", top: 0, left: 0, right: 0, height: CAPTION_LINE_HEIGHT },
  captionSpeaker: { width: 62, textAlign: "right", color: Theme.cyan, fontSize: 11.5, lineHeight: CAPTION_LINE_HEIGHT },
  captionLine: { flex: 1, fontSize: 13.5, lineHeight: CAPTION_LINE_HEIGHT, color: Theme.bgAlt, opacity: 0.5 },
  captionLatest: { opacity: 0.95 },
  captionIdle: { marginLeft: 72, fontSize: 12, color: Theme.bgAlt, opacity: 0.4, lineHeight: CAPTION_LINE_HEIGHT },

  errorBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginHorizontal: 14,
    marginBottom: 6,
    backgroundColor: "rgba(203,75,22,0.16)",
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  errorBarText: { flex: 1, fontSize: 12, color: "#e8a87c" },

  controls: {
    flexDirection: "row",
    justifyContent: "space-around",
    alignItems: "flex-start",
    paddingTop: 12,
    paddingHorizontal: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "rgba(253,246,227,0.08)",
  },
  ctl: { alignItems: "center", gap: 5, flex: 1 },
  ctlPressed: { opacity: 0.7, transform: [{ scale: 0.94 }] },
  ctlCircle: { alignItems: "center", justifyContent: "center" },
  ctlDisabled: { opacity: 0.35 },
  ctlLabel: { alignSelf: "stretch", textAlign: "center", fontSize: 10.5, color: Theme.bgAlt, opacity: 0.6 },
  hangupIcon: { transform: [{ rotate: "135deg" }] },
  badge: {
    position: "absolute",
    top: -2,
    right: -2,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4,
    backgroundColor: Theme.cyan,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: "#002b36",
  },
  badgeText: { fontSize: 10, color: "#002b36", fontWeight: "700" },
  ctlDot: { position: "absolute", top: 4, right: 4, width: 8, height: 8, borderRadius: 4, backgroundColor: Theme.green, borderWidth: 1.5, borderColor: "#002b36" },
});
