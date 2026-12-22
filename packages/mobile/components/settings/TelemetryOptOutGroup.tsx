import { useInboxStore } from '@codecast/web/store/inboxStore';
import { appAlert } from '@/lib/popups';
import { SettingsGroup, ToggleRow } from './SettingsUI';

/**
 * Turn off the telemetry codecast collects about this person (users.telemetry_opt_out, off until turned on;
 * convex lib/telemetryOptOut.ts). Turning it on deletes what is already stored (replays, error reports, daemon
 * logs), so it asks first, the way the phone's other deletes do; turning it off is one press.
 */
export function TelemetryOptOutGroup() {
  const on = useInboxStore((s) => (s.currentUser as any)?.telemetry_opt_out === true);
  const set = useInboxStore((s) => s.setTelemetryOptOut);
  return (
    <SettingsGroup title="Privacy">
      <ToggleRow
        label="Turn off telemetry"
        description="Deletes your stored replays, error reports and daemon logs. Sync, heartbeats and what the product needs to work stay on."
        value={on}
        onValueChange={(next) => {
          if (!next) return set(false);
          appAlert('Turn off telemetry?', 'Deletes your stored replays, error reports and daemon logs. Sync, heartbeats and what the product needs to work stay on. This can\'t be undone.', [
            { text: 'Not now', style: 'cancel' },
            { text: 'Turn off and delete', style: 'destructive', onPress: () => set(true) },
          ]);
        }}
      />
    </SettingsGroup>
  );
}
