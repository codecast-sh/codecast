// Messages the daemon adds itself, which no transcript file holds (daemon.ts, taskScheduler.ts).
import { vaultSettled } from "./knownValueRedaction.js";
import type { RetryQueue } from "./retryQueue.js";
import type { SyncService } from "./syncService.js";

/** The daemon's retry queue, once it has one. */
let ownQueue: RetryQueue | null = null;
export const useOwnMessageQueue = (queue: RetryQueue): void => { ownQueue = queue; };

/**
 * Messages no transcript file holds. Until the Vault's first poll after a start
 * they wait in the retry queue, which is on disk: the caller (often a delivery)
 * goes on, and a restart keeps them.
 */
export type OwnMessages = Parameters<SyncService["addMessages"]>[0];
export function queuedForVault(params: OwnMessages, queue = ownQueue): boolean {
  if (vaultSettled() || !queue) return false;
  queue.add("addMessages", params as unknown as Record<string, unknown>, "waiting for the Vault list");
  return true;
}
export async function addOwnMessages(syncService: SyncService, params: OwnMessages): Promise<void> {
  if (!queuedForVault(params)) await syncService.addMessages(params);
}
/** `syncService` for a line the daemon writes itself (lateAnswer.ts, planMenu.ts, memoryScope.ts): waits as addOwnMessages does, on disk before this returns. */
export const ownLines = (syncService: SyncService, own?: RetryQueue) => ({
  addMessage: async ({ conversationId, ...line }: { conversationId: string } & OwnMessages["messages"][number]) => {
    const params = { conversationId, messages: [line] };
    const queue = own ?? ownQueue; // asked now: the scheduler is built before the queue
    if (queuedForVault(params, queue)) queue?.persistNow({ sync: true }); // the caller lets go of the only other copy next
    else await syncService.addMessages(params);
  },
  cancelPendingMessage: (messageId: string) => syncService.cancelPendingMessage(messageId),
  enqueueUserMessage: (...args: Parameters<SyncService["enqueueUserMessage"]>) => syncService.enqueueUserMessage(...args),
  setSessionError: (...args: Parameters<SyncService["setSessionError"]>) => syncService.setSessionError(...args),
});
