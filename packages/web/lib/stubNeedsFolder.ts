import { isHostedAgentType } from "@codecast/shared/contracts";
import { isConvexId } from "./entityLinks";

/** A session not created on the server yet that has no folder to run in.
 *  Its create is refused (inboxStore ensureSessionCreated), so the composer
 *  holds Send until a folder is picked (hooks/useSendHold). Forks inherit the
 *  parent's folder, and the hosted assistant has none by design. */
export function stubNeedsFolder(id: string, row: { project_path?: string | null; git_root?: string | null; agent_type?: string | null; forked_from?: unknown } | undefined): boolean {
  return !!row && !isConvexId(id) && !row.forked_from && !row.project_path && !row.git_root && !isHostedAgentType(row.agent_type ?? undefined);
}
