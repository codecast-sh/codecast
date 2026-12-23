import { useEffect, useState, useSyncExternalStore } from "react";
import { BackHandler, Pressable, View } from "react-native";
import { useRouter } from "expo-router";
import { useQuery } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import { CALL_OVER } from "@codecast/web/lib/calls/joinRetry";
import { TRANSCRIPT_SHARED_WORDS } from "@codecast/web/lib/calls/roomRecordingEnd";
import { useRoomDescription } from "@codecast/web/hooks/useCallRoom";
import { Text } from "@/components/Themed";
import { StatusBar } from "expo-status-bar";
import { CHROME_FONT_CAP, SolarizedLight as Theme } from "@/constants/Theme";
import { getCallSnapshot, joiningWords, leaveCall, retryJoin, setCamera, setMuted, setSpeaker, subscribeCall, type CallSnapshot } from "@/lib/calls/callManager";
import { RingBanner, useIncomingRing, type RingRow } from "@/components/calls/CallOverlay";
import { acceptInvite, declineInvite } from "@/lib/calls/callManager";
import { stopRinging } from "@/lib/calls/ringtone";
import { GuestDoor } from "@/components/calls/GuestDoor";
import { RecordingNotice } from "@/components/calls/RecordingNotice";
import { useCallThreadUnread } from "@/components/calls/useCallThreadUnread";
import { useKeyboardUp } from "@/hooks/useKeyboardUp";
import { AgentPeek } from "@/components/calls/AgentPeek";
import { Captions, ControlButton } from "@/components/calls/CallControls";
import { RecordingBadge, RecordingEndNotice, useRoomTranscribing } from "@/components/calls/CallRecording";
import { Stage } from "@/components/calls/CallStage";
import { ReactionAnnouncer, ReactionTray } from "@/components/calls/CallReactions";
import { ThreadSheet } from "@/components/calls/CallThreadSheet";
import { useAddPeople, useMoreSheet } from "@/components/calls/callMoreSheet";
import { styles } from "@/components/calls/callStageStyles";
import { CallAgentsRow } from "@/components/calls/AgentControls";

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
  const [reacting, setReacting] = useState(false);
  const thread = useCallThreadUnread(connected ? call.roomKey : null, threadOpen);
  const transcribing = useRoomTranscribing(call.roomKey);
  // The agents in the room: the live record's session routes (the same
  // getLive subscription the captions ride).
  const liveRecord = useQuery(api.transcripts.getLive, call.roomKey ? { room_key: call.roomKey, tail: 3 } : "skip");
  // Typing in the thread: the faces fold away so the lines get the room.
  const typing = useKeyboardUp(threadOpen);
  const addPeople = useAddPeople(call);
  const more = useMoreSheet(call, transcribing.on, addPeople);
  const toggleThread = () => {
    void Haptics.selectionAsync();
    // The thread takes the controls' place: the tray does not wait behind it.
    setReacting(false);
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
            {call.roomKey && call.error !== CALL_OVER && (
              <Pressable
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                  void retryJoin(call.roomKey!);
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
      <ReactionAnnouncer />
      <StageHeader call={call} transcribing={transcribing} onCollapse={() => router.back()} />
      <RecordingNotice roomKey={call.roomKey} />
      <RecordingEndNotice roomKey={call.roomKey} />
      <GuestDoor roomKey={call.roomKey} />

      <View style={threadOpen ? undefined : styles.flex1}>
        {!(threadOpen && typing) && <Stage call={call} compact={threadOpen} onAddPeople={addPeople} />}
        {!threadOpen && <AgentPeek row={thread.arrived} onOpen={toggleThread} />}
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
          <CallAgentsRow roomKey={call.roomKey} routes={liveRecord?.routes} />
          {call.error && (
            <View style={styles.errorBar}>
              <Ionicons name="warning-outline" size={13} color={Theme.orange} />
              <Text style={styles.errorBarText} maxFontSizeMultiplier={CHROME_FONT_CAP}>{call.error}</Text>
            </View>
          )}
          {reacting && connected && <ReactionTray />}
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
              icon={reacting && connected ? "happy" : "happy-outline"}
              tone={reacting && connected ? "on" : "idle"}
              disabled={!connected}
              label="react"
              a11y={reacting ? "Close reactions" : "React with an emoji"}
              onPress={() => {
                void Haptics.selectionAsync();
                setReacting((on) => !on);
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
      ? joiningWords(call)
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
