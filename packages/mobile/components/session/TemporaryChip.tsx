// A temporary session's marker in the session header, beside the Pages chip: how long until it expires. A press opens Keep and
// Delete now. An ordinary session draws nothing.
import { useRef } from 'react';
import { Pressable, StyleSheet } from 'react-native';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { Text as RNText } from '@/components/Themed';
import { chipShell, chipQuiet, chipText, CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { showActionSheet } from '@/lib/popups';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { confirmDeleteNow, keepSession, useTemporaryMark } from './temporaryControls';

export function TemporaryChip({ conversationId, title, onDeleted }: { conversationId: string | null; title: string; onDeleted?: () => void }) {
  const Theme = useTheme();
  const { t } = useI18n();
  const mark = useTemporaryMark(conversationId);
  // The session this screen shows now: a delete confirmed after the screen moved to another session leaves nothing (the alert names,
  // and deletes, the session it was opened for).
  const shown = useRef(conversationId);
  shown.current = conversationId;
  if (!conversationId || !mark || mark.row.phase !== 'active') return null;
  const line = mark.line ?? t('Temporary');
  return (
    <Pressable
      onPress={() => showActionSheet(line, [
        { label: t('Keep'), icon: 'check', onPress: () => { void keepSession(t, conversationId); } },
        { label: t('Delete now'), icon: 'trash-2', destructive: true, onPress: () => confirmDeleteNow(t, conversationId, title, undefined, onDeleted && (() => { if (shown.current === conversationId) onDeleted(); })) },
      ])}
      style={styles.chip}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={line}
      testID="temporary-chip"
    >
      <FontAwesome name="clock-o" size={11} color={Theme.yellow} />
      <RNText style={styles.text} maxFontSizeMultiplier={CHROME_FONT_CAP}>{line}</RNText>
    </Pressable>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  chip: { ...chipShell, ...chipQuiet(Theme) },
  text: { ...chipText, color: Theme.textMuted },
}));
