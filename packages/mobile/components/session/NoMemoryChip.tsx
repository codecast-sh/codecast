// A session without memory's marker in the session header, beside the temporary one. A press says what it means for the agent the
// session runs on (the daemon's table, shared noMemoryWords). It reads the row's `no_memory`, so a start shows it at once and a fork,
// a subagent or a spawned session shows it as well. A session with memory draws nothing.
import { Pressable, StyleSheet } from 'react-native';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { Text as RNText } from '@/components/Themed';
import { CHIP_HEIGHT, chipShell, chipQuiet, chipText, CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { appAlert } from '@/lib/popups';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { useNoMemoryAgent } from '@codecast/web/hooks/useNoMemory';
import { noMemoryWords } from '@codecast/shared/contracts/noMemoryWords';

const HIT_SLOP = Math.ceil(Math.max(0, 44 - CHIP_HEIGHT) / 2);

export function NoMemoryChip({ conversationId }: { conversationId: string | null }) {
  const Theme = useTheme();
  const { t } = useI18n();
  const mark = useNoMemoryAgent(conversationId);
  if (!mark) return null;
  return (
    <Pressable
      onPress={() => appAlert(t('Isolated'), noMemoryWords(mark.agentType, t).details.join('\n\n'))}
      style={styles.chip}
      hitSlop={{ top: HIT_SLOP, bottom: HIT_SLOP, left: HIT_SLOP, right: HIT_SLOP }}
      accessibilityRole="button"
      accessibilityLabel={t('Isolated')}
      testID="no-memory-chip"
    >
      <FontAwesome name="chain-broken" size={11} color={Theme.violet} />
      <RNText style={styles.text} maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} ellipsizeMode="clip">{t('Isolated')}</RNText>
    </Pressable>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  chip: { ...chipShell, ...chipQuiet(Theme), maxWidth: undefined, flexShrink: 0, justifyContent: 'center' },
  text: { ...chipText, color: Theme.textMuted, flexShrink: 0 },
}));
