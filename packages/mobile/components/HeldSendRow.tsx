// Under a message the daemon is holding on purpose, the reason it gave. And
// the press that opens the live terminal, offered above the composer when
// only the pane can clear a hold.
import { Pressable, StyleSheet, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { deviceDisplayName, describeHold } from '@codecast/shared/contracts';
import { holdAction } from '@codecast/web/lib/holdFix';
import { compactAge } from '@codecast/web/lib/threadState';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { sendIsHeld } from '@codecast/web/store/inboxOverlays';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import type { Device } from '@/components/DevicesSection';

/** The machine that carries a conversation's messages, from the synced roster. */
export function useMessageMachine(conversationId: string): Device | undefined {
  return useInboxStore((s) => {
    const owner = (s.sessions[conversationId] ?? s.conversations[conversationId])?.owner_device_id;
    return owner ? (s.machineRoster as unknown as Device[]).find((d) => d.device_id === owner) : undefined;
  });
}

/** "Studio Mac is offline · 3h", or null while the machine is up. */
export function machineOfflineLine(device: Device | undefined, now = Date.now()): string | null {
  return device && !device.online ? `${deviceDisplayName(device)} is offline · ${compactAge(now - device.last_seen)}` : null;
}

export function HeldSendRow({ conversationId, reason, showToast }: { conversationId: string; reason: string; showToast: (msg: string) => void }) {
  const Theme = useTheme();
  const device = useMessageMachine(conversationId);
  const agentType = useInboxStore((s) => (s.sessions[conversationId] ?? s.conversations[conversationId])?.agent_type);
  // A machine that has since gone offline is the nearer cause.
  const offline = machineOfflineLine(device);
  const now = useCoarseNow(30_000);
  const stalled = useInboxStore((s) => sendIsHeld(s.sessions[conversationId], now));
  const hold = describeHold(reason, stalled);
  // Machine settings are the web's; the phone names the cause and leaves that fix to the computer.
  const action = offline || hold.fix === 'machine' ? null : holdAction(hold.fix, { _id: conversationId, agent_type: agentType }, device);
  const label = offline ?? (hold.onMachine && device ? `${hold.label} on ${deviceDisplayName(device)}` : hold.label);
  return (
    <RNView style={styles.row}>
      <RNText style={[styles.text, { color: Theme.textDim }]} numberOfLines={2}>{label}</RNText>
      {action && (
        <Pressable
          onPress={() => { action.run().catch((e) => { if (!wasDispatchFailureReported(e)) showToast("That didn't work. Check your connection and try again."); }); }}
          hitSlop={8}
          accessibilityRole="button"
        >
          <RNText style={[styles.text, { color: Theme.cyan, fontWeight: '600' }]}>{action.label}</RNText>
        </Pressable>
      )}
    </RNView>
  );
}

export function OpenTerminalButton({ onPress }: { onPress: () => void }) {
  const Theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      hitSlop={8}
      style={({ pressed }) => [styles.btn, { borderColor: Theme.accent, opacity: pressed ? 0.6 : 1 }]}
      accessibilityRole="button"
      accessibilityLabel="Open the live terminal"
      testID="open-terminal"
    >
      <Feather name="terminal" size={12} color={Theme.accent} />
      <RNText style={[styles.btnText, { color: Theme.accent }]}>Open terminal</RNText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8, alignSelf: 'flex-end', paddingHorizontal: 16, paddingTop: 2, paddingBottom: 4 },
  text: { fontSize: 10, fontStyle: 'italic', flexShrink: 1 },
  btn: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, height: 28, borderRadius: 14, borderWidth: 1 },
  btnText: { fontSize: 12, fontWeight: '600' },
});
