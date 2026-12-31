import {
  useMemo } from 'react';
import { View as RNView,
  StyleSheet,
} from 'react-native';
import { Text as RNText } from '@/components/Themed';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { Theme, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { deviceDisplayName, type DeviceClaudeProfileInventory } from '@codecast/shared/contracts';
import type { ClaudeProfileLooks } from '@codecast/shared/contracts/claudeProfileLook';
import type { AgentProfileLooks } from '@codecast/shared/contracts/agentProfile';
import type { DeviceCodexProfileInventory } from '@codecast/shared/contracts/codexProfile';
import { opencodeStoreNote, type DeviceOpencodeProfileInventory } from '@codecast/shared/contracts/opencodeProfile';
import { AgentProfileLookRows, ClaudeProfileLookRows } from '@/components/ClaudeProfileLookRows';
import { LeavingLogins, LoginsFrom } from '@/components/LoginNotices';
import { MachineWaitingSessions } from '@/components/MachineWaitingSessions';
import { useMachineWaits } from '@codecast/web/hooks/useMachineWaits';
import { machineWaitReason, waitingFirst } from '@codecast/web/lib/machineWait';
import { type CloudAgentSetupBlock, type LoginAnswer, type LoginReport, syncHoldOf } from '@codecast/shared/contracts';
import { describeDeviceFreeze } from '@codecast/web/lib/daemonHealthCopy';

/**
 * Device awareness for the phone. A session runs on exactly one device; these
 * surface which one and whether it's online. The remote Mac is only ever an owner
 * via an explicit move — auto-routing lands on the most-recently-active local
 * laptop/desktop (see convex/deviceRouting).
 */

export type Device = {
  /** The agents its heartbeat reports; unset on an older daemon. */
  agent_clis?: string[];
  device_id: string;
  label: string;
  /** A name set in Settings. The shared display function prefers it. */
  display_name?: string | null;
  platform: string;
  last_seen: number;
  is_remote: boolean;
  local_project_roots: string[];
  online: boolean;
  /** How long its daemon's loop was blocked in the last hour (describeDeviceFreeze). */
  loop_freeze_1h_ms?: number | null;
  loop_freeze_max_ms?: number | null;
  loop_freeze_top?: string | null;
  /** Among them, why its sync waits (syncHoldOf). */
  cloud_agent_blocks?: CloudAgentSetupBlock[];
  /** Claude provider profiles the machine reports, and the looks a person gave them. */
  claude_profiles?: DeviceClaudeProfileInventory;
  claude_profile_looks?: ClaudeProfileLooks;
  /** The same for Codex and OpenCode, and the looks for the agents after Claude by agent then profile id. */
  codex_profiles?: DeviceCodexProfileInventory;
  opencode_profiles?: DeviceOpencodeProfileInventory;
  agent_profile_looks?: AgentProfileLooks;
  /** An OpenCode store here has neither generation's tables (opencodeStoreNote words it). */
  opencode_store_unreadable?: boolean;
  /** The logins it sends to the person's machines, and the presses on them its daemon has not carried out (web lib/loginNotices). */
  login_report?: LoginReport;
  login_answers?: LoginAnswer[];
  /** The newer codecast release this machine could take, when it knows of one. */
  update_available?: string;
};

/** Naming lives in the shared contract so the phone and the web agree. */
export { deviceDisplayName };

export function deviceColor(d: Device): string {
  if (d.is_remote) return Theme.violet;
  if (/linux/i.test(d.platform)) return Theme.orange;
  return Theme.cyan;
}

export function deviceIcon(d: Device): React.ComponentProps<typeof FontAwesome>['name'] {
  if (d.is_remote) return 'server';
  if (/linux/i.test(d.platform)) return 'terminal';
  return 'laptop';
}

export function relativeSeen(lastSeen: number): string {
  const s = Math.max(0, Math.round((Date.now() - lastSeen) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function useDevices() {
  // The persisted machine roster, fed app-wide (StoreSyncBridge useSyncDevices).
  const devices = useInboxStore((s) => s.machineRoster) as unknown as Device[];
  return useMemo(() => {
    const byId = new Map(devices.map((d) => [d.device_id, d]));
    return { devices, byId, loaded: devices.length > 0 };
  }, [devices]);
}

/** Full devices list for the Settings screen. The settings page that hosts it
 *  carries the title in its nav bar, so it can drop the section heading. */
export function DevicesSection({ showTitle = true }: { showTitle?: boolean } = {}) {
  const Theme = useTheme();
  const { devices } = useDevices();
  const { waits, now } = useMachineWaits();
  const sorted = useMemo(
    () =>
      waitingFirst([...devices].sort(
        (a, b) =>
          Number(b.online) - Number(a.online) ||
          Number(a.is_remote) - Number(b.is_remote) ||
          b.last_seen - a.last_seen,
      ), waits),
    [devices, waits],
  );

  return (
    <RNView style={styles.section}>
      {showTitle && <RNText style={styles.sectionTitle}>Devices</RNText>}
      <RNView style={styles.card}>
        {sorted.length === 0 ? (
          <RNView style={styles.setting}>
            <RNText style={styles.empty}>No devices yet. Run the codecast daemon on a machine.</RNText>
          </RNView>
        ) : (
          sorted.map((d, i) => {
            const color = deviceColor(d);
            const freeze = describeDeviceFreeze(d);
            const hold = d.online ? syncHoldOf(d) : undefined;
            const wait = waits.find((w) => w.deviceId === d.device_id);
            return (
              <RNView key={d.device_id}>
                {i > 0 && <RNView style={styles.divider} />}
                <RNView style={styles.row}>
                  <FontAwesome name={deviceIcon(d)} size={18} color={color} style={{ width: 24 }} />
                  <RNView style={{ flex: 1, minWidth: 0 }}>
                    <RNView style={styles.rowTop}>
                      <RNText style={styles.name} numberOfLines={1}>
                        {deviceDisplayName(d)}
                      </RNText>
                      {d.is_remote && (
                        <RNView style={[styles.tag, { borderColor: Theme.violet + '55' }]}>
                          <RNText style={[styles.tagText, { color: Theme.violet }]}>Remote</RNText>
                        </RNView>
                      )}
                    </RNView>
                    <RNText style={styles.sub} numberOfLines={1}>
                      {d.online ? 'Online' : `Last seen ${relativeSeen(d.last_seen)}`}
                      {d.local_project_roots.length > 0 ? ` · ${d.local_project_roots.length} checkouts` : ''}
                    </RNText>
                    {opencodeStoreNote(d) && (
                      <RNText style={[styles.sub, { color: Theme.yellow }]} numberOfLines={2}>
                        {opencodeStoreNote(d)}
                      </RNText>
                    )}
                    <LoginsFrom d={d} devices={devices} />
                    {hold && <RNText style={[styles.sub, { color: Theme.orange }]}>{hold}</RNText>}
                    {freeze && (
                      <RNText style={[styles.sub, freeze.colorVar === '--sol-orange' ? { color: Theme.orange } : null]} numberOfLines={1}>{freeze.text}</RNText>
                    )}
                  </RNView>
                  <RNView style={[styles.dot, { backgroundColor: d.online ? Theme.green : Theme.textMuted0 }]} />
                </RNView>
                <LeavingLogins d={d} devices={devices} />
                {wait && <MachineWaitingSessions wait={wait} now={now} reason={machineWaitReason(d)} />}
                <ClaudeProfileLookRows d={d} />
                <AgentProfileLookRows d={d} agent="codex" />
              </RNView>
            );
          })
        )}
      </RNView>
      <RNText style={styles.footnote}>
        New sessions and messages from your phone run on your most-recently-active local machine. The remote Mac
        only runs a session you explicitly move there.
      </RNText>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  dot: { width: 6, height: 6, borderRadius: 3 },
  section: { marginBottom: Spacing.xl },
  sectionTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: Theme.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginBottom: Spacing.sm,
    marginLeft: Spacing.sm,
  },
  card: {
    backgroundColor: Theme.bgAlt,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    overflow: 'hidden',
  },
  setting: { paddingHorizontal: Spacing.lg, paddingVertical: Spacing.md },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: Spacing.lg, paddingVertical: Spacing.md },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  name: { fontSize: 16, fontWeight: '500', color: Theme.text, flexShrink: 1 },
  sub: { fontSize: 13, color: Theme.textMuted, marginTop: 2 },
  tag: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 1 },
  tagText: { fontSize: 10, fontWeight: '600' },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: Theme.borderLight, marginLeft: Spacing.lg },
  empty: { fontSize: 14, color: Theme.textMuted },
  footnote: { fontSize: 12, color: Theme.textMuted, marginTop: Spacing.sm, marginHorizontal: Spacing.sm, lineHeight: 17 },
}));
