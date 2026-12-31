// A temporary session's marker in the session header, first in its row: how long until it expires ("14 min left"), or once it
// expired and until its rows go, when it will be deleted ("Deleted in 23 hr"). A press opens Keep, and Delete now while it counts
// down. An ordinary session draws nothing. The chip never truncates (its neighbours in the row shrink instead) and its hit area is
// 44 points tall.
import { useRef } from 'react';
import { ActivityIndicator, Pressable, StyleSheet } from 'react-native';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { Text as RNText } from '@/components/Themed';
import { CHIP_HEIGHT, chipShell, chipQuiet, chipText, CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { showActionSheet } from '@/lib/popups';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { confirmDeleteNow, keepSession, useTemporaryMark } from './temporaryControls';

/** The smallest touch target the platform guidelines ask for: the chip is a few points shorter, the rest is hit slop. */
export const TEMPORARY_CHIP_HIT_SIZE = 44;
const HIT_SLOP = Math.ceil(Math.max(0, TEMPORARY_CHIP_HIT_SIZE - CHIP_HEIGHT) / 2);

export function TemporaryChip({ conversationId, title, onDeleted }: { conversationId: string | null; title: string; onDeleted?: () => void }) {
  const Theme = useTheme();
  const { t } = useI18n();
  const mark = useTemporaryMark(conversationId);
  // The session this screen shows now: a delete confirmed after the screen moved to another session leaves nothing (the alert names,
  // and deletes, the session it was opened for).
  const shown = useRef(conversationId);
  shown.current = conversationId;
  const phase = mark?.row.phase;
  if (!conversationId || !mark || (phase !== 'active' && phase !== 'expired')) return null;
  const expired = phase === 'expired';
  // A Delete now waits for the server: the chip says so and cannot be pressed again (a refusal gives it back).
  const deleting = mark.deleting;
  // The read Delete now makes before it asks (up to six seconds): the chip is busy with the words it had, and cannot be pressed again.
  const busy = deleting || !!mark.reviewing;
  const line = mark.line ?? t('Temporary');
  return (
    <Pressable
      disabled={busy}
      onPress={() => showActionSheet(line, [
        { label: t('Keep'), icon: 'check', onPress: () => { void keepSession(t, conversationId); } },
        // The session is already hidden and its rows go when the day ends: Delete now has nothing left to do.
        ...(expired ? [] : [{ label: t('Delete now'), icon: 'trash-2' as const, destructive: true, onPress: () => confirmDeleteNow(t, conversationId, title, undefined, onDeleted && (() => { if (shown.current === conversationId) onDeleted(); })) }]),
      ])}
      style={styles.chip}
      hitSlop={{ top: HIT_SLOP, bottom: HIT_SLOP, left: HIT_SLOP, right: HIT_SLOP }}
      accessibilityRole="button"
      accessibilityLabel={deleting ? t('Deleting…') : line}
      accessibilityState={{ disabled: busy, busy }}
      testID="temporary-chip"
    >
      {mark.reviewing && !deleting ? <ActivityIndicator size="small" color={expired ? Theme.red : Theme.yellow} style={styles.spinner} testID="temporary-chip-busy" /> : <FontAwesome name="clock-o" size={11} color={expired ? Theme.red : Theme.yellow} />}
      <RNText style={[styles.text, expired && { color: Theme.red }]} maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} ellipsizeMode="clip">{deleting ? t('Deleting…') : mark.chip ?? line}</RNText>
    </Pressable>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  // No maxWidth (the shell caps a chip at 160) and no shrinking: the chip is the one thing in the row that is read whole.
  chip: { ...chipShell, ...chipQuiet(Theme), maxWidth: undefined, flexShrink: 0, minWidth: TEMPORARY_CHIP_HIT_SIZE, justifyContent: 'center' },
  spinner: { width: 11, height: 11, transform: [{ scale: 0.55 }] },
  text: { ...chipText, color: Theme.textMuted, flexShrink: 0 },
}));
