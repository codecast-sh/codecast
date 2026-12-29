import { useAllowanceOut } from "../components/simple/usePlanFigures";
import { folderPickUnblocks } from "../lib/stubNeedsFolder";
import { newSessionAgentHold } from "../lib/newSessionAgentHold";
import { useInboxStore } from "../store/inboxStore";
import { useStubFilterFolder } from "./useProjectLookup";

/** Why the composer holds Send right now, or null. A send that would only come
 *  back refused is held before it leaves, with the text kept in the box: a
 *  hosted conversation whose month is used up, or a new session with no folder or with
 *  an agent its machine lacks (`starts` is false for a send that goes elsewhere: a gate, a workflow).
 *  One opened under a project filter gets its folder here, as soon as the project is known. */
export function useSendHold(hosted: boolean, conversationId: string, starts: boolean): { allowanceOut: string | null; pickFolder: boolean; sendHeldReason: string | null } {
  const allowanceOut = useAllowanceOut(hosted);
  // Ship it goes through a gate but starts in the stub's folder all the same.
  const finding = useInboxStore((s) => {
    const row = s.sessions[conversationId];
    return !!row?._filterProject?.finding && (starts || !!row._fireAndForget) && folderPickUnblocks(s, conversationId);
  });
  const pickFolder = useInboxStore((s) => starts && folderPickUnblocks(s, conversationId)) || finding;
  const agentHeld = useInboxStore((s) => (starts ? newSessionAgentHold(s, conversationId) : null));
  useStubFilterFolder(conversationId);
  return { allowanceOut, pickFolder: !allowanceOut && pickFolder, sendHeldReason: allowanceOut ?? (finding ? "Finding the project's folder" : pickFolder ? "Pick a folder first" : agentHeld) };
}
