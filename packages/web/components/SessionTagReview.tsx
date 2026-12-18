// The review before an owner brings tagged teammates into a session they cannot
// see (lib/sessionTagSend). Mounted in the session's composer (MessageInput).
import { useSyncExternalStore } from "react";
import { SwitchReview } from "./consequential/ConsequentialSwitch";
import { sessionBringInLedger } from "./consequential/sessionBringInLedger";
import { openBringIn, pendingBringIn, subscribeBringIn, tagAfterSend } from "../lib/sessionTagSend";
import { useInboxStore } from "../store/inboxStore";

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
        void tagAfterSend(b.conversationId, b.content, b.people.map((p) => p.id));
      }}
    />
  );
}
