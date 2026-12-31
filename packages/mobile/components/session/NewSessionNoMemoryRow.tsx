// The new-session sheet's No memory switch, the row after Temporary. Off by default. On, the session starts without memory (fixed for
// its life, no control later) and one short line under the label says what that covers for the agent picked, and that it is not a
// sandbox. A tap on the line opens the full words. The words come from the daemon's table (shared noMemoryWords).
import { Pressable, StyleSheet, View as RNView } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { appAlert } from '@/lib/popups';
import { NewSessionSwitchRow } from './NewSessionSwitchRow';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { useNoMemoryMachineNote, useNoMemoryWords } from '@codecast/web/hooks/useNoMemory';

export function NewSessionNoMemoryRow({ value, onValueChange, agentType, deviceId }: { value: boolean; onValueChange: (on: boolean) => void; agentType: string; deviceId?: string | null }) {
  const Theme = useTheme();
  const { t } = useI18n();
  const words = useNoMemoryWords(agentType);
  const machineNote = useNoMemoryMachineNote(deviceId);
  const note = value ? machineNote : null;
  return (
    <RNView testID="new-session-no-memory">
      <NewSessionSwitchRow label={t('No memory')} value={value} onValueChange={onValueChange} divider={false} />
      {value ? (
        <Pressable onPress={() => appAlert(t('No memory'), words.details.join('\n\n'))} accessibilityRole="button" style={styles.lineWrap} testID="no-memory-line">
          <RNText style={styles.line}>{words.line}</RNText>
        </Pressable>
      ) : null}
      {note ? <RNText style={[styles.line, styles.note, { color: Theme.yellow }]} testID="no-memory-machine">{note}</RNText> : null}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  lineWrap: { paddingHorizontal: Spacing.md, paddingBottom: 10, marginTop: -4 },
  line: { fontSize: 12, color: Theme.textMuted, textDecorationLine: 'underline', textDecorationStyle: 'dotted' },
  note: { paddingHorizontal: Spacing.md, paddingBottom: 10, textDecorationLine: 'none' },
}));
