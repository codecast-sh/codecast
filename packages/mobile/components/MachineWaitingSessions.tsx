import { useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { machineWaitCause, machineWaitDetail, rowBlock, type MachineWaitReason } from '@codecast/web/lib/machineWait';
import { compactAge } from '@codecast/web/lib/threadState';
import type { InboxSession } from '@codecast/web/store/inboxStore';
import type { MachineWait } from '@codecast/shared/contracts';
import { Text as RNText } from '@/components/Themed';
import { sessionTitle } from '@/components/sessionFormat';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';

const SHOWN = 8;

/** The sessions waiting on a machine, longest wait first, each opening itself
 *  (web's MachineWaitingSessions). */
export function MachineWaitingSessions({ wait, now, reason = 'unreachable' }: { wait: MachineWait<InboxSession>; now: number; reason?: MachineWaitReason }) {
  const Theme = useTheme();
  const router = useRouter();
  const [all, setAll] = useState(false);
  const cause = machineWaitCause(wait.rows, reason);
  return (
    <RNView style={styles.box}>
      <RNText style={styles.head}>{cause.label}</RNText>
      <RNText style={styles.sub}>{machineWaitDetail(wait, now)}</RNText>
      {(all ? wait.rows : wait.rows.slice(0, SHOWN)).map(({ row, since }) => (
        <TouchableOpacity key={row._id} style={styles.row} accessibilityRole="button" activeOpacity={0.6} onPress={() => router.push(`/session/${row._id}`)}>
          <RNView style={styles.titleBox}>
            <RNText style={styles.title} numberOfLines={1}>{sessionTitle(row as never)}</RNText>
            {!cause.shared && <RNText style={styles.age} numberOfLines={1}>{rowBlock(row, reason).label}</RNText>}
          </RNView>
          <RNText style={styles.age}>{compactAge(now - since)}</RNText>
          <FontAwesome name="chevron-right" size={10} color={Theme.textMuted0} />
        </TouchableOpacity>
      ))}
      {!all && wait.rows.length > SHOWN && (
        <TouchableOpacity style={styles.row} onPress={() => setAll(true)} activeOpacity={0.6}>
          <RNText style={styles.age}>Show all {wait.rows.length}</RNText>
        </TouchableOpacity>
      )}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  box: { marginHorizontal: Spacing.lg, marginBottom: Spacing.md, paddingVertical: Spacing.sm, borderRadius: 8, backgroundColor: Theme.orange + '14' },
  head: { fontSize: 13, fontWeight: '600', color: Theme.orange, paddingHorizontal: Spacing.md },
  sub: { fontSize: 13, color: Theme.textMuted, paddingHorizontal: Spacing.md, paddingBottom: 2 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 40, paddingHorizontal: Spacing.md },
  titleBox: { flex: 1, minWidth: 0 },
  title: { fontSize: 14, color: Theme.text },
  age: { fontSize: 13, color: Theme.textMuted },
}));
