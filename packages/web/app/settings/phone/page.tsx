// The Phone section of the settings modal: pairing a phone with codecast's
// own number (components/settings/PhoneSettings).
import { SettingsPanel } from "../../../components/settings/ui";
import { PhoneSettings } from "../../../components/settings/PhoneSettings";

export default function PhoneSettingsPage() {
  return (
    <SettingsPanel>
      <PhoneSettings />
    </SettingsPanel>
  );
}
