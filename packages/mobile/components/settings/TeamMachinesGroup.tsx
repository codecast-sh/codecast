// Settings → Team → Machines on the phone: the team machines the viewer can
// join, and their own state on each. `/settings/team#machines` (the link
// agents and the CLI give for joining one) opens the Team page with this group
// on it. Paints from the teamMachines store key; Join is its store action,
// confirmed with the same ledger the web's Join shows.
import { TouchableOpacity, View as RNView } from 'react-native';
import { pickLinuxUser } from '@codecast/shared/contracts/teamHosts';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { useSyncTeamMachines } from '@codecast/web/hooks/useSyncTeamMachines';
import { membershipPhase, myMembership, type TeamMachine } from '@codecast/web/lib/teamMachines';
import { teamMachineJoinLedger } from '@codecast/web/components/consequential/ledgers';
import { Text as RNText } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { appAlert } from '@/lib/popups';
import { SettingsGroup, settingsStyles } from './SettingsUI';

export function TeamMachinesGroup() {
  useSyncTeamMachines();
  const machines = useInboxStore((s) => s.teamMachines) as TeamMachine[];
  const activeTeamId = useInboxStore((s) => s.clientState.ui?.active_team_id);
  if (machines.length === 0) return null;
  return (
    <SettingsGroup title="Machines">
      {machines.map((m) => <MachineRow key={m._id} m={m} showTeam={String(m.team_id) !== String(activeTeamId ?? '')} />)}
    </SettingsGroup>
  );
}

function MachineRow({ m, showTeam }: { m: TeamMachine; showTeam: boolean }) {
  const Theme = useTheme();
  const me = useInboxStore((s) => s.currentUser) as any;
  const join = useInboxStore((s) => s.joinTeamMachine);
  const mine = myMembership(m, me?._id);
  const phase = membershipPhase(mine);

  const confirmJoin = () => {
    const linuxUser = pickLinuxUser(
      { github: me?.github_username, email: me?.email, name: me?.name },
      [m.admin_linux_user, ...m.members.map((r) => r.linux_user)],
    );
    const ledger = teamMachineJoinLedger({
      machine: m.name, team: m.team_name, admin: m.admin_name, linuxUser, members: m.members.length,
      load: m.load, adminOnline: m.admin_online,
    });
    appAlert(ledger.name, [ledger.subject, ...ledger.rows.map((r) => `${r.k}: ${r.v}`)].join('\n'), [
      { text: ledger.keep ?? 'Cancel', style: 'cancel' },
      { text: ledger.confirm, onPress: () => join(m._id) },
    ]);
  };

  const state =
    phase.kind === 'none' ? null
    : phase.kind === 'joining' ? { text: phase.stalled ? `Stalled · ${phase.label}` : `${phase.label} ${phase.step}/${phase.total}`, color: phase.stalled ? Theme.orange : Theme.blue }
    : phase.kind === 'failed' ? { text: `Join failed: ${phase.error}`, color: Theme.red }
    : phase.kind === 'removing' ? { text: 'Leaving', color: Theme.textMuted }
    : phase.kind === 'offline' ? { text: 'Your daemon is offline', color: Theme.textMuted }
    : phase.kind === 'sign-in' ? { text: 'Sign in to Claude there', color: Theme.orange }
    : { text: `Joined as ${mine?.linux_user ?? ''}`, color: Theme.green };
  const canJoin = phase.kind === 'none' || phase.kind === 'failed' || (phase.kind === 'joining' && phase.stalled);

  return (
    <RNView style={settingsStyles.row}>
      <RNView style={settingsStyles.rowText}>
        <RNText style={settingsStyles.label}>{m.name}</RNText>
        <RNText style={[settingsStyles.description, state ? { color: state.color } : null]} numberOfLines={2}>
          {state ? state.text : `${showTeam ? `${m.team_name} · ` : ''}${m.members.length} ${m.members.length === 1 ? 'member' : 'members'}`}
        </RNText>
      </RNView>
      {canJoin && me ? (
        <TouchableOpacity onPress={confirmJoin} accessibilityRole="button" accessibilityLabel={`Join ${m.name}`}
          style={{ backgroundColor: Theme.blue, borderRadius: 6, paddingHorizontal: 12, paddingVertical: 6 }}>
          <RNText style={{ color: '#fff', fontWeight: '600' }}>{phase.kind === 'none' ? 'Join' : 'Retry'}</RNText>
        </TouchableOpacity>
      ) : null}
    </RNView>
  );
}
