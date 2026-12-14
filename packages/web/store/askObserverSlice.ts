// Two local-first writes for the opt-in ask observer. The matching dispatch
// side effects live in convex/dispatch.ts. Suggestions reuse sessionDecisions;
// no second collection or derived copy is needed.
import { action } from "./mutativeMiddleware";
import type { SessionDecisionItem } from "./inboxStore";

export type ObserverSuggestionRow = SessionDecisionItem & {
  observer?: { fingerprint: string; evidence: string[]; state: "open" | "dismissed" | "resolved"; at: number };
};

export function openSuggestionOf(d: { status?: string; conversation_id?: string; observer?: { state?: string } }, conversationId: string): boolean {
  return d.status === "suggested" && d.conversation_id === conversationId && d.observer?.state === "open";
}

export type AskObserverSliceActions = {
  setAskObserverEnabled: (enabled: boolean) => void;
  dismissObserverSuggestion: (decisionId: string) => void;
};

export function createAskObserverSlice(): AskObserverSliceActions {
  return {
    setAskObserverEnabled: action(function (this: any, enabled: boolean) {
      if (this.currentUser) this.currentUser.ask_observer_enabled = enabled || undefined;
    }) as AskObserverSliceActions["setAskObserverEnabled"],

    dismissObserverSuggestion: action(function (this: any, decisionId: string) {
      const row = this.sessionDecisions?.[decisionId];
      if (!row || row.status !== "suggested" || row.observer?.state !== "open") return;
      // Keep observer.at (the creation stamp) unchanged so the server echo
      // matches this object and releases its local-first field protection.
      row.observer.state = "dismissed";
    }) as AskObserverSliceActions["dismissObserverSuggestion"],
  };
}
