// The review before the runner brings tagged teammates into a session they
// cannot see (lib/sessionTagSend), opened from the request card beside the
// composer. Mounted in the session's composer (MessageInput).
import { useSyncExternalStore, type ReactNode } from "react";
import { SwitchReview } from "./consequential/ConsequentialSwitch";
import { sessionBringInLedger } from "./consequential/sessionBringInLedger";
import { bringIntoSession, openBringIn, pendingBringIn, subscribeBringIn } from "../lib/sessionTagSend";
import { useInboxStore } from "../store/inboxStore";
import { useT } from "../hooks/useI18n";

export function SessionTagReview({ conversationId }: { conversationId: string }) {
  const b = useSyncExternalStore(subscribeBringIn, pendingBringIn, () => null);
  const title = useInboxStore((s) => (b ? (s.conversations[b.conversationId]?.title as string | undefined) ?? null : null));
  const here = useInboxStore((s) => s.getConvexId(conversationId) ?? conversationId);
  if (!b || b.conversationId !== here) return null;
  return (
    <SwitchReview
      ledger={sessionBringInLedger(b.people.map((p) => p.name), title || "This session")}
      onClose={() => openBringIn(null)}
      onConfirm={() => {
        openBringIn(null);
        void bringIntoSession(b);
      }}
    />
  );
}

type TagRequest = { grantee_user_id: string; grantee_name?: string; tagged_by?: string; tagged_by_name?: string };

/** A teammate someone @-tagged who cannot see the session, beside the runner's composer (CollabRequestBanner). */
export function TagRequestCard({ conversationId, request: r, meId, avatar, busy, onDismiss }: { conversationId: string; request: TagRequest; meId: string | null; avatar: ReactNode; busy: boolean; onDismiss: () => void }) {
  const t = useT();
  const name = r.grantee_name || t("A teammate");
  return (
    <div data-tag-request className="flex items-center gap-2.5 px-3 py-2 rounded-xl border border-sol-cyan/30 bg-sol-cyan/10 shadow-lg">
      {avatar}
      <span className="text-xs text-sol-text flex-1 min-w-0 truncate">
        {r.tagged_by === meId ? t("{name} can't see this session", { name }) : t("{by} tagged {name}, who can't see this session", { by: r.tagged_by_name ?? t("Someone"), name })}
      </span>
      <button
        onClick={() => openBringIn({ conversationId, people: [{ id: String(r.grantee_user_id), name }] })}
        className="shrink-0 h-7 px-3 rounded-full text-xs font-medium border border-sol-green/50 bg-sol-green/20 text-sol-green hover:bg-sol-green/30 transition-colors"
      >{t("Bring in")}</button>
      <button
        onClick={onDismiss}
        disabled={busy}
        className="shrink-0 h-7 px-3 rounded-full text-xs font-medium border border-sol-border text-sol-text-muted hover:bg-sol-bg-alt disabled:opacity-50 transition-colors"
      >{t("Dismiss")}</button>
    </div>
  );
}
