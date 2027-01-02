// Settings → General → Interface: a session that stops with work left is told to continue, once per message from its
// person (users.auto_continue_stalled, off until turned on; convex lib/recoverQuietTurn.ts).
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { ConsequentialSwitch } from "../consequential/ConsequentialSwitch";
import { autoContinueLedger } from "../consequential/autoContinueLedger";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./ui";

export function AutoContinueRow() {
  const t = useT();
  const on = useInboxStore((s) => (s.currentUser as any)?.auto_continue_stalled === true);
  const set = useInboxStore((s) => s.setAutoContinueStalled);
  const label = t("Continue stalled sessions");
  return (
    <SettingsRow label={label} description={t("When a session stops with work left, tell it once to go on. If it stops again, it goes to Needs You.")}>
      <ConsequentialSwitch
        on={on}
        ledger={autoContinueLedger()}
        onTurnOn={() => set(true)}
        onTurnOff={() => set(false)}
        trigger={({ on, press }) => <Switch checked={on} onCheckedChange={press} aria-label={label} />}
      />
    </SettingsRow>
  );
}
