import { TouchableOpacity, StyleSheet } from "react-native";
import { useRouter } from "expo-router";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import { useInboxStore } from "@codecast/web/store/inboxStore";
import { CHANNEL_HUDDLE_WARNING_SIZE, buzzRecipients, parseRoomKey, sessionRoomKey, type ChannelBuzz } from "@codecast/shared/contracts";
import { roomPresence, roomRoster } from "@codecast/web/lib/calls/roomPresence";
import { teamMembersOf } from "@codecast/web/lib/activeTeam";
import { channelBuzzLineFor } from "@codecast/web/lib/calls/channelBuzzNames";
import { Text } from "@/components/Themed";
import { Theme, themedStyles, useTheme } from "@/constants/Theme";
import { joinCall, startHuddle } from "@/lib/calls/callManager";
import { appAlert } from "@/lib/popups";
import { callsOnForRoom } from "@/lib/calls/callsGate";

type HuddleTarget = {
  roomKey: string;
  teamId?: string | null;
  ring?: string[];
  anchorTitle?: string;
  /** For a channel: who its buzz reaches (channelBuzzOf). */
  channelBuzz?: ChannelBuzz;
};

// What a huddle affordance needs, wherever it is drawn (a header button, a row
// in an action sheet): whether calling is on for the room's team, who is in the
// room, a label that reads "join them" when someone is, and the press itself.
export function useHuddleAction({ roomKey, teamId, ring, anchorTitle, channelBuzz }: HuddleTarget) {
  const router = useRouter();
  // Both off the store the sync bridge feeds: whether calling is on for the
  // team, and who is in this room (every live room in my teams carries its
  // members), so the affordance paints its final state on the first frame.
  const enabled = useInboxStore((s) =>
    callsOnForRoom(s.callConfig, teamId, ((s.teams ?? []) as any[]).filter(Boolean).map((t) => String(t._id))));
  const inRoom = useInboxStore((s) => roomRoster(s, roomKey).length);
  // Not heard yet, or the connection is down: a start here could be a second
  // call beside a running one, so the button waits.
  const unknown = useInboxStore((s) => roomPresence(s, roomKey) === "unknown");
  // Said in words on the button; a first load that is still on its way is not.
  const reconnecting = useInboxStore((s) => unknown && s.callFeed?.caughtUp === false);
  const isChannel = parseRoomKey(roomKey)?.kind === "channel";
  const viewerId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  // A channel's buzz by name, as web's start dialog says it: a public
  // channel rings the whole team, including people who never use the room.
  const buzzLine = useInboxStore((s) => {
    if (!isChannel || !channelBuzz) return null;
    return channelBuzzLineFor(channelBuzz, viewerId, teamMembersOf(s));
  });
  const start = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    if (inRoom === 0 && (isChannel || ring?.length)) {
      void startHuddle({ roomKey, toUserIds: ring ?? [], anchorTitle, ringChannel: isChannel });
    } else {
      void joinCall(roomKey);
    }
    router.push("/call");
  };
  const press = () => {
    // Ringing the whole team, or a big room, asks first and names who.
    if (inRoom === 0 && isChannel && channelBuzz && buzzLine
      && (channelBuzz.wholeTeam || buzzRecipients(channelBuzz, viewerId).length >= CHANNEL_HUDDLE_WARNING_SIZE)) {
      appAlert(
        channelBuzz.wholeTeam ? "Buzz the whole team?" : `Buzz everyone in ${anchorTitle || "this channel"}?`,
        buzzLine,
        [{ text: "Cancel", style: "cancel" }, { text: "Start and buzz", onPress: start }],
      );
    } else {
      start();
    }
  };
  const label = inRoom > 0
    ? `Join huddle, ${inRoom} in it`
    : unknown
      ? reconnecting ? "Reconnecting. A huddle may be live here" : "Checking for a live huddle"
    : isChannel && channelBuzz?.wholeTeam
      ? "Start a huddle and buzz the whole team"
      : isChannel || ring?.length
      ? "Start a huddle and ring everyone here"
      : "Start a huddle here";
  return {
    enabled,
    inRoom,
    reconnecting,
    label,
    press,
    pressDisabled: unknown || (isChannel && inRoom === 0 && channelBuzz === undefined),
  };
}

// The huddle affordance for anything with a room: one tap joins the room
// (same key web's chips use) — and rings `ring` if given (a DM or group
// thread rings its people). When teammates are already in it, the button
// shows their count so it reads as "join them", not "start something".
// Renders nothing when calling is not configured, or when calls are off for
// the room's team (callsOnForRoom: a room with no team of mine borrows one of
// my teams with calls on) — no dead affordance.
export function HuddleButton(target: HuddleTarget) {
  const Theme = useTheme();
  const huddle = useHuddleAction(target);
  if (!huddle.enabled) return null;
  return (
    <TouchableOpacity
      disabled={huddle.pressDisabled}
      onPress={huddle.press}
      style={[styles.btn, huddle.inRoom > 0 && styles.btnLive, huddle.pressDisabled && styles.btnWaiting]}
      hitSlop={{ top: 12, bottom: 12, left: 4, right: 4 }}
      activeOpacity={0.6}
      accessibilityLabel={huddle.label}
    >
      <Ionicons name="headset-outline" size={17} color={huddle.inRoom > 0 ? Theme.green : Theme.textMuted} />
      {huddle.inRoom > 0 && <Text style={styles.count}>{huddle.inRoom}</Text>}
      {huddle.reconnecting && <Text style={styles.waiting}>Reconnecting</Text>}
    </TouchableOpacity>
  );
}

// Session screens: the room of one conversation.
export function useSessionHuddle(conversationId: string, teamId?: string | null) {
  return useHuddleAction({ roomKey: sessionRoomKey(conversationId), teamId });
}

const styles = themedStyles((Theme) => StyleSheet.create({
  btn: { flexDirection: "row", alignItems: "center", gap: 3, paddingHorizontal: 6, paddingVertical: 4 },
  btnLive: { backgroundColor: Theme.green + "1f", borderRadius: 10 },
  btnWaiting: { opacity: 0.4 },
  waiting: { fontSize: 11, color: Theme.textMuted },
  count: { fontSize: 11, color: Theme.green },
}));
