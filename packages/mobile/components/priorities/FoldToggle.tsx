// Collapse all / Expand all on the phone: the last 44pt icon in the
// Priorities toolbar row, drawn as its Compact button is (web's FoldToggle).
import { StyleSheet, TouchableOpacity } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { themedStyles, useTheme } from '@/constants/Theme';

/** Collapse all when anything drawn is open, Expand all once every heading is folded. */
export function CollapseAllButton({ allFolded, onToggle }: { allFolded: boolean; onToggle: () => void }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity
      onPress={onToggle}
      style={[styles.icon, allFolded && { backgroundColor: Theme.bgAlt }]}
      accessibilityRole="button"
      accessibilityLabel={allFolded ? 'Expand all' : 'Collapse all'}
      accessibilityState={{ selected: allFolded }}
      testID="priorities-collapse-all"
    >
      <Feather name={allFolded ? 'chevrons-down' : 'chevrons-up'} size={16} color={allFolded ? Theme.text : Theme.textMuted} />
    </TouchableOpacity>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  icon: { width: 44, height: 44, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
}));
