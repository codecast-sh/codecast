import { useAllowanceOut } from "../components/simple/usePlanFigures";
import { stubNeedsFolder } from "../lib/stubNeedsFolder";
import { useInboxStore } from "../store/inboxStore";

/** Why the composer holds Send right now, or null. A send that would only come
 *  back refused is held before it leaves, with the text kept in the box: a
 *  hosted conversation whose month is used up, or a new session with no folder
 *  (`folderApplies` is false for a send that goes elsewhere: a gate, a workflow). */
export function useSendHold(hosted: boolean, conversationId: string, folderApplies: boolean): { allowanceOut: string | null; sendHeldReason: string | null } {
  const allowanceOut = useAllowanceOut(hosted);
  const folderHeld = useInboxStore((s) => folderApplies && stubNeedsFolder(conversationId, s.sessions[conversationId] ?? s.conversations[conversationId]));
  return { allowanceOut, sendHeldReason: allowanceOut ?? (folderHeld ? "Pick a folder first" : null) };
}
