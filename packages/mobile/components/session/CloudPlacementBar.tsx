// Above the composer of a session whose cloud machine could not take it: why,
// and the machines that have room, one press each. A session that went to
// another machine than the one asked for keeps one line saying so. The phone
// twin of web's CloudPlacementStrip, over the same record and the same command.
import { useState } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import * as Haptics from 'expo-haptics';
import { deviceDisplayName, machinesWithRoom, runsOnOtherHost } from '@codecast/shared/contracts';
import { isParkedDispatchError } from '@codecast/web/store/mutativeMiddleware';
import { useInboxStore, viewerCommandsSession } from '@codecast/web/store/inboxStore';
import { Text } from '@/components/Themed';
import { useDevices } from '@/components/DevicesSection';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';

export function CloudPlacementBar({ conversationId }: { conversationId: string }) {
  const Theme = useTheme();
  // Wake only on the fields shown: the row itself churns with every heartbeat.
  useInboxStore((s) => {
    const r = s.sessions[conversationId];
    const p = r?.cloud_placement_progress;
    return p ? `${r.cloud_placement ?? ''}|${p.at}|${p.failed_at ?? ''}|${p.placed_at ?? ''}|${r.owner_device_id ?? ''}|${r.session_error ?? ''}` : '';
  });
  const { byId } = useDevices();
  // The refusal the person answered: a later one offers its own buttons.
  const [answered, setAnswered] = useState<number | null>(null);
  const state = useInboxStore.getState();
  const row = state.sessions[conversationId];
  const p = row?.cloud_placement_progress;
  const elsewhere = runsOnOtherHost(row);
  if (!row || !p || (!p.failed_at && !elsewhere)) return null;

  const nameOf = (deviceId: string | undefined, hostId: string) => {
    const d = deviceId ? byId.get(deviceId) : undefined;
    return d ? deviceDisplayName(d) : hostId;
  };
  if (elsewhere) {
    return (
      <View style={styles.line} testID="cloud-placement">
        <FontAwesome name="cloud" size={12} color={Theme.violet} />
        <Text style={styles.note} numberOfLines={2}>
          <Text style={styles.name}>{nameOf(p.host_device_id, p.host_id)}</Text>
          {` instead of ${nameOf(p.moved_from!.host_device_id, p.moved_from!.host_id)} · ${p.moved_from!.why}`}
        </Text>
      </View>
    );
  }

  const start = (deviceId?: string) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setAnswered(p.failed_at!);
    // A refused command is said by the app's own notice; the buttons come back. One held for the connection goes by itself.
    useInboxStore.getState().convCommand(conversationId, 'resumeSession', deviceId ? { device_id: deviceId } : undefined)
      .catch((e: unknown) => { if (!isParkedDispatchError(e)) setAnswered(null); });
  };
  const starting = answered === p.failed_at;
  // Starting it is a command only its runner or second owner may send.
  const mayStart = viewerCommandsSession(row, state.currentUser?._id);
  return (
    <View style={styles.bar} testID="cloud-placement">
      <View style={styles.head}>
        <FontAwesome name="cloud" size={13} color={Theme.red} style={{ marginTop: 2 }} />
        <Text style={styles.text}>{row.session_error || `Could not start on ${nameOf(p.host_device_id, p.host_id)}`}</Text>
      </View>
      {mayStart && (starting ? <Text style={styles.note}>Starting…</Text> : (
        <View style={styles.machines}>
          {machinesWithRoom(p).map((r) => {
            const name = nameOf(r.host_device_id, r.host_id);
            return (
              <TouchableOpacity key={r.host_id} style={styles.button} onPress={() => start(r.host_device_id)} accessibilityRole="button" accessibilityLabel={`Start on ${name}`}>
                <Text style={styles.name} numberOfLines={1}>{`Start on ${name}`}</Text>
                {r.free_gb !== undefined && <Text style={[styles.note, { flexShrink: 0 }]}>{`${r.free_gb} GB free`}</Text>}
              </TouchableOpacity>
            );
          })}
          <TouchableOpacity style={styles.button} onPress={() => start()} accessibilityRole="button">
            <Text style={styles.name}>Try again</Text>
          </TouchableOpacity>
        </View>
      ))}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  line: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm, marginHorizontal: Spacing.md, marginVertical: 6 },
  bar: {
    gap: Spacing.sm,
    marginHorizontal: Spacing.md,
    marginVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.red + '55',
    backgroundColor: Theme.red + '12',
  },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: Spacing.sm },
  text: { flex: 1, fontSize: 13, lineHeight: 18, color: Theme.text },
  machines: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.sm },
  button: { flexDirection: 'row', alignItems: 'center', gap: 6, maxWidth: '100%', minHeight: 36, paddingHorizontal: Spacing.md, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.red + '55', backgroundColor: Theme.bg },
  name: { flexShrink: 1, fontSize: 13, fontWeight: '600', color: Theme.text },
  note: { flexShrink: 1, fontSize: 12, color: Theme.textMuted },
}));
