// One switch in the new-session sheet's settings group: the label at the left, wrapping when it is long or the text is large, and the
// switch whole at the right edge. Every switch of the group is drawn here, so they stay in one column.
import { StyleSheet, View as RNView } from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { SettingsSwitch } from '@/components/settings/SettingsUI';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';

export function NewSessionSwitchRow({ label, value, onValueChange, divider = true, testID }: { label: string; value: boolean; onValueChange: (on: boolean) => void; divider?: boolean; testID?: string }) {
  useTheme();
  return (
    <RNView style={divider ? [styles.row, styles.divider] : styles.row} testID={testID}>
      <RNText style={styles.label}>{label}</RNText>
      <RNView style={styles.slot}>
        <SettingsSwitch value={value} onValueChange={onValueChange} accessibilityLabel={label} />
      </RNView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, minHeight: 48, paddingHorizontal: Spacing.md },
  divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.borderLight },
  label: { fontSize: 14, color: Theme.textMuted, fontWeight: '500', flexShrink: 1 },
  slot: { height: 48, justifyContent: 'center', flexShrink: 0 },
}));
