"use client";
// The way from a decision to the session that owns it: one link that opens the
// session itself at the ask (useJumpToDecisionAsk), where the person talks to it
// like any other conversation.
// Every decision surface away from that session draws it: the decision page, the queue card, the
// change card, a run's page, the line's Talk panel and the Threads page.
import { createContext, useContext } from "react";
import { MessagesSquare } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { useJumpToDecisionAsk } from "../../hooks/useJumpToDecisionAsk";
import { cn } from "../../lib/utils";

/** The session whose own pane draws the card (ThreadDecisionCard), where its composer is the way to talk. */
export const DecisionHomeSessionContext = createContext<string | null>(null);

/** `askerName` names the session when it is the one that asked, where the
 *  surface calls it by what it is (a line run's session is titled after its
 *  pipeline step). The other props are accepted for the callers' sake. */
export function DecisionDiscussion({ decisionId, className, askerName }: { decisionId: string; compact?: boolean; className?: string; open?: boolean; askerName?: string; title?: boolean }) {
  const t = useT();
  const owner = useInboxStore((s) => s.decisionThreads[decisionId]?.owner ?? null);
  const asked = useInboxStore((s) => s.sessionDecisions[decisionId] as { conversation_id?: string; question?: string } | undefined);
  const askingConversation = asked?.conversation_id;
  const sessionId = owner?.conversation_id ?? askingConversation ?? "";
  const sessionTitle = useInboxStore((s) => (s.sessions[sessionId] as { title?: string } | undefined)?.title);
  const here = useContext(DecisionHomeSessionContext);
  const jump = useJumpToDecisionAsk(sessionId || undefined, decisionId, asked?.question ?? "");
  if (!sessionId || sessionId === here) return null;
  const name = (owner?.via === "asker" && askerName) || owner?.name || sessionTitle || t("the session that asked");

  return (
    <a
      href={`/conversation/${sessionId}`}
      onClick={(e) => {
        e.stopPropagation();
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        void jump();
      }}
      className={cn("decision-discussion inline-flex items-center gap-1.5 text-[13px] font-medium text-sol-blue hover:underline", className)}
      data-decision-discussion
      data-decision-open-session
    >
      <MessagesSquare className="h-3.5 w-3.5" />{t("Open {name}", { name })}
    </a>
  );
}
