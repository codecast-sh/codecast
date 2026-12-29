import { Platform, Pressable, View } from "react-native";
import { KeyboardAvoidingView } from "@/components/KeyboardAvoidingView";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import { useInboxStore } from "@codecast/web/store/inboxStore";
import type { ThreadRow } from "@codecast/web/components/calls/roomThreadModel";
import { Text } from "@/components/Themed";
import { CHROME_FONT_CAP, SolarizedLight as Theme, useTheme } from "@/constants/Theme";
import { setMuted, type CallSnapshot } from "@/lib/calls/callManager";
import { LivePulse } from "@/components/calls/LiveRooms";
import { appAlert } from "@/lib/popups";
import { CallThread } from "@/components/calls/CallThread";
import { styles } from "@/components/calls/callStageStyles";

/** The thread as a sheet under the faces: its own header with the room's
 *  transcription switch and your mic, so the two things a person reaches
 *  for while reading need no trip back to the control row. */
export function ThreadSheet({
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
export function useTranscribeToggle(roomKey: string | null, on: boolean): () => void {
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
