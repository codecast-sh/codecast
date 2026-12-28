// The sync scope for writes that wait in the retry queue (retryQueue.ts).
//
// A queued write names a conversation, not a folder, and it can wait on disk
// across a restart. So the folder its session's last pass was judged by goes
// on the write when it is queued, and the rule is asked again when it is sent.

import type { Config } from "./config/types.js";
import type { RetryOperation } from "./retryQueue.js";
import { transcriptScopeRefusal, wasLaunched } from "./syncScope.js";

export interface PassScope {
  folder: string | null;
  launched: boolean;
}

const KEEP = 5_000;
const passes = new Map<string, PassScope>();

/** What a session's transcript pass was judged by, kept for the writes it queues. */
export function notePassScope(sessionId: string, folder: string | null, launched: boolean): void {
  passes.delete(sessionId); // re-inserted last, so the oldest goes first
  passes.set(sessionId, { folder, launched });
  if (passes.size > KEEP) passes.delete(passes.keys().next().value!);
}

export const passScope = (sessionId: string | undefined): PassScope | undefined => (sessionId ? passes.get(sessionId) : undefined);

/**
 * Why a queued write is not sent, or null when it is. A write with no folder on
 * it (queued by an older version, or a line the daemon wrote itself for a
 * session it never read) is sent as before.
 */
export function queuedScopeRefusal(op: Pick<RetryOperation, "params">, config: Config): string | null {
  const { scope, sessionId, conversationId } = op.params as { scope?: PassScope; sessionId?: string; conversationId?: string };
  if (!scope) return null;
  return transcriptScopeRefusal(scope.folder, config, scope.launched || wasLaunched(sessionId, conversationId));
}
