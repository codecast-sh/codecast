import { StyleSheet, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import type { CardBarLine } from '@/lib/cardBars';

/** The trigger lines under a card (lib/cardBars): a bolt, the trigger's
 *  name, its state in the bolt's colour. They read with the card: the card
 *  above opens the session, where its triggers are listed. */
export function CardBars({ lines }: { lines: readonly CardBarLine[] }) {
  const Theme = useTheme();
  const tone = { running: Theme.green, attention: Theme.orange, normal: Theme.yellow, paused: Theme.textMuted0 } as const;
  return (
    <View style={styles.bars}>
      {lines.map((line) => (
        <View key={line.key} style={styles.line} accessible accessibilityLabel={`Trigger: ${line.title}`}>
          <Feather name="corner-down-right" size={12} color={Theme.textMuted0} />
          <Feather name="zap" size={11} color={tone[line.accent]} />
          <Text style={[styles.title, line.accent === 'paused' && styles.paused]} numberOfLines={1}>{line.title}</Text>
        </View>
      ))}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  bars: {
    paddingLeft: 40,
    paddingRight: 16,
    paddingBottom: 6,
    marginTop: -4,
  },
  line: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 24,
  },
  title: {
    flex: 1,
    fontSize: 12,
    color: Theme.textMuted,
  },
  paused: {
    opacity: 0.6,
  },
}));
