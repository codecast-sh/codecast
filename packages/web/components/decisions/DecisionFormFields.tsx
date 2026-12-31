"use client";

import type { SessionDecisionItem } from "../../store/inboxStore";
import { formValueWords, unconfirmedWords, type DecisionFormField } from "@codecast/shared/contracts/decisionForm";
import { ANSWER_WORDS } from "../../lib/decisionAnswer";
import { SelectBox } from "../ui/select-box";

const FACE = "bg-sol-card border rounded text-sm text-sol-text placeholder:text-sol-text-dim focus:outline-none";
const edge = (missing: boolean) => (missing ? "border-sol-red" : "border-sol-border focus:border-sol-blue/50");

/** A form decision's fields. Each starts unanswered: a menu reads Choose and a yes/no has neither side picked.
 *  `missing`: the fields a press on Send found unanswered, marked until they are answered. */
export function DecisionFormFields({ fields, values, missing, onValue }: {
  fields: DecisionFormField[];
  values: Record<string, any>;
  missing: string[];
  onValue: (key: string, value: unknown) => void;
}) {
  return (
    <>
      {fields.map((f) => {
        const miss = missing.includes(f.key);
        const v = values[f.key];
        const label = <span className={`block text-mark uppercase tracking-wide mb-1 ${miss ? "text-sol-red" : "text-sol-text-dim"}`}>{f.label}</span>;
        if (f.type === "bool") {
          return (
            <div key={f.key} role="radiogroup" aria-label={f.label} aria-invalid={miss || undefined} data-form-field={f.key} data-missing={miss || undefined}>
              {label}
              <div className={`inline-flex overflow-hidden ${FACE} ${edge(miss)}`}>
                {[true, false].map((side) => (
                  <button
                    key={String(side)}
                    type="button"
                    role="radio"
                    aria-checked={v === side}
                    onClick={() => onValue(f.key, side)}
                    className={`px-4 py-1.5 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sol-blue/60 ${side ? "" : "border-l border-sol-border"} ${v === side ? "bg-sol-green/15 text-sol-green font-medium" : "text-sol-text-muted hover:text-sol-text"}`}
                  >
                    {side ? ANSWER_WORDS.yes : ANSWER_WORDS.no}
                  </button>
                ))}
              </div>
            </div>
          );
        }
        return (
          <label key={f.key} className="block" data-form-field={f.key} data-missing={miss || undefined}>
            {label}
            {f.type === "select" ? (
              <SelectBox
                value={v}
                onChange={(e) => onValue(f.key, e.target.value)}
                aria-invalid={miss || undefined}
                wrapperClassName="w-full"
                className={`${FACE} ${miss ? "border-sol-red modern:border-sol-red" : ""} ${v === "" ? "text-sol-text-dim" : ""}`}
              >
                <option value="" disabled hidden>{ANSWER_WORDS.choose}</option>
                {(f.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
              </SelectBox>
            ) : (
              <input type={f.type === "number" ? "number" : "text"} value={v} onChange={(e) => onValue(f.key, e.target.value)} aria-invalid={miss || undefined} className={`w-full px-2 py-1.5 ${FACE} ${edge(miss)}`} />
            )}
          </label>
        );
      })}
    </>
  );
}

const MARK = "text-meta px-1.5 py-0.5 rounded border border-sol-yellow/50 text-sol-yellow";

/** The mark on a list's row whose form answer holds fields nobody is known to have chosen; hovering names them. */
export function UnconfirmedMark({ decision }: { decision: Pick<SessionDecisionItem, "form" | "answer_unconfirmed"> }) {
  const words = unconfirmedWords(decision);
  return words ? <span className={`shrink-0 ${MARK}`} data-unconfirmed title={words}>{ANSWER_WORDS.unconfirmed}</span> : null;
}

/** A form's answer on record, a field that nobody is known to have chosen marked beside its value. */
export function RecordedFormAnswer({ decision }: { decision: Pick<SessionDecisionItem, "form" | "answer_json" | "answer_unconfirmed"> }) {
  const label = (key: string) => decision.form?.fields.find((f) => f.key === key)?.label ?? key;
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
      {Object.entries(decision.answer_json as Record<string, unknown>).map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-sol-text-dim">{label(k)}</dt>
          <dd className="text-sol-text">
            {formValueWords(v)}
            {decision.answer_unconfirmed?.includes(k) && <span className={`ml-2 ${MARK}`} data-unconfirmed title="Sent by an older version of the app, which fills this in by itself">{ANSWER_WORDS.unconfirmed}</span>}
          </dd>
        </div>
      ))}
    </dl>
  );
}
