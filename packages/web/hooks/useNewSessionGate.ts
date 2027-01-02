// The new-session page's send gate (ConversationView): a request picked for
// a role goes into that role's standing session, and one with Ship it on
// starts fire and forget (lib/fireAndForget). Either way this blank session
// stays unstarted for the next request.
import { useCallback } from "react";
import { toast } from "sonner";
import { useRoleRecipient } from "../components/ComposeRolePicker";
import { useFireAndForgetOn, useFireAndForgetSend } from "./useFireAndForget";

export function useNewSessionGate(stubId: string | undefined, onNewSessionPage: boolean, open: (href: string) => void) {
  const roleSend = useRoleRecipient();
  const sendToRole = useCallback(async (text: string, images?: Parameters<typeof roleSend.wakeRole>[1]) => {
    const r = await roleSend.wakeRole(text, images);
    if (!r) return;
    roleSend.setRecipient(null);
    toast.success(`Sent to ${r.name} · ${r.title}`, { action: { label: "Open", onClick: () => open(`/org/${r.role.short_id}`) } });
  }, [roleSend.wakeRole, roleSend.setRecipient, open]);
  const shipOn = useFireAndForgetOn(onNewSessionPage ? stubId : null);
  const shipSend = useFireAndForgetSend(stubId);
  const toRole = onNewSessionPage && roleSend.recipient;
  return {
    roleSend,
    ships: !toRole && shipOn,
    gate: toRole ? sendToRole : shipOn ? shipSend : undefined,
    placeholder: toRole ? `Ask ${roleSend.recipient!.name} for anything…` : shipOn ? "What should change? It ships to production on its own" : undefined,
  };
}
