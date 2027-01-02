"use client";
// A session without memory's mark in its header, beside the Temporary marker. It says only that, and opens what it means for the
// agent the session runs on. Drawn from the row's `no_memory`, so a stub shows it at once and a fork, subagent or spawned session
// shows it as well. A session with memory draws nothing.
import { Unlink } from "lucide-react";
import { useNoMemoryAgent } from "../../hooks/useNoMemory";
import { useT } from "../../hooks/useI18n";
import { NoMemoryDetails } from "./NoMemoryDetails";

export function NoMemoryPill({ conversationId }: { conversationId: string }) {
  const t = useT();
  const mark = useNoMemoryAgent(conversationId);
  if (!mark) return null;
  return (
    <NoMemoryDetails agentType={mark.agentType} className="inline-flex min-w-0 max-w-[220px] flex-shrink-0 items-center gap-1 rounded-full bg-sol-bg-highlight px-2 py-0.5 text-meta leading-4 text-sol-violet hover:text-sol-text">
      <Unlink className="h-2.5 w-2.5 shrink-0" />
      <span className="whitespace-nowrap" data-no-memory-pill>{t("Isolated")}</span>
    </NoMemoryDetails>
  );
}
