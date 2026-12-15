import { useCallback, useState } from "react";
import { CornerDownRight, Fingerprint, X } from "lucide-react";
import { useInboxStore, type SessionDecisionItem } from "../../../store/inboxStore";
import { sessionLabel } from "../../../lib/notificationTypes";
import type { ThreadCardModel } from "../../../lib/threadCards";
import { AgentIcon } from "../../ConversationList";
import { MarkdownRenderer } from "../../tools/MarkdownRenderer";
import { PublishedPageEmbed } from "../../PublishedPageEmbed";
import { useHeldOption } from "../../../lib/agentTabGuard";
import { useApproveGate } from "../../../lib/passkeyPresence";

// The question kind: a pending decision (cast decide / AskUserQuestion),
// answerable in place. The row is the question itself; open, the context,
// the report when one was attached, and the options — the same answer flow
// the Questions page drives (store answerDecision: the row resolves, the
// chosen option enters the session as a message, and the card drops off,
// because only pending rows become cards).

function decisionOf(card: ThreadCardModel): SessionDecisionItem {
  return card.source as SessionDecisionItem;
}

/** The label leads with the asking session's agent mark, like the comment
 *  kind; the kind tile keeps the kind's own icon. */
export function QuestionLabel({ card }: { card: ThreadCardModel }) {
  const d = decisionOf(card);
  const agentType = useInboxStore(
    (s) => ((s.conversations[d.conversation_id] ?? s.sessions[d.conversation_id]) as { agent_type?: string } | undefined)?.agent_type ?? "claude_code",
  );
  const label = useInboxStore((s) => sessionLabel(s.conversations[d.conversation_id] ?? s.sessions[d.conversation_id]));
  return (
    <>
      <AgentIcon agentType={agentType} className="w-3 h-3" />
      {label ?? "A session"} asks
    </>
  );
}

export function QuestionExpanded({ card, focusComposer }: { card: ThreadCardModel; present: boolean; seen: boolean; frozenReadAt: number; focusComposer: boolean }) {
  const d = decisionOf(card);
  const [text, setText] = useState("");
  const held = useHeldOption(d);
  const gate = useApproveGate(d);
  const answer = useCallback(
    (index: number) => gate.answer(index, (presence) => void useInboxStore.getState().answerDecision(d._id, { index, presence })),
    [d._id, gate],
  );
  const answerText = useCallback(() => {
    const t = text.trim();
    if (t) useInboxStore.getState().answerDecision(d._id, { text: t });
  }, [d._id, text]);
  const dismiss = useCallback(
    () => useInboxStore.getState().answerDecision(d._id, { dismiss: true }),
    [d._id],
  );

  return (
    <div className="th-card-open th-card-open-question">
      <div className="th-card-question">{d.question}</div>
      {d.context_md && (
        <div className="th-question-context">
          <MarkdownRenderer content={d.context_md} />
        </div>
      )}
      {d.report_slug && <PublishedPageEmbed slug={d.report_slug} decision={d._id} />}
      <div className="th-question-options" role="group" aria-label="Answer options">
        {d.options.map((o, i) => (
          <button key={i} type="button" className="th-question-option" onClick={() => answer(i)} disabled={!!held(i)} title={held(i) ?? (gate.gated(i) ? "Confirm with Touch ID" : undefined)} aria-busy={gate.confirming === i || undefined} data-confirming={gate.confirming === i ? "" : undefined}>
            <span className="th-question-option-label">
              {o.label}
              {d.default_option === i && <span className="th-question-default"> · default</span>}
              {held(i) && <span className="th-question-default"> · {held(i)}</span>}
              {gate.gated(i) && !held(i) && <Fingerprint aria-label="Asks for Touch ID" className={`th-question-default inline w-3 h-3 ml-1 align-[-2px]${gate.confirming === i ? " animate-pulse" : ""}`} />}
              {gate.confirming === i && <span className="th-question-default"> · confirming with Touch ID</span>}
            </span>
            {o.description && <span className="th-question-option-desc">{o.description}</span>}
          </button>
        ))}
      </div>
      {gate.unanswered !== null && d.status === "pending" && <div className="th-question-default" role="status" data-not-answered>Not answered: Touch ID did not confirm. Press it again to answer.</div>}
      <div className="th-question-free">
        <input
          type="text"
          className="th-question-input"
          placeholder="Answer in your own words…"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") answerText(); }}
          // The `r` key's focus request; the mount itself never grabs focus.
          ref={(el) => { if (el && focusComposer) el.focus(); }}
        />
        <button type="button" className="th-question-send" onClick={answerText} disabled={!text.trim()} title="Send answer">
          <CornerDownRight className="w-3.5 h-3.5" />
        </button>
        <button type="button" className="th-question-dismiss" onClick={dismiss}>
          <X className="w-3 h-3" /> Dismiss
        </button>
      </div>
    </div>
  );
}
