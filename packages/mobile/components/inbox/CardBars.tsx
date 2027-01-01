import { StyleSheet, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import type { CardBarLine } from '@/lib/cardBars';
import { usePausedRunsGoing } from '@codecast/web/hooks/usePausedRunGoing';

/** The trigger lines under a card (lib/cardBars): a bolt, the trigger's
 *  name, its state in the bolt's colour. They read with the card: the card
 *  above opens the session, where its triggers are listed. */
export function CardBars({ lines }: { lines: readonly CardBarLine[] }) {
  return (
    <View style={styles.bars}>
      {lines.map((line) => <CardBarLineRow key={line.key} line={line} />)}
    </View>
  );
}

function CardBarLineRow({ line }: { line: CardBarLine }) {
  const Theme = useTheme();
  const tone = { running: Theme.green, attention: Theme.orange, normal: Theme.yellow, paused: Theme.textMuted0 } as const;
  // A paused trigger whose run is still going keeps its dim title and wears the running bolt (unless the line says a run went wrong).
  const runLive = usePausedRunsGoing(line.tasks) > 0 && line.accent !== 'attention';
  return (
    <View style={styles.line} accessible accessibilityLabel={`Trigger: ${line.title}`}>
      <Feather name="corner-down-right" size={12} color={Theme.textMuted0} />
      <Feather name="zap" size={11} color={runLive ? Theme.green : tone[line.accent]} />
      <Text style={[styles.title, line.accent === 'paused' && styles.paused]} numberOfLines={1}>{line.title}</Text>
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
