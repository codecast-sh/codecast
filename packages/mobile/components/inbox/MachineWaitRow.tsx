import { StyleSheet, TouchableOpacity } from 'react-native';
import { useRouter } from 'expo-router';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { useMachineWaits } from '@codecast/web/hooks/useMachineWaits';
import { machineWaitLine } from '@codecast/web/lib/machineWait';
import { Text as RNText } from '@/components/Themed';
import { deviceDisplayName, useDevices } from '@/components/DevicesSection';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';

/** One row per machine of the viewer's that sessions are waiting on, above the
 *  inbox list (web's MachineWaitNotices). It opens the machines screen, which
 *  lists those sessions under their machine. */
export function MachineWaitRow() {
  const Theme = useTheme();
  const router = useRouter();
  const { waits, now } = useMachineWaits();
  const { byId } = useDevices();
  return (
    <>
      {waits.map((w) => {
        const device = byId.get(w.deviceId);
        return (
          <TouchableOpacity key={w.deviceId} testID="machine-wait" accessibilityRole="button" style={styles.row} activeOpacity={0.7} onPress={() => router.push('/settings/devices')}>
            <FontAwesome name="exclamation-triangle" size={13} color={Theme.orange} />
            <RNText style={styles.text} numberOfLines={1}>{machineWaitLine(device ? deviceDisplayName(device) : '', w, now)}</RNText>
            <FontAwesome name="chevron-right" size={11} color={Theme.textMuted0} />
          </TouchableOpacity>
        );
      })}
    </>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 44,
    marginHorizontal: Spacing.md,
    marginBottom: Spacing.sm,
    paddingHorizontal: Spacing.md,
    borderRadius: 10,
    backgroundColor: Theme.orange + '1a',
  },
  text: { flex: 1, fontSize: 14, fontWeight: '500', color: Theme.text },
}));
