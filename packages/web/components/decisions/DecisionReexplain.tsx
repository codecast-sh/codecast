// Re-explain on a decision card: the reader asks for the explanation in other
// words (or a nudge) and sees their own rewrite in its place, marked as
// rewritten for them, with Original one tap away. The question, the options
// and the card everyone else reads never change.

import { useState } from "react";
import { REEXPLAIN_LABELS, REEXPLAIN_STYLES, type ReexplainStyle } from "@codecast/shared/contracts/decisionReexplain";
import type { SessionDecisionItem } from "../../store/inboxStore";
import { reexplainDecision, restoreDecisionContext, useViewerReexplain } from "../../lib/decisionReexplain";
import { useT } from "../../hooks/useI18n";

const NUDGES = REEXPLAIN_STYLES.filter((s) => s !== "again");

export function DecisionReexplain({ decision }: { decision: SessionDecisionItem }) {
  const t = useT();
  const [refusal, setRefusal] = useState<string | null>(null);
  const { text, pending, failure: failed, live } = useViewerReexplain(decision);
  const failure = refusal ?? failed;
  if (!live) return null;
  const ask = (style: ReexplainStyle) => {
    setRefusal(null);
    void reexplainDecision(decision._id, style).then(setRefusal);
  };
  const button = "decision-reexplain-btn";
  return (
    <div className="decision-reexplain mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]" data-decision-reexplain={pending ? "pending" : text ? "rewritten" : ""}>
      {text && !pending && (
        <>
          <span className="decision-reexplain-mark">{t("Rewritten for you by AI")}</span>
          <button type="button" className="decision-reexplain-original" onClick={() => void restoreDecisionContext(decision._id)} title={t("Show the explanation as the agent wrote it")}>
            {t("Original")}
          </button>
        </>
      )}
      {pending ? (
        <span className="text-sol-text-muted" aria-live="polite">{t("Rewriting the explanation for you")}</span>
      ) : (
        <>
          <button type="button" className={button} onClick={() => ask("again")}>{t(REEXPLAIN_LABELS.again)}</button>
          {NUDGES.map((s) => (
            <button key={s} type="button" className={button} onClick={() => ask(s)}>{t(REEXPLAIN_LABELS[s])}</button>
          ))}
        </>
      )}
      {failure && !pending && <span className="text-sol-red">{failure}</span>}
    </div>
  );
}
