import { untilShort, untilTime, untilWords } from "@codecast/shared/contracts/decisionUntil";
import type { SessionDecisionItem } from "../../store/inboxStore";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useLocale, useT } from "../../hooks/useI18n";

type Card = Pick<SessionDecisionItem, "status" | "until">;

/** The time an open card is good until, in the reader's own time zone, with what happens without an answer; once it has
 *  passed, that it has, and who was told. Nothing for a card without one (shared untilWords). */
export function CardUntil({ decision, className = "" }: { decision: Card; className?: string }) {
  const now = useCoarseNow(60_000);
  const language = { locale: useLocale(), t: useT() };
  const words = decision.status === "pending" || decision.status === "checking" ? untilWords(decision.until, now, undefined, language) : null;
  if (!words) return null;
  return (
    <div className={`text-[12px] leading-relaxed text-sol-text-muted ${className}`} data-decision-until={words.passed ? "passed" : "ahead"}>
      <b className={`font-semibold ${words.passed ? "text-sol-yellow" : "text-sol-text"}`}>{words.lead}{words.passed ? "" : "."}</b>
      {words.then && <> {language.t("Without an answer: {text}", { text: words.then })}</>}
      {words.moved && <span className="text-sol-text-dim"> {words.moved}.</span>}
    </div>
  );
}

/** The same, as a list row's one fact: "Answer in 5 h" or "Time passed". */
export function CardUntilFact({ decision }: { decision: Partial<Card> }) {
  const language = { locale: useLocale(), t: useT() };
  const short = untilShort(decision, useCoarseNow(60_000), language);
  if (!short) return null;
  return <span className={`shrink-0 whitespace-nowrap text-meta tabular-nums ${short.passed ? "text-sol-yellow" : "text-sol-text-muted"}`} title={untilTime(decision.until!.at, undefined, language.locale === "zh-CN" ? "zh-CN" : "en-US")} data-decision-until-fact={short.passed ? "passed" : "ahead"}>{short.text}</span>;
}
