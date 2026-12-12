import { StyleSheet, TouchableOpacity, type LayoutChangeEvent } from 'react-native';
import { useRouter } from 'expo-router';
import { Text } from '@/components/Themed';
import { useTheme, CHROME_FONT_CAP } from '@/constants/Theme';
import { useDecisionQueue } from '@codecast/web/hooks/useDecisionQueue';

// The decisions waiting on you, beside the inbox title: the same queue count
// web's sidebar, inbox panel and pager show. Nothing renders at zero.
// `short` draws the count alone, for a header with no room for the words.
export function DecisionsBadge({ short = false, onLayout }: { short?: boolean; onLayout?: (e: LayoutChangeEvent) => void } = {}) {
  const Theme = useTheme();
  const router = useRouter();
  const count = useDecisionQueue().length;
  if (count === 0) return null;
  return (
    <TouchableOpacity
      onPress={() => router.push('/decisions')}
      hitSlop={8}
      onLayout={onLayout}
      accessibilityLabel={`${count} to decide`}
      style={[styles.badge, { borderColor: Theme.orange + '66', backgroundColor: Theme.orange + '1a' }]}
    >
      <Text style={[styles.text, { color: Theme.orange }]} maxFontSizeMultiplier={CHROME_FONT_CAP}>
        {short ? count : `${count} to decide`}
      </Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  badge: { borderRadius: 10, borderWidth: 1, paddingHorizontal: 8, paddingVertical: 2 },
  text: { fontSize: 12, fontWeight: '600' },
});
