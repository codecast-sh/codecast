"use client";

import { triggerPinLabel } from "@codecast/shared/contracts/triggerAgent";
import { useT } from "../../hooks/useI18n";

/** Who pays for a trigger's runs, on a line of its own so the name is never cut: the account or profile the trigger is
 *  pinned to when the viewer owns it, and only that it is pinned when the owner is someone else. A trigger with no pin
 *  shows nothing. */
export function TriggerRunsOn({ task }: { task: { cc_account?: string | null; claude_profile?: string | null; pinned?: boolean } }) {
  const t = useT();
  const pin = triggerPinLabel(task) ?? (task.pinned ? t("Pinned by its owner") : undefined);
  if (!pin) return null;
  return (
    <div className="mt-3 flex items-baseline gap-3 min-w-0">
      <span className="flex-shrink-0 text-mark font-semibold uppercase tracking-[0.14em] text-sol-text-dim/70">{t("Runs on")}</span>
      <span className="min-w-0 break-words font-mono text-xs text-sol-text">{pin}</span>
    </div>
  );
}
