// Settings › General › Temporary sessions: how long one may sit idle before it expires, and the sessions inside their day after
// expiry ("Recently expired"), each with Keep. Both paint from the store (hooks/useTemporarySessions); the writes are the store's
// temporarySlice actions. Delete now is not offered on an expired row: its rows already go when the day ends, and the server never
// shortens that day.
import { useState } from "react";
import { Timer } from "lucide-react";
import { toast } from "sonner";
import { TEMPORARY_IDLE_CHOICES, graceLine, limitLabel, spanLabel } from "@codecast/shared/contracts/temporarySessions";
import { useInboxStore } from "../../store/inboxStore";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import { useT } from "../../hooks/useI18n";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useRecentlyExpired, useTemporaryIdleKnown, useTemporaryIdleMs } from "../../hooks/useTemporarySessions";
import { temporaryErrorText } from "../../lib/temporaryErrors";
import { idleChangeEffect } from "../../lib/temporaryIdle";
import { shortenIdleLedger } from "../consequential/temporaryLedgers";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { SelectBox } from "../ui/select-box";
import { SettingsRow, SettingsSection } from "./ui";

const KEEP = "inline-flex items-center rounded-md border border-sol-border px-2 py-1 text-xs font-medium text-sol-text hover:bg-sol-bg-highlight transition-colors";

function settle(write: Promise<unknown>) {
  write.catch((e: unknown) => { if (!isParkedDispatchError(e)) toast.error(temporaryErrorText(e)); });
}

export function TemporarySessionsSection() {
  const t = useT();
  const idleMs = useTemporaryIdleMs();
  const known = useTemporaryIdleKnown();
  const expired = useRecentlyExpired();
  const now = useCoarseNow(60_000);
  const choices = TEMPORARY_IDLE_CHOICES.includes(idleMs) ? TEMPORARY_IDLE_CHOICES : [...TEMPORARY_IDLE_CHOICES, idleMs].sort((a, b) => a - b);
  const label = t("Expire after idle for");
  // The limit is one setting read live, so a shorter one moves every running countdown: when some would run out within the hour, the
  // person is asked first (the shared review) and nothing is written until its confirm.
  const [asking, setAsking] = useState<{ next: number; count: number; soonest: number | null } | null>(null);
  const pick = (next: number) => {
    const effect = idleChangeEffect(next);
    if (!effect) return;
    if (effect.count > 0) setAsking({ next, ...effect });
    else settle(useInboxStore.getState().setTemporaryIdle(next));
  };
  return (
    <>
      <SettingsSection title={t("Temporary sessions")} icon={Timer} description={t("Start a session as temporary and it deletes itself once it sits idle.")}>
        <SettingsRow label={label}>
          <SelectBox
            value={String(idleMs)}
            onChange={(e) => pick(Number(e.target.value))}
            aria-label={label}
            disabled={!known}
          >
            {choices.map((ms) => <option key={ms} value={String(ms)}>{limitLabel(t, ms)}</option>)}
          </SelectBox>
        </SettingsRow>
      </SettingsSection>
      {asking && (
        <SwitchReview
          ledger={shortenIdleLedger(t, { count: asking.count, soonest: asking.soonest === null || asking.soonest <= Date.now() ? t("At once") : t("In {span}", { span: spanLabel(t, asking.soonest - Date.now()) }), from: limitLabel(t, idleMs), to: limitLabel(t, asking.next) })}
          onClose={() => setAsking(null)}
          onConfirm={() => { const next = asking.next; setAsking(null); settle(useInboxStore.getState().setTemporaryIdle(next)); }}
        />
      )}
      {expired.length > 0 && (
        <SettingsSection title={t("Recently expired")} icon={Timer}>
          {expired.map((r) => (
            <SettingsRow
              key={r._id}
              label={<span className="truncate" title={r.title ?? undefined}>{r.title || t("Untitled session")}</span>}
              description={graceLine(t, r.delete_at, now)}
            >
              <button type="button" className={KEEP} onClick={() => settle(useInboxStore.getState().keepTemporary(r._id))}>{t("Keep")}</button>
            </SettingsRow>
          ))}
        </SettingsSection>
      )}
    </>
  );
}
