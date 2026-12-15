// Settings → General → Interface: clear a session from the inbox when its pull
// request ends (users.clear_sessions_on_pr, off until a person turns it on;
// convex prSessionClear.ts). Two switches over one stored mode: the second,
// a pull request closed without merging, is drawn only while the first is on,
// as the phone draws it and as the notification pages gate their dependent rows.
// Every sibling row of the Interface section carries a description, so the first does too.
import { clearOnPrModeFor, clearOnPrSwitches } from "@codecast/shared/contracts/prClearSetting";
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./ui";

export function ClearOnPrRows() {
  const t = useT();
  const mode = useInboxStore((s) => (s.currentUser as any)?.clear_sessions_on_pr);
  const set = useInboxStore((s) => s.setClearSessionsOnPr);
  const { onMerge, onClose } = clearOnPrSwitches(mode);
  const onMergeLabel = t("Close sessions that committed to a pull request once it merges");
  const onCloseLabel = t("Also when it closes without merging");
  return (
    <>
      <SettingsRow label={onMergeLabel} description={t("Running, waiting and pinned ones stay.")}>
        <Switch checked={onMerge} onCheckedChange={(v) => set(clearOnPrModeFor(v, onClose))} aria-label={onMergeLabel} />
      </SettingsRow>
      {onMerge && (
        <SettingsRow label={onCloseLabel}>
          <Switch checked={onClose} onCheckedChange={(v) => set(clearOnPrModeFor(true, v))} aria-label={onCloseLabel} />
        </SettingsRow>
      )}
    </>
  );
}
