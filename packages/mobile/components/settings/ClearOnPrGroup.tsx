import { clearOnPrModeFor, clearOnPrSwitches } from '@codecast/shared/contracts/prClearSetting';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { SettingsGroup, ToggleRow } from './SettingsUI';

/**
 * Clear a session from the inbox when its pull request ends (users.clear_sessions_on_pr,
 * off until turned on; convex prSessionClear.ts). One stored mode behind two switches: the
 * second, a pull request closed without merging, is drawn only while the first is on.
 */
export function ClearOnPrGroup() {
  const mode = useInboxStore((s) => (s.currentUser as any)?.clear_sessions_on_pr);
  const set = useInboxStore((s) => s.setClearSessionsOnPr);
  const { onMerge, onClose } = clearOnPrSwitches(mode);
  return (
    <SettingsGroup title="Inbox">
      <ToggleRow
        label="Close sessions that committed to a pull request once it merges"
        description="Running, waiting and pinned ones stay."
        value={onMerge}
        onValueChange={(v) => set(clearOnPrModeFor(v, onClose))}
      />
      {onMerge ? (
        <ToggleRow label="Also when it closes without merging" value={onClose} onValueChange={(v) => set(clearOnPrModeFor(true, v))} />
      ) : null}
    </SettingsGroup>
  );
}
