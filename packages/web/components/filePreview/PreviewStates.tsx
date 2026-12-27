// What every preview says while it waits and when it fails: one line with the
// ways past the failure (Retry when another try can help, then the caller's
// actions, Download), or the caller's own drawing of it.
import type { ReactNode } from "react";
import { useT } from "../../hooks/useI18n";
import { buttonVariants } from "../ui/button";
import { canRetry, failureText, type PreviewFailure } from "./failure";

export function PreviewLoading() {
  const t = useT();
  return (
    <div className="px-3 py-2 text-xs text-sol-text-dim" style={{ minHeight: 40 }} role="status">
      {t("Loading…")}
    </div>
  );
}

export function PreviewFailed({ failure, noun, actions, custom, onRetry }: {
  failure: PreviewFailure;
  noun: "workbook" | "document" | "presentation";
  /** Beside the message: Download. */
  actions?: ReactNode;
  /** Draws the failure in the caller's own style. */
  custom?: (f: { failure: PreviewFailure; message: string }) => ReactNode;
  onRetry: () => void;
}) {
  const t = useT();
  const message = failureText(t, failure, noun);
  if (custom) return <>{custom({ failure, message })}</>;
  return (
    <div className="flex items-center gap-3 px-3 py-2 text-xs text-sol-text-dim" role="status">
      <span className="min-w-0 flex-1">{message}</span>
      {canRetry(failure) && (
        <button type="button" className={buttonVariants({ variant: "outline", size: "xs" })} onClick={onRetry}>
          {t("Retry")}
        </button>
      )}
      {actions}
    </div>
  );
}
