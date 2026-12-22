// Settings › Profile › Privacy: one switch that turns off the telemetry codecast collects about a person
// (users.telemetry_opt_out, off until they turn it on; convex lib/telemetryOptOut.ts). Turning it on deletes what is
// already stored (replays, error reports, daemon logs), so it goes through the shared review; turning it off is one press.
import { ShieldOff } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { ConsequentialSwitch } from "../consequential/ConsequentialSwitch";
import { telemetryOptOutLedger } from "../consequential/telemetryOptOutLedger";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./ui";

export function TelemetryOptOutSection() {
  const t = useT();
  const on = useInboxStore((s) => (s.currentUser as any)?.telemetry_opt_out === true);
  const set = useInboxStore((s) => s.setTelemetryOptOut);
  const label = t("Turn off telemetry");
  return (
    <SettingsSection title={t("Privacy")} icon={ShieldOff}>
      <SettingsRow label={label} description={t("Deletes your stored replays, error reports and daemon logs. Sync, heartbeats and what the product needs to work stay on.")}>
        <ConsequentialSwitch
          on={on}
          ledger={telemetryOptOutLedger()}
          onTurnOn={() => set(true)}
          onTurnOff={() => set(false)}
          trigger={({ on: isOn, press }) => <Switch checked={isOn} onCheckedChange={press} aria-label={label} />}
        />
      </SettingsRow>
    </SettingsSection>
  );
}
