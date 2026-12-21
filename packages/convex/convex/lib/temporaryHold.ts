// The evidence that a temporary session's agent is mid-turn on a machine that has gone quiet. A laptop closed mid-turn stops
// beating without saying it finished, so its managed_sessions row, with the last status, is all the backend knows (agentIsRunning
// reads it). The dead-session reaper (managedSessions.reapStaleManagedSessions) deletes every row an hour after its last beat,
// which would erase that evidence and let the session expire, be killed and be deleted under a turn that may still be running.
// So the reaper keeps such a row for as long as its session is a temporary one in phase active, expired or deleting. A leaf.
import { ACTIVE_AGENT_STATUSES } from "@codecast/shared/contracts";
import { temporaryRowOf } from "./accessKeys";

type Ctx = { db: any };

/** A status that holds a session as busy whatever the age of its heartbeat (lib/temporarySessions agentIsRunning). */
export const holdsTurn = (status: string | undefined): boolean => status === "permission_blocked" || (!!status && ACTIVE_AGENT_STATUSES.has(status));

/** The rows the reaper may delete: the given ones less those that hold a turn of a temporary session whose rows may still go. */
export async function reapableRows<T extends { agent_status?: string; conversation_id?: unknown }>(ctx: Ctx, rows: ReadonlyArray<T>): Promise<T[]> {
  const out: T[] = [];
  for (const s of rows) {
    const held = holdsTurn(s.agent_status) && s.conversation_id ? await temporaryRowOf(ctx, s.conversation_id) : null;
    if (!held || held.phase === "permanent") out.push(s);
  }
  return out;
}
