// Settings › General › Temporary sessions: how long one may sit idle before it expires, and the sessions inside their day after
// expiry ("Recently expired"), each with Keep. Both paint from the store (hooks/useTemporarySessions); the writes are the store's
// temporarySlice actions. Delete now is not offered on an expired row: its rows already go when the day ends, and the server never
// shortens that day.
import { Timer } from "lucide-react";
import { toast } from "sonner";
import { TEMPORARY_IDLE_CHOICES, spanLabel } from "@codecast/shared/contracts/temporarySessions";
import { useInboxStore } from "../../store/inboxStore";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import { useT } from "../../hooks/useI18n";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useRecentlyExpired, useTemporaryIdleMs } from "../../hooks/useTemporarySessions";
import { serverErrorText } from "../../lib/errorCause";
import { SelectBox } from "../ui/select-box";
import { SettingsRow, SettingsSection } from "./ui";

const KEEP = "inline-flex items-center rounded-md border border-sol-border px-2 py-1 text-xs font-medium text-sol-text hover:bg-sol-bg-highlight transition-colors";

function settle(write: Promise<unknown>) {
  write.catch((e: unknown) => { if (!isParkedDispatchError(e)) toast.error(serverErrorText(e)); });
}

export function TemporarySessionsSection() {
  const t = useT();
  const idleMs = useTemporaryIdleMs();
  const expired = useRecentlyExpired();
  const now = useCoarseNow(60_000);
  const choices = TEMPORARY_IDLE_CHOICES.includes(idleMs) ? TEMPORARY_IDLE_CHOICES : [...TEMPORARY_IDLE_CHOICES, idleMs].sort((a, b) => a - b);
  const label = t("Delete after idle for");
  return (
    <>
      <SettingsSection title={t("Temporary sessions")} icon={Timer} description={t("Start a session as temporary and it deletes itself once it sits idle.")}>
        <SettingsRow label={label}>
          <SelectBox
            value={String(idleMs)}
            onChange={(e) => settle(useInboxStore.getState().setTemporaryIdle(Number(e.target.value)))}
            aria-label={label}
          >
            {choices.map((ms) => <option key={ms} value={String(ms)}>{spanLabel(t, ms)}</option>)}
          </SelectBox>
        </SettingsRow>
      </SettingsSection>
      {expired.length > 0 && (
        <SettingsSection title={t("Recently expired")} icon={Timer}>
          {expired.map((r) => (
            <SettingsRow
              key={r._id}
              label={<span className="truncate" title={r.title ?? undefined}>{r.title || t("Untitled session")}</span>}
              description={t("Deleted in {span}", { span: spanLabel(t, (r.delete_at ?? now) - now) })}
            >
              <button type="button" className={KEEP} onClick={() => settle(useInboxStore.getState().keepTemporary(r._id))}>{t("Keep")}</button>
            </SettingsRow>
          ))}
        </SettingsSection>
      )}
    </>
  );
}
