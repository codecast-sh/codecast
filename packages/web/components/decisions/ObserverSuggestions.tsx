"use client";

// Advisory observer suggestions for one conversation, docked below the agent's
// own decision card. They never enter the queue or a notification surface.
import { useMemo } from "react";
import { X } from "lucide-react";
import { useInboxStore, useTrackedStore } from "../../store/inboxStore";
import { openSuggestionOf, type ObserverSuggestionRow } from "../../store/askObserverSlice";

export function ObserverSuggestions({ conversationId, scrollToMessage }: { conversationId: string; scrollToMessage?: (messageId: string) => void }) {
  const s = useTrackedStore([
    (st: any) => {
      let sig = "";
      for (const d of Object.values(st.sessionDecisions) as ObserverSuggestionRow[]) if (openSuggestionOf(d, conversationId)) sig += `${d._id}|`;
      return sig;
    },
  ]);
  const rows = useMemo(
    () => (Object.values(s.sessionDecisions) as ObserverSuggestionRow[]).filter((d) => openSuggestionOf(d, conversationId)).sort((a, b) => a.created_at - b.created_at),
    [s.sessionDecisions, conversationId],
  );
  if (!rows.length) return null;
  return (
    <ul className="conv-col mx-auto w-full px-2 sm:px-3 md:px-4 pb-2 space-y-1" data-observer-suggestions>
      {rows.map((r) => {
        const evidence = r.observer?.evidence ?? [];
        return (
          <li key={r._id} className="flex items-start gap-2 text-sm" data-observer-suggestion={r._id}>
            <span className="inline-block whitespace-nowrap text-meta px-1.5 py-0.5 rounded border border-sol-border text-sol-text-dim shrink-0">suggested</span>
            <button
              type="button"
              onClick={() => evidence[0] && scrollToMessage?.(evidence[0])}
              className="min-w-0 flex-1 text-left text-sol-text hover:text-sol-blue transition-colors [overflow-wrap:anywhere]"
              title="Show where it was asked"
            >
              {r.question}
            </button>
            {evidence.slice(1).map((id, i) => (
              <button key={id} type="button" onClick={() => scrollToMessage?.(id)} className="shrink-0 text-meta text-sol-text-dim hover:text-sol-blue tabular-nums" aria-label={`Show message ${i + 2}`}>
                {i + 2}
              </button>
            ))}
            <button
              type="button"
              onClick={() => useInboxStore.getState().dismissObserverSuggestion(r._id)}
              className="shrink-0 p-0.5 text-sol-text-dim hover:text-sol-red transition-colors"
              aria-label="Dismiss suggestion"
              title="Dismiss"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
