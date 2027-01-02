// Under the new-session sheet's Context row while Isolated is picked (fixed for the session's life, no control later): one short line
// says what that covers for the agent picked, and that it is not a sandbox. A tap on it opens the full words, which come from the
// daemon's table (shared noMemoryWords).
import { Pressable, StyleSheet, View as RNView } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { appAlert } from '@/lib/popups';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { useNoMemoryMachineNote, useNoMemoryWords } from '@codecast/web/hooks/useNoMemory';

export function NewSessionIsolatedNote({ agentType, deviceId }: { agentType: string; deviceId?: string | null }) {
  const Theme = useTheme();
  const { t } = useI18n();
  const words = useNoMemoryWords(agentType);
  const machineNote = useNoMemoryMachineNote(deviceId);
  return (
    <RNView style={styles.wrap} testID="new-session-isolated-note">
      <Pressable onPress={() => appAlert(t('Isolated'), words.details.join('\n\n'))} accessibilityRole="button" testID="no-memory-line">
        <RNText style={styles.line}>{words.line}</RNText>
      </Pressable>
      {machineNote ? <RNText style={[styles.line, styles.note, { color: Theme.yellow }]} testID="no-memory-machine">{machineNote}</RNText> : null}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  wrap: { paddingHorizontal: Spacing.md, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.borderLight },
  line: { fontSize: 12, color: Theme.textMuted, textDecorationLine: 'underline', textDecorationStyle: 'dotted' },
  note: { marginTop: 6, textDecorationLine: 'none' },
}));
