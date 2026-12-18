// Re-explain on a decision card: the reader asks for the explanation in other
// words (or a nudge) and sees their own rewrite in its place, marked as
// rewritten for them, with Original one tap away. The question, the options
// and the card everyone else reads never change.

import { useState } from "react";
import { useConvex } from "convex/react";
import { REEXPLAIN_LABELS, REEXPLAIN_STYLES, type ReexplainStyle } from "@codecast/shared/contracts/decisionReexplain";
import type { SessionDecisionItem } from "../../store/inboxStore";
import { reexplainDecision, restoreDecisionContext, useViewerReexplain } from "../../lib/decisionReexplain";
import { useT } from "../../hooks/useI18n";
import { useCoarseNow } from "../../hooks/useCoarseNow";

/** The seconds a rewrite has been coming, ticking only while it is. */
function Elapsed({ since }: { since: number }) {
  const now = useCoarseNow(1000);
  return <span className="tabular-nums" data-reexplain-elapsed>{Math.max(0, Math.round((now - since) / 1000))}s</span>;
}

export function DecisionReexplain({ decision }: { decision: SessionDecisionItem }) {
  const t = useT();
  const convex = useConvex();
  const [pressedAt, setPressedAt] = useState(0);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [pressed, setPressed] = useState<ReexplainStyle | null>(null);
  const { text, pending, failure: failed, live } = useViewerReexplain(decision);
  // While a rewrite is coming the buttons keep their places (the options under them never move); the pressed one says so.
  const working = pending ? (pressed ?? (decision.reexplain?.status === "pending" ? decision.reexplain.style : "again")) : null;
  const failure = refusal ?? failed;
  if (!live) return null;
  const ask = (style: ReexplainStyle) => {
    setRefusal(null);
    setPressed(style);
    setPressedAt(Date.now());
    void reexplainDecision(decision._id, style, convex).then(setRefusal);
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
      {REEXPLAIN_STYLES.map((s) => (
        <button key={s} type="button" className={button} disabled={pending} data-working={working === s || undefined} onClick={() => ask(s)}>
          {working === s ? <>{t("Rewriting…")} <Elapsed since={pressedAt || decision.reexplain?.at || Date.now()} /></> : t(REEXPLAIN_LABELS[s])}
        </button>
      ))}
      <span className="sr-only" aria-live="polite">{pending ? t("Rewriting the explanation for you") : ""}</span>
      {failure && !pending && <span className="text-sol-red">{failure}</span>}
    </div>
  );
}
