import { toast } from "sonner";
import { useInboxStore } from "../store/inboxStore";
import { isParkedDispatchError } from "../store/mutativeMiddleware";
import { useT } from "../hooks/useI18n";
import { useExpiredOwnerMark } from "../hooks/useTemporarySessions";
import { useKeepOnExpiredNote } from "../hooks/useKeepOnExpiredNote";
import { temporaryErrorText } from "../lib/temporaryErrors";

/** What a signed-in viewer sees for a conversation the server will not hand
 *  over, on every surface that can be asked for one by id (the inbox, a stage
 *  pane, the conversation route). The server answers the same "denied" for a
 *  deleted row and another person's private one, so the note names both, and
 *  names the account: a link opened while signed in as the wrong person is the
 *  likeliest way to land here. It never falls back to another session.
 *  `failed` is the other case: the server never answered (a backend without
 *  the function, a server error), so nothing is known about the row and the
 *  note says only that.
 *
 *  `id` is the conversation asked for. An expired temporary session is denied to everyone, its owner included, so the server's answer
 *  cannot tell the owner it expired. The owner's own temporary list (a feed only the owner gets) holds the row, so a session in it
 *  reads as what it is: expired, when it will be deleted, with Keep. Anyone else has no such row and reads the note above, which
 *  teaches them nothing about whether the session exists. */
export function ConversationUnavailable({ id, actionLabel, onAction, failed }: { id?: string | null; actionLabel?: string; onAction?: () => void; failed?: boolean }) {
  const email = useInboxStore((s) => s.currentUser?.email as string | undefined);
  const { shown: mark, keeping, refused, keep: pressKeep } = useKeepOnExpiredNote(id, useExpiredOwnerMark(id, failed));
  const t = useT();
  if (mark) {
    const keep = () => pressKeep(() => useInboxStore.getState().keepTemporary(id as string).catch((e: unknown) => { if (!isParkedDispatchError(e)) toast.error(temporaryErrorText(e, t)); throw e; }));
    return (
      <div className="h-full flex-1 flex items-center justify-center" data-conversation-expired>
        <div className="text-center max-w-sm px-4">
          <div className="text-sm text-sol-text">{keeping ? t("Keeping this session") : t("This session expired")}</div>
          {mark.row.title && <p className="mt-1 text-xs text-sol-text-muted break-words">{mark.row.title}</p>}
          {!keeping && <p className="mt-1 text-xs text-sol-red">{refused ? t("Not kept") : mark.line}</p>}
          <div className="mt-4 flex items-center justify-center gap-2">
            <button onClick={keep} disabled={keeping} className="px-3 py-1 rounded border border-sol-border text-xs text-sol-text hover:bg-sol-bg-alt transition-colors disabled:opacity-60" data-conversation-expired-keep>
              {keeping ? t("Keeping…") : t("Keep")}
            </button>
            {!keeping && onAction && actionLabel && (
              <button onClick={onAction} className="px-3 py-1 rounded border border-sol-border text-xs text-sol-text-secondary hover:bg-sol-bg-alt transition-colors">
                {actionLabel}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="h-full flex-1 flex items-center justify-center">
      <div className="text-center max-w-sm px-4">
        <div className="text-sm text-sol-text">{failed ? "This conversation couldn't be loaded" : "This conversation isn't available"}</div>
        <p className="mt-1 text-xs text-sol-text-dim">
          {failed
            ? "The server didn't answer. Nothing is known about it yet, so try again in a moment."
            : "It was deleted, or it belongs to someone who hasn't shared it with you."}
        </p>
        {email && (
          <p className="mt-1 text-xs text-sol-text-dim">
            Signed in as <span className="text-sol-text-muted">{email}</span>
          </p>
        )}
        {onAction && actionLabel && (
          <button
            onClick={onAction}
            className="mt-4 px-3 py-1 rounded border border-sol-border text-xs text-sol-text-secondary hover:bg-sol-bg-alt transition-colors"
          >
            {actionLabel}
          </button>
        )}
      </div>
    </div>
  );
}
