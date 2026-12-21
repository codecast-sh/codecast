// The priority a session serves, in its header's chip row: the line web draws
// under a session's pinned state (components/priorities/PriorityPinLine),
// "#2 Title · 3/5", from the same priorities.pinLine answer
// (hooks/usePriorityPinLine). A tap opens the priority's screen.
import { Pressable, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { router } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { Text } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { usePriorityPinLine } from '@codecast/web/hooks/usePriorityPinLine';

export function SessionPriorityChip({ conversationId, style, textStyle, maxFontSizeMultiplier }: {
  conversationId: string | null;
  style: StyleProp<ViewStyle>;
  textStyle: StyleProp<TextStyle>;
  maxFontSizeMultiplier?: number;
}) {
  const Theme = useTheme();
  const line = usePriorityPinLine(conversationId ?? '');
  if (!line) return null;
  const counts = line.critical_total > 0 ? ` · ${line.critical_done}/${line.critical_total}` : '';
  return (
    <Pressable
      style={style}
      onPress={() => router.push(`/priority/${line.short_id}` as never)}
      accessibilityRole="link"
      accessibilityLabel={`Priority${line.rank != null ? ` ${line.rank}` : ''}: ${line.title}${line.critical_total > 0 ? `, ${line.critical_done} of ${line.critical_total} critical tasks done` : ''}`}
      testID="session-priority-chip"
    >
      <Feather name="target" size={10} color={Theme.cyan} />
      <Text maxFontSizeMultiplier={maxFontSizeMultiplier} style={textStyle} numberOfLines={1}>
        {line.rank != null ? `#${line.rank} ` : ''}{line.title}{counts}
      </Text>
    </Pressable>
  );
}
