"use client";
// The one-line notice of a session that turned ordinary on its own (a subagent, a task, a plan, a decision, a published page, a share,
// a commit): shown on the session until it is dismissed.
import { X } from "lucide-react";
import { toast } from "sonner";
import { permanentNotice } from "@codecast/shared/contracts/temporarySessions";
import { useInboxStore } from "../../store/inboxStore";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import { useT } from "../../hooks/useI18n";
import { temporaryErrorText } from "../../lib/temporaryErrors";

export function TemporaryNotice({ conversationId }: { conversationId: string }) {
  const t = useT();
  const row = useInboxStore((s) => s.temporarySessions?.[conversationId]);
  if (!row || row.phase !== "permanent") return null;
  return (
    <div className="relative z-20 bg-sol-bg pt-1.5" data-temporary-notice>
      <div className="mx-auto conv-col px-2 sm:px-4 pb-1.5">
        <div className="flex items-center gap-2 rounded-xl border border-sol-border/40 bg-sol-bg-alt/60 py-1.5 pl-3 pr-1.5">
          <span className="min-w-0 flex-1 truncate text-[13px] text-sol-text">{permanentNotice(t, row.permanent_reason)}</span>
          <button
            type="button"
            aria-label={t("Dismiss")}
            onClick={() => useInboxStore.getState().dismissTemporaryNotice(conversationId).catch((e: unknown) => { if (!isParkedDispatchError(e)) toast.error(temporaryErrorText(e, t)); })}
            className="shrink-0 rounded p-1 text-sol-text-muted hover:bg-sol-bg-highlight hover:text-sol-text"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}
