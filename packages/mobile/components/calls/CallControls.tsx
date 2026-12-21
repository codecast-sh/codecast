import { useState } from "react";
import { PixelRatio, Pressable, View, useWindowDimensions } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useQuery } from "convex/react";
import { useCoarseNow } from "@codecast/web/hooks/useCoarseNow";
import { api } from "@codecast/convex/convex/_generated/api";
import { Text } from "@/components/Themed";
import { CHROME_FONT_CAP, SolarizedLight as Theme } from "@/constants/Theme";
import { FadeGradient } from "@/components/CollapsibleBody";
import { participantName } from "@/components/calls/callNames";
import { CAPTIONS_HEIGHT, CAPTION_LINES, ctlTone, styles } from "@/components/calls/callStageStyles";
import { callControlSize } from "@/lib/calls/reactionMotion";

// Attributed captions in a lane of their own under the stage (the web's
// CaptionsLane): the speaker first, then the words, left-aligned the way a
// transcript reads. The lane keeps its height while the huddle is
// transcribed so the controls under it never jump with a sentence, and
// clips its oldest line off the top, so the newest words are never cut.
// Captions older than this are noise, not context: joining a huddle an hour
// into a lulled transcript must not resurface the last thing said.
export const CAPTION_MAX_AGE_MS = 45_000;

export function Captions({ roomKey, on }: { roomKey: string | null; on: boolean }) {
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

export type Tone = "idle" | "on" | "danger" | "leave";

/** A round control with its word under it. State reads by tint, never by
 *  outline (the web's control bar): cyan on, red muted, red-filled leave. */
export function ControlButton({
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
  const size = callControlSize(width);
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
      {/* Seven across: the longest label shrinks a little before it is cut. */}
      <Text style={[styles.ctlLabel, tone === "danger" && { color: Theme.red, opacity: 1 }]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} maxFontSizeMultiplier={1.1}>
        {label}
      </Text>
    </Pressable>
  );
}
