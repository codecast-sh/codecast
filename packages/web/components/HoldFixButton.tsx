import { useState } from "react";
import { toast } from "sonner";
import type { HoldFix } from "@codecast/shared/contracts";
import { useT } from "../hooks/useI18n";
import { holdAction } from "../lib/holdFix";
import { isParkedDispatchError } from "../store/mutativeMiddleware";
import type { Device } from "../lib/deviceRow";

/** The press that lets a session's held message go (lib/holdFix). Draws nothing when no press here would. */
export function HoldFixButton({ fix, session, device }: { fix: HoldFix; session: { _id: string; agent_type?: string | null }; device?: Device }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const action = holdAction(fix, session, device);
  if (!action) return null;
  return (
    <button
      type="button"
      data-hold-fix={fix}
      disabled={busy}
      onClick={(e) => {
        e.stopPropagation();
        setBusy(true);
        action.run()
          .catch((error) => { if (!isParkedDispatchError(error)) toast.error(error instanceof Error ? error.message : t("That didn't work. Try again.")); })
          .finally(() => setBusy(false));
      }}
      className="shrink-0 whitespace-nowrap rounded border border-sol-border/70 px-1.5 py-px text-mark text-sol-text-secondary transition-colors hover:border-sol-border hover:bg-sol-card-hover hover:text-sol-text disabled:opacity-50 modern:rounded-control"
    >
      {action.label}
    </button>
  );
}
