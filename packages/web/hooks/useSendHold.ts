import { useAllowanceOut } from "../components/simple/usePlanFigures";
import { folderPickUnblocks } from "../lib/stubNeedsFolder";
import { newSessionAgentHold } from "../lib/newSessionAgentHold";
import { useInboxStore } from "../store/inboxStore";

/** Why the composer holds Send right now, or null. A send that would only come
 *  back refused is held before it leaves, with the text kept in the box: a
 *  hosted conversation whose month is used up, or a new session with no folder or with
 *  an agent its machine lacks (`starts` is false for a send that goes elsewhere: a gate, a workflow). */
export function useSendHold(hosted: boolean, conversationId: string, starts: boolean): { allowanceOut: string | null; pickFolder: boolean; sendHeldReason: string | null } {
  const allowanceOut = useAllowanceOut(hosted);
  const pickFolder = useInboxStore((s) => starts && folderPickUnblocks(s, conversationId));
  const agentHeld = useInboxStore((s) => (starts ? newSessionAgentHold(s, conversationId) : null));
  return { allowanceOut, pickFolder: !allowanceOut && pickFolder, sendHeldReason: allowanceOut ?? (pickFolder ? "Pick a folder first" : agentHeld) };
}
