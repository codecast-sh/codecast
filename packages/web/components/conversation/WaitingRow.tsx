"use client";

import { useDecisionAnswer } from "../../hooks/useDecisionAnswer";
import { useT } from "../../hooks/useI18n";
import { useOneAnswer } from "../../hooks/useOneAnswer";
import type { QueueItem } from "../../lib/decisionQueue";
import { Button } from "../ui/button";

/** Scroll to this session's own card (the dock or the decision card): a split view holds several, and only this session's is the one meant. */
function openCard(conversationId: string): void {
  [...document.querySelectorAll("[data-session-decision]")].find((el) => el.getAttribute("data-session-decision") === conversationId)?.scrollIntoView({ block: "center" });
}

/** One open question or decision with its own answer controls: the same answer model the decision card and the dock use. Drawn by the "Since you looked" tile and the session overview. */
export function WaitingRow({ item }: { item: QueueItem }) {
  const t = useT();
  const { question, options, answer, held, isPermissionCard, isInfraDialog } = useDecisionAnswer(item);
  const { answered, pick } = useOneAnswer(answer);
  const answerable = options.length > 0 && !isPermissionCard && !isInfraDialog;
  return (
    <li className="flex flex-col gap-1.5" data-recap-waiting={item.key}>
      <span className="text-ui font-medium leading-snug text-sol-text">{question || item.question}</span>
      <span className="flex flex-wrap gap-1.5">
        {answerable
          ? options.map((o) => (
              <Button key={o.index} type="button" size="sm" variant="outline" data-option={o.index} disabled={answered || !!held(o.index)} title={held(o.index) ?? o.description} onClick={() => pick(o.index)}>
                {o.label.replace(" (Recommended)", "")}
              </Button>
            ))
          : (
              <Button type="button" size="sm" variant="outline" onClick={() => openCard(item.conversationId)}>
                {t("Open")}
              </Button>
            )}
      </span>
    </li>
  );
}
