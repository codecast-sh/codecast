// Settings › Profile: keep my email from teammates (users.hide_email, off until turned on; convex lib/personNaming.ts).
// One press writes through the store's setHideEmail, which paints currentUser first; a refused write puts it back.
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./ui";

export function HideEmailRow() {
  const t = useT();
  const on = useInboxStore((s) => (s.currentUser as any)?.hide_email === true);
  const set = useInboxStore((s) => s.setHideEmail);
  const label = t("Hide my email from teammates");
  return (
    <SettingsRow label={label} description={t("Team admins still see it on the team page.")}>
      <Switch checked={on} onCheckedChange={set} aria-label={label} />
    </SettingsRow>
  );
}
