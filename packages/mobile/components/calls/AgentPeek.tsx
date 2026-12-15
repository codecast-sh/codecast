import { useEffect, useRef, useState } from "react";
import { Animated, Pressable, View } from "react-native";
import * as Haptics from "expo-haptics";
import { Ionicons } from "@expo/vector-icons";
import type { ThreadRow } from "@codecast/web/components/calls/roomThreadModel";
import { Text } from "@/components/Themed";
import { CHROME_FONT_CAP, SolarizedLight as Theme } from "@/constants/Theme";
import { styles } from "@/components/calls/callStageStyles";

// An agent answered in the call. People are watching faces, so the answer
// rises over the bottom of the stage like a line the agent says (the web's
// AgentReplyPeek): it stays for its reading time, never stacks (a newer
// answer takes its place), and goes when the thread is opened.
export const peekShown = new Set<string>();
export function peekMs(text: string): number {
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.min(45_000, 8_000 + words * 330);
}

export function AgentPeek({ row, onOpen }: { row: ThreadRow | null; onOpen: () => void }) {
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
