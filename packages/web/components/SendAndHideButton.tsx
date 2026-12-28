import type { FormEvent } from "react";
import { Archive } from "lucide-react";
import { useT } from "../hooks/useI18n";
import { ShortcutTooltip } from "./KeyboardShortcutsHelp";

/** The composer's Send and hide, beside the send arrow. */
export function SendAndHideButton({ onClick }: { onClick: (e: FormEvent) => void }) {
  const t = useT();
  return (
    <ShortcutTooltip label={t("Send and hide")} action="msg.sendDismiss" hint={t("The agent keeps working and only comes back if it needs you")} side="top">
      <button
        type="button"
        onClick={onClick}
        className="w-7 h-7 rounded-full transition-colors flex items-center justify-center text-[color-mix(in_srgb,var(--sol-text-dim)_40%,transparent)] hover:text-sol-yellow hover:bg-sol-yellow/10"
        aria-label={t("Send and hide")}
      >
        <Archive className="w-3.5 h-3.5" />
      </button>
    </ShortcutTooltip>
  );
}
