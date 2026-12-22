"use client";
// A temporary session's marker in its header: "Temporary" and how long until it expires, opening Keep and Delete now. Keep is one
// press (it turns the session into an ordinary one). Delete now goes through the shared review, since it hides the session at once
// and its rows go a day later. A session that is not temporary draws nothing.
import { useState } from "react";
import { Timer } from "lucide-react";
import { toast } from "sonner";
import { useInboxStore } from "../../store/inboxStore";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import { settledDeleteNow } from "../../store/temporaryDelete";
import { holdDeleteWitness, releaseDeleteWitness } from "../../store/temporarySlice";
import { useT } from "../../hooks/useI18n";
import { useTemporaryMark } from "../../hooks/useTemporarySessions";
import { temporaryErrorText } from "../../lib/temporaryErrors";
import { deleteTemporaryLedger } from "../consequential/temporaryLedgers";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";

const PILL = "inline-flex min-w-0 max-w-[220px] flex-shrink items-center gap-1 rounded-full bg-sol-bg-highlight px-2 py-0.5 text-meta leading-4 text-sol-yellow hover:text-sol-text";

export function TemporaryPill({ conversationId, title, messages, agentRunning }: { conversationId: string; title: string; messages: number; agentRunning?: boolean }) {
  const t = useT();
  const mark = useTemporaryMark(conversationId);
  // The session the review was opened for. The dialog asks about that session and deletes that one: a view that switches in place to
  // another conversation, or a parent that drops this component's key, never points it at a different session.
  const [reviewing, setReviewing] = useState<string | null>(null);
  const active = !!mark && mark.row.phase === "active";
  // The session left its clock (expired, kept, deleted) while the dialog was open, or the view moved to another session: the dialog
  // goes and does not come back when the row turns active again (Make temporary on another device), which is a question nobody asked.
  if (reviewing && (!active || reviewing !== conversationId)) { setReviewing(null); releaseDeleteWitness(reviewing); }
  if (!active) return null;
  const fail = (e: unknown) => { if (!isParkedDispatchError(e)) toast.error(temporaryErrorText(e, t)); };
  const store = useInboxStore.getState;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={PILL} data-temporary-pill title={mark.line ?? undefined}>
            <Timer className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate">{mark.line ?? t("Temporary")}</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onSelect={() => store().keepTemporary(conversationId).catch(fail)}>{t("Keep")}</DropdownMenuItem>
          {/* What the dialog shows is what its press names: captured as it opens, so a message that arrives behind it is not "seen". */}
          <DropdownMenuItem onSelect={() => { holdDeleteWitness(store(), conversationId); setReviewing(conversationId); }}>{t("Delete now")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {reviewing === conversationId && (
        <SwitchReview
          ledger={deleteTemporaryLedger(t, { title, messages, agentRunning })}
          onClose={() => { setReviewing(null); releaseDeleteWitness(reviewing); }}
          onConfirm={() => { settledDeleteNow(store(), reviewing).catch(fail); setReviewing(null); }}
        />
      )}
    </>
  );
}
