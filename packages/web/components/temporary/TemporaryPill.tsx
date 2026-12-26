"use client";
// A temporary session's marker in its header: how long until it expires ("14 min left"), or once it expired and until its rows go,
// when it will be deleted ("Deleted in 23 hr"), opening Keep and Delete now. Keep is one press (it turns the session into an ordinary
// one) and is offered in both states. Delete now goes through the shared review, since it hides the session at once and its rows go
// a day later, and is offered while the session counts down. A session that is not temporary draws nothing.
import { useState } from "react";
import { Loader2, Timer } from "lucide-react";
import { toast } from "sonner";
import { useInboxStore } from "../../store/inboxStore";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import { NoAnswerError, refusedTitle, settledDeleteNow, toastDeleted } from "../../store/temporaryDelete";
import { releaseDeleteWitness } from "../../store/temporarySlice";
import { reviewConnected, startDeleteNow } from "../../store/temporaryReview";
import { useT } from "../../hooks/useI18n";
import { useTemporaryMark } from "../../hooks/useTemporarySessions";
import { temporaryErrorText } from "../../lib/temporaryErrors";
import { toastTemporaryError } from "../../lib/temporaryToast";
import { deleteTemporaryLedger } from "../consequential/temporaryLedgers";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";

const PILL = "inline-flex min-w-0 max-w-[220px] flex-shrink-0 items-center gap-1 rounded-full bg-sol-bg-highlight px-2 py-0.5 text-meta leading-4 hover:text-sol-text";

export function TemporaryPill({ conversationId, title, messages, agentRunning }: { conversationId: string; title: string; messages: number; agentRunning?: boolean }) {
  const t = useT();
  const mark = useTemporaryMark(conversationId);
  // The session the review was opened for. The dialog asks about that session and deletes that one: a view that switches in place to
  // another conversation, or a parent that drops this component's key, never points it at a different session.
  const [reviewing, setReviewing] = useState<string | null>(null);
  const active = !!mark && mark.row.phase === "active";
  // An expired session that is still open is going to be deleted: its marker stays, with Keep.
  const expired = !!mark && mark.row.phase === "expired";
  // The session left its clock (expired, kept, deleted) while the dialog was open, or the view moved to another session: the dialog
  // goes and does not come back when the row turns active again (Make temporary on another device), which is a question nobody asked.
  if (reviewing && (!active || reviewing !== conversationId)) { setReviewing(null); releaseDeleteWitness(reviewing); }
  if (!mark || (!active && !expired)) return null;
  const fail = (e: unknown) => toastTemporaryError(e, t);
  // A refused Delete now is told with the session's name, since the person may have walked to another session by the time it answers.
  // A press that stopped waiting says so in one line: nothing was refused, and what the server answers later is told on its own.
  const failDelete = (e: unknown) => {
    if (isParkedDispatchError(e)) return;
    if (e instanceof NoAnswerError) toast.error(e.message);
    else toast.error(refusedTitle(title), { description: temporaryErrorText(e, t) });
  };
  // A Delete now waiting for the server (mark.deleting, read from the store's one record of it: the phone's chip and the message box
  // read the same). The session stays on screen until it answers, so the pill says the delete is running and cannot be pressed again,
  // and a refusal is read over the session it is about.
  const running = mark.deleting;
  // The read Delete now makes before it asks (up to six seconds): the pill is busy with the words it had, not pressable again, and a
  // screen reader hears it.
  const busy = running || mark.reviewing;
  const store = useInboxStore.getState;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" disabled={busy} aria-busy={busy} className={`${PILL} ${expired ? "text-sol-red" : "text-sol-yellow"}`} data-temporary-pill data-temporary-phase={mark.row.phase} data-temporary-deleting={running ? "" : undefined} title={mark.line ?? undefined}>
            {mark.reviewing && !running ? <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" data-temporary-reviewing /> : <Timer className="h-2.5 w-2.5 shrink-0" />}
            <span className="whitespace-nowrap">{running ? t("Deleting…") : mark.chip ?? t("Temporary")}</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onSelect={() => store().keepTemporary(conversationId).catch(fail)}>{t("Keep")}</DropdownMenuItem>
          {/* The dialog opens after one fresh read of the end of the session: what it names is what the server held then. */}
          {active && <DropdownMenuItem onSelect={() => { void startDeleteNow(conversationId).then((why) => { if (why) toast(why); else setReviewing(conversationId); }); }}>{t("Delete now")}</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      {reviewing === conversationId && (
        <SwitchReview
          ledger={deleteTemporaryLedger(t, { title, messages, agentRunning })}
          onClose={() => { setReviewing(null); releaseDeleteWitness(reviewing); }}
          onConfirm={() => {
            const id = reviewing;
            setReviewing(null);
            // Accepted: the view moves on, if it is still on this session. Refused: it stays, the tail is read again (the binding asks
            // the open conversation for it) and the refusal names this session.
            settledDeleteNow(store(), id, () => reviewConnected(id))
              .then((answer) => { if (!answer || answer.status === "expired") { store().leaveDeletedSession(id); toastDeleted(title, () => store().keepTemporary(id).catch(fail)); } })
              .catch(failDelete);
          }}
        />
      )}
    </>
  );
}
