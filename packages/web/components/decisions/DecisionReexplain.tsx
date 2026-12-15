// Re-explain on a decision card: the reader asks for the explanation in other
// words (or a nudge), and the card's own text is rewritten in place. Original
// puts the asker's words back. The question and options never move.

import { useState } from "react";
import { REEXPLAIN_LABELS, REEXPLAIN_STYLES, reexplainFailure, reexplainPending, type ReexplainStyle } from "@codecast/shared/contracts/decisionReexplain";
import type { SessionDecisionItem } from "../../store/inboxStore";
import { reexplainDecision, restoreDecisionContext } from "../../lib/decisionReexplain";
import { useT } from "../../hooks/useI18n";

const NUDGES = REEXPLAIN_STYLES.filter((s) => s !== "again");

export function DecisionReexplain({ decision }: { decision: SessionDecisionItem }) {
  const t = useT();
  const [refusal, setRefusal] = useState<string | null>(null);
  const pending = reexplainPending(decision);
  const failure = refusal ?? reexplainFailure(decision);
  const rewritten = decision.context_original_md !== undefined;
  const ask = (style: ReexplainStyle) => {
    setRefusal(null);
    void reexplainDecision(decision._id, style).then(setRefusal);
  };
  const button = "decision-reexplain-btn disabled:opacity-50";
  return (
    <div className="decision-reexplain mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]" data-decision-reexplain={pending ? "pending" : rewritten ? "rewritten" : ""}>
      {pending ? (
        <span className="text-sol-text-muted" aria-live="polite">{t("Rewriting the explanation")}</span>
      ) : (
        <>
          <button type="button" className={button} onClick={() => ask("again")}>{t(REEXPLAIN_LABELS.again)}</button>
          {NUDGES.map((s) => (
            <button key={s} type="button" className={button} onClick={() => ask(s)}>{t(REEXPLAIN_LABELS[s])}</button>
          ))}
        </>
      )}
      {rewritten && !pending && (
        <button type="button" className="decision-reexplain-original" onClick={() => void restoreDecisionContext(decision._id)} title={t("Show the explanation as the agent wrote it")}>
          {t("Original")}
        </button>
      )}
      {failure && !pending && <span className="text-sol-red">{failure}</span>}
    </div>
  );
}
