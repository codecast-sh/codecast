"use client";
// The way from a decision to the session that owns it: one link that opens the
// session itself (at the ask, when it is the asker; useJumpToDecisionAsk), where
// the person talks to it like any other conversation.
// Every decision surface away from that session draws it: the decision page, the queue card, the
// change card, a run's page, the line's Talk panel and the Threads page.
import { useContext } from "react";
import { MessagesSquare } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { useJumpToDecisionAsk } from "../../hooks/useJumpToDecisionAsk";
import { useDecisionThreadFeed } from "../../hooks/useDecisionThread";
import { DecisionHomeSessionContext } from "../../lib/decisionHomeSession";
import { cn } from "../../lib/utils";

/** `askerName` names the session when it is the one that asked, where the
 *  surface calls it by what it is (a line run's session is titled after its
 *  pipeline step). The other props are accepted for the callers' sake. */
export function DecisionDiscussion({ decisionId, className, askerName }: { decisionId: string; compact?: boolean; className?: string; open?: boolean; askerName?: string; title?: boolean }) {
  const t = useT();
  // The server names the owner (decisionOwner): the asker when it answers for itself, else the run's starter, the lead role's session or the workspace agent.
  const { ready } = useDecisionThreadFeed(decisionId);
  const owner = useInboxStore((s) => s.decisionThreads[decisionId]?.owner ?? null);
  const asked = useInboxStore((s) => s.sessionDecisions[decisionId] as { conversation_id?: string; question?: string; priority_card?: unknown } | undefined);
  const askingConversation = asked?.conversation_id;
  // Until the server answers (or offline) the asker stands in; once it has answered with no owner, nobody would read a message.
  const sessionId = owner?.conversation_id ?? (ready ? "" : askingConversation ?? "");
  const atAsk = !owner || owner.via === "asker";
  const sessionTitle = useInboxStore((s) => (s.sessions[sessionId] as { title?: string } | undefined)?.title);
  const here = useContext(DecisionHomeSessionContext);
  const jump = useJumpToDecisionAsk(sessionId || undefined, atAsk ? decisionId : undefined, atAsk ? asked?.question ?? "" : "");
  // A priority card is its person's alone and names no session to talk to.
  if (!sessionId || sessionId === here || asked?.priority_card) return null;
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
