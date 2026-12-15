// Settings → General → Interface: clear a session from the inbox when its pull
// request ends (users.clear_sessions_on_pr, off until a person turns it on;
// convex prSessionClear.ts). Two switches over one stored mode: the second,
// a pull request closed without merging, only stands under the first.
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
  const onMergeLabel = t("Clear sessions when their pull request merges");
  const onCloseLabel = t("Also when it closes without merging");
  return (
    <>
      <SettingsRow label={onMergeLabel} description={t("Finished sessions you pushed to it. Pinned ones stay.")}>
        <Switch checked={onMerge} onCheckedChange={(v) => set(clearOnPrModeFor(v, onClose))} aria-label={onMergeLabel} />
      </SettingsRow>
      <SettingsRow label={onCloseLabel} disabled={!onMerge}>
        <Switch checked={onClose} disabled={!onMerge} onCheckedChange={(v) => set(clearOnPrModeFor(onMerge, v))} aria-label={onCloseLabel} />
      </SettingsRow>
    </>
  );
}
