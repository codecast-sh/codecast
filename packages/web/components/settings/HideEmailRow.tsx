// Settings › Profile: keep my email from teammates (users.hide_email, off until turned on; convex lib/personNaming.ts).
// One press writes through the store's setHideEmail, which paints currentUser first; a refused write puts it back.
// The server's answer says whether the press also changed the person's name (a name that was part of the address is
// replaced while hiding, and put back when it ends), and the row says so in one line. A write queued offline has no
// answer here (the store rejects it as parked), so it shows no line; the name field still follows the account once it syncs.
import { useRef, useState } from "react";
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./ui";

export function HideEmailRow() {
  const t = useT();
  const on = useInboxStore((s) => (s.currentUser as any)?.hide_email === true);
  const setHideEmail = useInboxStore((s) => s.setHideEmail);
  const [named, setNamed] = useState<{ on: boolean; name: string } | null>(null);
  const label = t("Hide my email from teammates");
  const presses = useRef(0);
  const set = (enabled: boolean) => {
    const press = ++presses.current;
    setNamed(null);
    setHideEmail(enabled).then(
      (answer) => {
        // Only the newest press speaks: an earlier one may answer after it.
        if (press === presses.current && answer?.name_changed && answer.name) setNamed({ on: enabled, name: answer.name });
      },
      () => {},
    );
  };
  return (
    <SettingsRow
      label={label}
      description={
        <>
          {t("Team admins still see it on the team page. Text written before stays as it was, except task comments, project updates and plan notes.")}
          {named && (
            <span role="status" className="mt-1 block text-sol-text">
              {named.on
                ? t("Your name is now {name}, because the old one was part of your address", { name: named.name })
                : t("Your name is {name} again", { name: named.name })}
            </span>
          )}
        </>
      }
    >
      <Switch checked={on} onCheckedChange={set} aria-label={label} />
    </SettingsRow>
  );
}
