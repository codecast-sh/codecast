// The composer's dictation button, beside send: a mic; while recording, Cancel
// in its place (Send finishes the words and sends them).
// The behavior is lib/dictation (the shared controller); this only draws it.
// The language it listens for is picked in Settings › Voice.
//
// - Hidden unless the person turned dictation on (Settings › Voice).
// - A team whose BAA does not cover OpenAI gets a dimmed mic; a tap says why.
// - A start that failed says why at once (lib/dictation), then shows the
//   struck-through mic (tinted where there is colour); a tap says it again,
//   and can retry.
//
// While the microphone is listening a small dot fades in and out left of ✕,
// so a box already full of words still says the mic is on (still under
// Reduce Motion; not shown while starting or finishing).
//
// The row is 58pt wide in every state (blocked included), so nothing beside it
// moves: the dot's slot [0,10], the 32pt button [10,42], then 16pt of space
// before send. The button's target is 44pt, [2,46]; send's starts at its own
// edge (DICTATE_SEND_SLOP), so 12pt between them belong to neither.
//
// ✕ never outweighs send: beside a filled send (the session and chat
// composers) it is a quiet circle like attach; beside a bare send glyph
// (the task comment box) it is a bare glyph too (`look="bare"`), drawn in
// the dim text token so the accent arrow stays the strongest mark.
import { useEffect, useRef } from 'react';
import { AccessibilityInfo, Animated, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { MOBILE_SESSION_STYLE as S } from '@codecast/shared/render/mobileSessionStyle';
import { themedStyles, useTheme } from '@/constants/Theme';
import { mixColor } from '@/lib/solColor';
import { appAlert } from '@/lib/popups';
import { explainDictationFailure, type PhoneDictation } from '@/lib/dictation';

// A 32pt button like attach and send, with hitSlop to a 44pt target: 8pt to
// the left, over the live dot's slot, and 4pt toward send.
const BUTTON_SLOP = { top: 6, bottom: 6, left: 8, right: 4 };
/** The glyph size of the row's other icons (attach, @, emoji). */
const ICON = 18;
/** The live dot's faded floor: lower and it all but vanishes on a dark ground. */
const LIVE_DOT_FLOOR = 0.45;
/** The send button's hitSlop beside these controls: nothing to the left. */
export const DICTATE_SEND_SLOP = { top: 12, bottom: 12, left: 0, right: 12 };

/** Whether a composer's send slot holds Stop: a turn can be stopped and the
 *  box has nothing to send. A recording into an empty box changes nothing
 *  (Stop still stops the agent; the first words make it Send). Stop is the
 *  same 32pt button as Send with the same slop, so ✕ beside it keeps its
 *  target. */
export function sendSlotIsStop(canSend: boolean, canStop: boolean): boolean {
  return !canSend && canStop;
}

export function DictateControls({ dictation, look = 'quiet' }: { dictation: PhoneDictation; look?: 'quiet' | 'bare' }) {
  const Theme = useTheme();
  const { shown, blocked, state } = dictation;
  if (!shown) return null;

  if (state.phase !== 'idle') {
    // Bare, they sit beside a bare accent arrow: the dim text token keeps them
    // behind it (3.4:1 or more on the page in every palette).
    const glyph = look === 'bare' ? Theme.textDim : Theme.textMuted;
    return (
      <RNView style={styles.row}>
        <RNView style={styles.liveSlot} pointerEvents="none">
          {state.phase === 'listening' && <LiveDot color={Theme.red} />}
        </RNView>
        <TouchableOpacity
          style={look === 'bare' ? styles.bare : styles.quiet}
          onPress={dictation.cancel}
          activeOpacity={0.6}
          hitSlop={BUTTON_SLOP}
          accessibilityRole="button"
          accessibilityLabel="Cancel dictation"
        >
          <Feather name="x" size={ICON} color={glyph} />
        </TouchableOpacity>
      </RNView>
    );
  }

  const failed = !blocked && !!state.error;
  // Blocked stays pressable: a disabled touchable (RN reads
  // accessibilityState.disabled as disabled) would swallow the tap that says why.
  // The reason is a sentence ("AI features are off for Acme: no BAA with
  // OpenAI yet."), longer than the one-line notice bar: a dialog shows it whole.
  // Not "off": the person's own switch is on; the team is what stops it.
  const explainBlocked = () => appAlert("Dictation isn't available", blocked!);
  const pressMic = () => {
    if (blocked) return explainBlocked();
    if (failed) return explainDictationFailure(state.error!, dictation.start);
    dictation.start();
  };
  return (
    <RNView style={[styles.row, !!blocked && styles.dim]}>
      <TouchableOpacity
        style={[styles.mic, failed && { backgroundColor: mixColor(Theme.red, 16, Theme.bg) }]}
        onPress={pressMic}
        activeOpacity={0.6}
        hitSlop={BUTTON_SLOP}
        accessibilityRole="button"
        accessibilityLabel="Dictate"
        accessibilityHint={blocked ?? state.error ?? undefined}
      >
        {/* The struck-through mic says "failed" or "not available here" without
            colour (the grayscale tablet). */}
        <Feather name={failed || blocked ? 'mic-off' : 'mic'} size={ICON} color={failed ? Theme.red : Theme.textMuted} />
      </TouchableOpacity>
    </RNView>
  );
}

/** The microphone is on: a dot that slowly fades in and out, still when the
 *  person asked iOS to reduce motion. A shape, so it reads without colour. */
function LiveDot({ color }: { color: string }) {
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    let live = true;
    let pulse: Animated.CompositeAnimation | null = null;
    const apply = (reduce: boolean) => {
      if (!live) return;
      pulse?.stop();
      pulse = null;
      opacity.setValue(1);
      if (reduce) return;
      pulse = Animated.loop(
        Animated.sequence([
          Animated.timing(opacity, { toValue: LIVE_DOT_FLOOR, duration: 900, useNativeDriver: true }),
          Animated.timing(opacity, { toValue: 1, duration: 900, useNativeDriver: true }),
        ]),
      );
      pulse.start();
    };
    AccessibilityInfo.isReduceMotionEnabled().then(apply, () => apply(false));
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', apply);
    return () => {
      live = false;
      pulse?.stop();
      sub.remove();
    };
  }, [opacity]);
  return (
    <Animated.View
      style={[styles.liveDot, { backgroundColor: color, opacity }]}
      accessible
      accessibilityRole="image"
      accessibilityLabel="Microphone on"
    />
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    width: 58,
  },
  mic: {
    ...S.imageButton,
    borderRadius: 16,
    marginLeft: 10,
  },
  // Recording: the live dot's 10pt, matching the idle mic's margin.
  liveSlot: {
    width: 10,
    height: 32,
    justifyContent: 'center',
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  // Blocked: dimmed, and still says why on a tap.
  dim: {
    opacity: 0.4,
  },
  // ✕ is quiet, like attach: send stays the one primary button.
  quiet: {
    ...S.imageButton,
    borderRadius: 16,
    backgroundColor: Theme.bgAlt,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
  },
  // Beside a bare send glyph: the same 32pt box, no fill or ring.
  bare: {
    ...S.imageButton,
  },
}));
