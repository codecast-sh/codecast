"use client";

import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { designOptions } from "@codecast/shared/contracts/designCard";
import type { DecisionOption } from "../../store/inboxStore";
import { takesReviseNote } from "../../lib/decisionAnswer";
import { useT } from "../../hooks/useI18n";
import { KeyCap } from "../KeyCap";
import { PickButton, type DesignPick } from "./DesignStage";

// Under a design card's pictures: one line for what should change, then the
// answers that have no picture to sit under. With one design to ship or not
// that is every answer, its own first and filled. The open line is the Revise,
// so a Revise option draws no button beside it; its digit still works.
export function DesignFoot({ options, pick, chosen, box, keys = false, submit }: {
  options: DecisionOption[];
  pick: DesignPick;
  chosen: ReadonlySet<number>;
  box?: {
    boxRef: RefObject<HTMLTextAreaElement | null>;
    value: string;
    onChange: (text: string) => void;
    onSend: () => void;
    onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  };
  keys?: boolean;
  /** Sends the ticks of a card that takes several. */
  submit?: ReactNode;
}) {
  const t = useT();
  const designed = designOptions({ options });
  const one = designed.length === 1 ? designed[0]! : -1;
  const rest = options.flatMap((o, i) => (designed.includes(i) || (box && takesReviseNote(o)) ? [] : [i]));
  const buttons = one >= 0 ? [one, ...rest] : rest;
  if (!box && !buttons.length && !submit) return null;
  return (
    <div className="design-foot" data-design-foot data-described={buttons.some((i) => options[i]!.description) ? "" : undefined}>
      {box && (
        <textarea
          ref={box.boxRef}
          value={box.value}
          onChange={(e) => box.onChange(e.target.value)}
          onKeyDown={box.onKeyDown}
          rows={1}
          placeholder={t("What should change?")}
          aria-label={t("What should change?")}
          data-design-words-box
        />
      )}
      {box?.value.trim() && (
        <button type="button" className="design-pick" data-filled="" onClick={box.onSend} data-design-send>
          {keys && <KeyCap>return</KeyCap>}<span className="design-pick-label">{t("Send")}</span>
        </button>
      )}
      {buttons.length > 0 && (
        <div className="design-answers" data-led={one >= 0 ? "" : undefined} data-many={buttons.length > 4 ? "" : undefined}>
          {buttons.map((i) => <PickButton key={i} index={i} option={options[i]!} pick={pick} on={chosen.has(i)} filled={i === one && !chosen.has(i) && !box?.value.trim()} />)}
        </div>
      )}
      {submit}
    </div>
  );
}
