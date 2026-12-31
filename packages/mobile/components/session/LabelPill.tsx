// The new-session sheet's label: the one the session files under, or the offer to pick one.
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Text } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { labelHexColor } from '@/lib/labelColors';

export function LabelPill({ label, empty, onPress }: { label: { name: string } | null | undefined; empty: string; onPress: () => void }) {
  useTheme();
  return (
    <View style={styles.row}>
      <TouchableOpacity style={[styles.pill, !label && styles.pillEmpty]} onPress={onPress} activeOpacity={0.7}>
        {label ? (
          <>
            <View style={[styles.dot, { backgroundColor: labelHexColor(label.name) }]} />
            <Text style={[styles.text, { color: labelHexColor(label.name) }]} numberOfLines={1}>
              {label.name}
            </Text>
          </>
        ) : (
          <Text style={styles.text}>{empty}</Text>
        )}
      </TouchableOpacity>
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', marginTop: Spacing.md },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: Theme.borderLight,
  },
  pillEmpty: { borderStyle: 'dashed' },
  dot: { width: 6, height: 6, borderRadius: 2 },
  text: { fontSize: 12, color: Theme.textMuted0, fontWeight: '500' },
}));
