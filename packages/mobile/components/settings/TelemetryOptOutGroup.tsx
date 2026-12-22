import { useInboxStore } from '@codecast/web/store/inboxStore';
import { SettingsGroup, ToggleRow } from './SettingsUI';

/**
 * Turn off the telemetry codecast collects about this person (users.telemetry_opt_out, off until turned on;
 * convex lib/telemetryOptOut.ts). The row says what stays on.
 */
export function TelemetryOptOutGroup() {
  const on = useInboxStore((s) => (s.currentUser as any)?.telemetry_opt_out === true);
  const set = useInboxStore((s) => s.setTelemetryOptOut);
  return (
    <SettingsGroup title="Privacy">
      <ToggleRow
        label="Turn off telemetry"
        description="Sync, heartbeats and anything the product needs to work stay on."
        value={on}
        onValueChange={set}
      />
    </SettingsGroup>
  );
}
