"use client";
// The press that switches a plan's page between the plan and what changed since an earlier round, in PlanReviewBar beside the
// round number. Structure, not sentences: three counts in the colors of the marks on the page (new, changed, gone), and a menu
// of the earlier rounds when there is more than one. Where there is nothing to switch to it is a label, never a dead button:
// the earlier round is still loading, cannot be read, is too long to compare, or says the same.
import { Diff, Loader2 } from "lucide-react";
import { useT } from "../hooks/useI18n";
import type { PlanChanges } from "../hooks/usePlanChanges";

const CHIP = "inline-flex items-center gap-1.5 text-meta px-2 py-1 rounded-md border";

export function PlanChangesToggle({ changes }: { changes: PlanChanges }) {
  const t = useT();
  const { state, counts, against, earlier } = changes;
  if (state === "loading") {
    return <span className={`${CHIP} border-sol-border text-sol-text-dim`} data-plan-changes-state="loading" aria-busy="true"><Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden />{t("Changes")}</span>;
  }
  if (state === "unreadable") {
    return <span className={`${CHIP} border-sol-border text-sol-text-dim`} data-plan-changes-state="unreadable"><Diff className="w-3.5 h-3.5" aria-hidden />{t("Round {round} unavailable", { round: against })}</span>;
  }
  if (state === "large") {
    return <span className={`${CHIP} border-sol-border text-sol-text-dim`} data-plan-changes-state="large"><Diff className="w-3.5 h-3.5" aria-hidden />{t("Too large to compare")}</span>;
  }
  if (state === "same") {
    return <span className={`${CHIP} border-sol-border text-sol-text-dim`} data-plan-changes-state="same"><Diff className="w-3.5 h-3.5" aria-hidden />{t("No changes")}</span>;
  }
  return (
    <span className="inline-flex items-center gap-1" data-plan-changes-state={state} aria-busy={state === "working" ? "true" : undefined}>
      <button type="button" onClick={changes.toggle} aria-pressed={changes.open} title={t("Changes since round {round}", { round: against })} data-plan-changes-toggle=""
        className={`${CHIP} cursor-pointer transition-colors ${changes.open ? "border-sol-cyan/50 bg-sol-cyan/10 text-sol-cyan" : "border-sol-border text-sol-text-muted hover:text-sol-text"}`}>
        {state === "working" ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden /> : <Diff className="w-3.5 h-3.5" aria-hidden />}
        {t("Changes")}
        <span className="inline-flex items-center gap-1.5 font-mono tabular-nums">
          {counts?.added ? <span className="text-sol-green" title={t("New")}>+{counts.added}</span> : null}
          {counts?.changed ? <span className="text-sol-yellow" title={t("Changed")}>~{counts.changed}</span> : null}
          {counts?.removed ? <span className="text-sol-red" title={t("Removed")}>-{counts.removed}</span> : null}
        </span>
      </button>
      {earlier.length > 1 ? (
        <select value={against} onChange={(e) => changes.pick(Number(e.target.value))} aria-label={t("Compare with round")} data-plan-changes-round=""
          className="text-meta rounded-md border border-sol-border bg-transparent text-sol-text-muted px-1 py-1 cursor-pointer">
          {earlier.map((r) => <option key={r} value={r}>{t("Round {round}", { round: r })}</option>)}
        </select>
      ) : null}
    </span>
  );
}
