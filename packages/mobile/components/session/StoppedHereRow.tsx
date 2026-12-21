// The phone's counterpart of the web transcript's "you stopped here" line: a
// rule above the first message that came after the person's last view of this
// session, on any of their devices (web/lib/stoppedHere.ts places it,
// sessionViews.previousVisitOf says where).
import { StyleSheet, View } from 'react-native';
import { Text } from '@/components/Themed';
import { Theme } from '@/constants/Theme';
import { formatRelativeTime } from '@/components/sessionFormat';
import { deviceKind, newCountLabel, type StoppedHere } from '@codecast/web/lib/stoppedHere';

export function StoppedHereRow({ visit }: { visit: StoppedHere }) {
  const device = deviceKind(visit.surface);
  const count = newCountLabel(visit);
  const ago = formatRelativeTime(visit.until);
  return (
    <View style={styles.row} testID="stopped-here">
      <View style={styles.rule} />
      <Text style={styles.label}>{`you stopped here, ${ago}${device ? ` on ${device}` : ''}${count ? `, ${count} new` : ''}`}</Text>
      <View style={styles.rule} />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 12, paddingHorizontal: 16 },
  rule: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: Theme.cyan },
  label: { fontSize: 11, color: Theme.cyan },
});
