// Settings › Profile › Privacy: one switch that turns off the telemetry codecast collects about a person
// (users.telemetry_opt_out, off until they turn it on; convex lib/telemetryOptOut.ts). The row says what stays on.
import { ShieldOff } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./ui";

export function TelemetryOptOutSection() {
  const t = useT();
  const on = useInboxStore((s) => (s.currentUser as any)?.telemetry_opt_out === true);
  const set = useInboxStore((s) => s.setTelemetryOptOut);
  const label = t("Turn off telemetry");
  return (
    <SettingsSection title={t("Privacy")} icon={ShieldOff}>
      <SettingsRow label={label} description={t("Sync, heartbeats and anything the product needs to work stay on.")}>
        <Switch checked={on} onCheckedChange={set} aria-label={label} />
      </SettingsRow>
    </SettingsSection>
  );
}
