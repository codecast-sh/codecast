import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Animated, Easing, Pressable, StyleSheet, View } from "react-native";
import * as Haptics from "expo-haptics";
import {
  CALL_REACTIONS,
  CALL_REACTION_LABELS,
  callReactionAnnouncement,
  callReactionToSay,
  type CallReaction,
  type CallReactionBadge,
} from "@codecast/shared/contracts/callReactions";
import {
  sendCallReactionToRoom,
  useCallReactionBadge,
  useCallReactions,
  useCallReactionsOf,
} from "@codecast/web/lib/calls/callReactionStore";
import { Text } from "@/components/Themed";
import { SolarizedLight as Theme } from "@/constants/Theme";
import { badgeLife, reactionFlight, shouldAnnounceReaction, type TileBox } from "@/lib/calls/reactionMotion";

// EMOJI REACTIONS ON THE PHONE'S STAGE.
//
// The same reactions as the web's, off the same store and the same room
// topic, drawn the same way: on the person who sent them. Each one rises
// inside its sender's tile and their latest stays pinned to the tile's corner
// with the count of a run. The numbers are lib/calls/reactionMotion; the
// motion is Animated on the native driver (transform and opacity).
//
//   TileReactions      the layer over one person's tile.
//   ReactionTray       the set, in a row above the controls. It stays open:
//                      reacting comes in bursts.
//   ReactionAnnouncer  says other people's reactions to VoiceOver/TalkBack.

// Reduce Motion, asked once for the app and kept current: a tile that mounts
// with a reaction already on it knows the answer on its first render, and
// never starts a motion it then has to stop.
let reduceMotion = false;
let reduceMotionWatched = false;
const reduceMotionListeners = new Set<() => void>();
function setReduceMotion(v: boolean) {
  if (v === reduceMotion) return;
  reduceMotion = v;
  for (const l of reduceMotionListeners) l();
}
function subscribeReduceMotion(fn: () => void): () => void {
  if (!reduceMotionWatched) {
    reduceMotionWatched = true;
    void AccessibilityInfo.isReduceMotionEnabled().then(setReduceMotion);
    AccessibilityInfo.addEventListener("reduceMotionChanged", setReduceMotion);
  }
  reduceMotionListeners.add(fn);
  return () => {
    reduceMotionListeners.delete(fn);
  };
}
const getReduceMotion = () => reduceMotion;
function useReduceMotion(): boolean {
  return useSyncExternalStore(subscribeReduceMotion, getReduceMotion, getReduceMotion);
}

function FloatEmoji({ r, box }: { r: CallReaction; box: TileBox }) {
  // Where it flies is settled once, when it first draws: a tile that resizes
  // under it does not throw an emoji already in the air.
  const [flight] = useState(() => reactionFlight(r, box, Date.now()));
  const t = useRef(new Animated.Value(flight?.progress ?? 1)).current;
  useEffect(() => {
    if (!flight) return;
    const run = Animated.timing(t, { toValue: 1, duration: flight.msLeft, easing: Easing.linear, useNativeDriver: true });
    run.start();
    return () => run.stop();
  }, [flight, t]);
  if (!flight) return null;
  return (
    <Animated.View
      style={{
        position: "absolute",
        left: flight.left,
        bottom: flight.bottom,
        opacity: t.interpolate({ inputRange: [0, 0.08, 0.7, 1], outputRange: [0, 1, 1, 0] }),
        transform: [
          // Quick off the mark, slowing as it climbs.
          { translateY: t.interpolate({ inputRange: [0, 0.35, 1], outputRange: [0, -flight.rise * 0.6, -flight.rise] }) },
          { translateX: t.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0, flight.sway, flight.sway * 0.4] }) },
          { rotate: t.interpolate({ inputRange: [0, 1], outputRange: ["0deg", `${flight.tilt}deg`] }) },
          { scale: t.interpolate({ inputRange: [0, 0.1, 0.22, 1], outputRange: [0.4, 1.25, 1, 0.9] }) },
        ],
      }}
    >
      <Text style={{ fontSize: flight.size, lineHeight: Math.round(flight.size * 1.2) }} maxFontSizeMultiplier={1}>
        {r.emoji}
      </Text>
    </Animated.View>
  );
}

