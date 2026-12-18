// The streaming tail of an app-server turn: the agent message text that has
// arrived as deltas and is not yet a completed item (split out of daemon.ts).

import type { ThreadItem } from "./codexAppServer.js";
import { threadItemsToMessages } from "./codexAppServer.js";
import type { RawMessage } from "./daemon.js";

export type AppServerStreamingPartial = { itemId: string; content: string };
export type AppServerPartialMessage = AppServerStreamingPartial;
export type AppServerTurnProgress = {
  threadId: string;
  model?: string;
  items: ThreadItem[];
  lastSyncedSignature?: string;
  partials: Map<string, AppServerPartialMessage>;
  partialOrder: string[];
  partialFlushTimer?: ReturnType<typeof setTimeout>;
  syncChain?: Promise<void>;
};

export function buildAppServerStreamingTailMessages(
  completedItems: ThreadItem[],
  partials: AppServerStreamingPartial[],
): RawMessage[] {
  const items: ThreadItem[] = [...completedItems];
  for (const partial of partials) {
    items.push({
      type: "agentMessage",
      id: partial.itemId,
      text: partial.content,
      phase: null,
    });
  }
  const messages = threadItemsToMessages(items) as RawMessage[];
  const tail = messages[messages.length - 1];
  if (!tail) return [];
  if (
    tail.role === "assistant" &&
    !tail.content.trim() &&
    !tail.thinking?.trim() &&
    !tail.images?.length &&
    !tail.toolCalls &&
    !tail.toolResults
  ) {
    return [];
  }
  return [tail];
}

export function rememberAppServerPartialStart(progress: AppServerTurnProgress, item: ThreadItem): void {
  if (item.type !== "agentMessage") return;
  const existing = progress.partials.get(item.id);
  if (!existing) {
    progress.partialOrder.push(item.id);
  }
  progress.partials.set(item.id, {
    itemId: item.id,
    content: existing?.content ?? item.text ?? "",
  });
}

export function appendAppServerPartialDelta(progress: AppServerTurnProgress, itemId: string, delta: string): void {
  if (!delta) return;
  const existing = progress.partials.get(itemId);
  if (!existing) {
    progress.partialOrder.push(itemId);
  }
  progress.partials.set(itemId, {
    itemId,
    content: (existing?.content ?? "") + delta,
  });
}

export function removeAppServerPartial(progress: AppServerTurnProgress, itemId: string): void {
  if (!progress.partials.delete(itemId)) return;
  progress.partialOrder = progress.partialOrder.filter((id) => id !== itemId);
  if (progress.partials.size === 0 && progress.partialFlushTimer) {
    clearTimeout(progress.partialFlushTimer);
    progress.partialFlushTimer = undefined;
  }
}

export function buildAppServerPartialMessages(progress: AppServerTurnProgress): RawMessage[] {
  const partials: AppServerStreamingPartial[] = [];
  for (const itemId of progress.partialOrder) {
    const partial = progress.partials.get(itemId);
    if (!partial) continue;
    partials.push(partial);
  }
  return buildAppServerStreamingTailMessages(progress.items, partials);
}