function Badge({ badge, small, still }: { badge: CallReactionBadge; small: boolean; still: boolean }) {
  const [life] = useState(() => badgeLife(badge.at, Date.now()));
  const t = useRef(new Animated.Value(still ? 0.5 : life.progress)).current;
  useEffect(() => {
    if (still) {
      // Held in view, whatever a motion that had started left it at.
      t.setValue(0.5);
      return;
    }
    t.setValue(life.progress);
    const run = Animated.timing(t, { toValue: 1, duration: life.msLeft, easing: Easing.linear, useNativeDriver: true });
    run.start();
    return () => run.stop();
  }, [life, still, t]);
  return (
    <Animated.View
      style={[
        rx.badge,
        small && rx.badgeSmall,
        {
          // Pops in, holds, and is gone as the store lets go of it.
          opacity: t.interpolate({ inputRange: [0, 0.04, 0.92, 1], outputRange: [0, 1, 1, 0] }),
          transform: [{ scale: t.interpolate({ inputRange: [0, 0.06, 0.11, 1], outputRange: [0.4, 1.3, 1, 1] }) }],
        },
      ]}
    >
      <Text style={small ? rx.badgeEmojiSmall : rx.badgeEmoji} maxFontSizeMultiplier={1}>
        {badge.emoji}
      </Text>
      {badge.count > 1 && (
        <Text style={small ? rx.badgeCountSmall : rx.badgeCount} maxFontSizeMultiplier={1}>
          ×{badge.count}
        </Text>
      )}
    </Animated.View>
  );
}

/** One person's reactions, over their tile. Fills its parent and takes no
 *  touches; the tile under it keeps its own press. */
export function TileReactions({ identity, small }: { identity: string; small?: boolean }) {
  const badge = useCallReactionBadge(identity);
  const mine = useCallReactionsOf(identity);
  const reduce = useReduceMotion();
  const [box, setBox] = useState<TileBox | null>(null);
  return (
    <View
      pointerEvents="none"
      style={StyleSheet.absoluteFill}
      onLayout={(e) => setBox({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {box && !reduce && mine.map((r) => <FloatEmoji key={r.id} r={r} box={box} />)}
      {badge && <Badge key={badge.id} badge={badge} small={!!small} still={reduce} />}
    </View>
  );
}

/** The set, one press each. A press that goes out is felt; the tray does not
 *  close on it. */
export function ReactionTray() {
  return (
    <View style={rx.tray} accessibilityRole="toolbar" accessibilityLabel="Reactions">
      {CALL_REACTIONS.map((emoji) => (
        <Pressable
          key={emoji}
          onPress={() => {
            if (sendCallReactionToRoom(emoji)) void Haptics.selectionAsync();
          }}
          hitSlop={3}
          style={({ pressed }) => [rx.pick, pressed && rx.pickPressed]}
          accessibilityRole="button"
          accessibilityLabel={CALL_REACTION_LABELS[emoji]}
        >
          <Text style={rx.pickEmoji} maxFontSizeMultiplier={1}>
            {emoji}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

/** Other people's reactions, said once each. My own I just pressed. */
export function ReactionAnnouncer() {
  const last = callReactionToSay(useCallReactions());
  const [since] = useState(() => Date.now());
  const said = useRef<CallReaction | null>(null);
  useEffect(() => {
    if (!last || !shouldAnnounceReaction(last, said.current, since)) return;
    said.current = last;
    AccessibilityInfo.announceForAccessibility(callReactionAnnouncement(last));
  }, [last, since]);
  return null;
}

const rx = StyleSheet.create({
  // Top left: the tile's own buttons (flip camera, show everyone) hold the
  // top right, and the name plate the bottom left.
  badge: {
    position: "absolute",
    top: 8,
    left: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    height: 28,
    paddingHorizontal: 8,
    borderRadius: 14,
    backgroundColor: "rgba(0,27,34,0.78)",
  },
  badgeSmall: { top: 3, left: 3, height: 18, paddingHorizontal: 4, borderRadius: 9, gap: 1 },
  badgeEmoji: { fontSize: 16, lineHeight: 20 },
  badgeEmojiSmall: { fontSize: 10.5, lineHeight: 14 },
  badgeCount: { fontSize: 11.5, color: Theme.bgAlt, opacity: 0.85 },
  badgeCountSmall: { fontSize: 8.5, color: Theme.bgAlt, opacity: 0.85 },
  tray: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignSelf: "center",
    width: "100%",
    maxWidth: 420,
    paddingHorizontal: 12,
    paddingTop: 6,
    paddingBottom: 2,
  },
  pick: { flex: 1, height: 44, alignItems: "center", justifyContent: "center", borderRadius: 12 },
  pickPressed: { backgroundColor: "rgba(253,246,227,0.10)", transform: [{ scale: 1.18 }] },
  pickEmoji: { fontSize: 26, lineHeight: 32 },
});
