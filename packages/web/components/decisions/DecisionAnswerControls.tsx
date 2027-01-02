"use client";

import { Button } from "../ui/button";
import { useCallback, useMemo, useRef, useState, type KeyboardEvent as KeyEvent, type ReactNode, type RefObject } from "react";
import { ArrowDown, ArrowUp, Check, Square, CheckSquare } from "lucide-react";
import type { SessionDecisionItem, DecisionAnswerInput } from "../../store/inboxStore";
import { KeyCap } from "../KeyboardShortcutsHelp";
import { DecisionOptionList, RecommendedMark } from "./DecisionOptionList";
import { DecisionFormFields, RecordedFormAnswer } from "./DecisionFormFields";
import { focusFormField } from "../../lib/focusFormField";
import { OwnWordsBox } from "./OwnWordsBox";
import { isDesignCard } from "@codecast/shared/contracts/designCard";
import { OptionPages } from "./OptionPages";
import { DesignFoot } from "./DesignFoot";
import type { DesignPick } from "./DesignStage";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useDecisionDraft, useDecisionDraftText } from "../../hooks/useDecisionDraft";
import { chosenOptions, ladderRecommenders } from "../../lib/decisionLinks";
import { ANSWER_WORDS, answerView, buildDecisionAnswer, moveInOrder, heldForWords, leadingBox, pickWithWords, reviseAnswer, takesReviseNote, togglePicked, type AnswerDraft } from "../../lib/decisionAnswer";
import { ChangeCardAnswer, answerKeyAllowed, cardAnswerIndexes } from "./ChangeCardView";
import { PassDecision } from "./PassDecision";
import { PlanCardOpen } from "./PlanCardOpen";
import { isPriorityCard } from "@codecast/shared/contracts/priorityCard";
import { useHeldOption } from "../../lib/agentTabGuard";
import { useApproveGate } from "../../lib/passkeyPresence";
import { approvalOptionsAsShown } from "@codecast/shared/contracts/assistant";

// The answer footer, per kind (docs/architecture/decisions-as-documents.md
// D1 / D4): single = one option (digits 1 to 9, or a typed answer); multi =
// checkboxes and a submit; rank = the options in an order the reader moves
// with up / down and a submit; form = one input per field and a submit.
//
// Answering is the caller's: this component only builds the DecisionAnswerInput
// (store answerDecision takes it and delivers the message). `keys` claims the
// digit keys on window in capture phase, the same way SessionDecisionCard
// does, so exactly one surface on screen should pass it; `keyScope` narrows
// that to while focus is inside the given element (a card in a transcript).
//
// A decision about a change card (LE11) answers Ship, Revise or Drop through
// the card's own controls (ChangeCardAnswer), whatever surface renders it. On
// any other single, a Revise option answers with the words in the card's open box.
//
// A design card (contracts/designCard) is answered from its pictures: the stage
// (OptionPages) with its pick buttons, then a foot with the open box and the
// options that have no picture. A rank or a form keeps its own controls under
// the pictures.
/** `record` is a card's answer on record in words (cardOutcome's pill); other kinds show theirs on the rows. */
/** `caption: false` leaves out the card's "X recommended: why" line where the surface already leads with the recommendation. */
type AnswerControlsProps = Parameters<typeof GenericAnswerControls>[0] & { record?: string; describe?: boolean; caption?: boolean };
export function DecisionAnswerControls(props: AnswerControlsProps) {
  // A plan review's card is answered on the plan's page: here it offers Open, never its options (PlanCardOpen).
  if (props.decision.plan_review) return <PlanCardOpen decision={props.decision} onDismiss={props.onDismiss} size={props.size} />;
  const indexes = cardAnswerIndexes(props.decision);
  if (indexes) return <ChangeCardAnswer decision={props.decision} indexes={indexes} onAnswer={props.onAnswer} onDismiss={props.onDismiss} keys={props.keys} keyScope={props.keyScope} size={props.size} record={props.record} describe={props.describe} caption={props.caption} snooze={props.snooze} />;
  const { record: _record, describe: _describe, caption: _caption, ...rest } = props;
  return <GenericAnswerControls {...rest} />;
}

const NONE: string[] = [];

function GenericAnswerControls({
  decision,
  onAnswer,
  onDismiss,
  keys = false,
  keyScope,
  size = "full",
  recommendation,
  snooze,
}: {
  decision: SessionDecisionItem;
  onAnswer: (input: DecisionAnswerInput) => void;
  onDismiss?: () => void;
  /** The decision page's Snooze, last in the row beside Pass to and Dismiss. */
  snooze?: ReactNode;
  keys?: boolean;
  keyScope?: RefObject<HTMLElement | null>;
  /** "line" is a change card's chip row in the queue; other kinds draw it as compact. */
  size?: "full" | "compact" | "line";
  /** The option a role on the ladder recommended (the latest hop with one). */
  recommendation?: number;
}) {
  const kind = decision.kind ?? "single";
  // Everything the reader has chosen so far lives in the decision's draft,
  // not here: this component unmounts whenever its card folds or its page
  // changes, and a choice must never fold away with it.
  const [draft, patchDraft] = useDecisionDraft<AnswerDraft>(decision._id);
  // Every single leads with one open box (CC-design-5): the person's own words, or on a run's gate,
  // which takes only its options, its Revise note (leadingBox).
  const box = leadingBox(decision);
  const takesWords = box.field === "otherText";
  const [otherText, setOtherText] = useDecisionDraftText(decision._id, "otherText");
  const otherRef = useRef<HTMLTextAreaElement>(null);
  const view = useMemo(() => answerView(decision, draft), [decision, draft]);
  const recommenders = ladderRecommenders(decision);
  const { picked, order, values } = view;
  const setValue = useCallback((key: string, value: unknown) => patchDraft((cur) => ({ values: { ...cur.values, [key]: value } })), [patchDraft]);
  const togglePick = useCallback((n: number) => patchDraft((cur) => togglePicked(cur, n)), [patchDraft]);
  const [error, setError] = useState<string | null>(null);
  // A form is sent only whole. A press before that marks what is missing on the fields themselves and moves to the first.
  const built = useMemo(() => buildDecisionAnswer(decision, view), [decision, view]);
  const incomplete = !!built && "missing" in built && built.missing.length > 0;
  const [pressedFor, setPressedFor] = useState<string | null>(null);
  const missing = incomplete && pressedFor === decision._id ? built.missing : NONE;
  const rootRef = useRef<HTMLDivElement>(null);
  // Where it can be dismissed it can be handed on, except a trial's question and a priority card (THE RULE on isPriorityCard).
  const canPass = !!onDismiss && !decision.trial && decision.status === "pending" && !isPriorityCard(decision);
  const [passOpen, setPassOpen] = useState(false);

  const held = useHeldOption(decision);
  const gate = useApproveGate(decision);
  // A Revise option sends the builder a note, and the card's one open box is that note: the own-words
  // box on a card that takes words, else a gate's note box, open ahead of the options (CC-design-5).
  const gateNote = box.field === "reviseNote" ? box.revise : -1;
  const pickedRevise = kind === "single" && !takesWords && typeof draft.revising === "number" && takesReviseNote(decision.options[draft.revising]) ? draft.revising : -1;
  const revising = pickedRevise >= 0 ? pickedRevise : gateNote;
  const [reviseNote, setReviseNote] = useDecisionDraftText(decision._id, "reviseNote");
  // Words in the open box hold the other options until they are sent or cleared; a design card's go with the pick (heldForWords).
  const boxText = takesWords ? otherText : gateNote >= 0 ? reviseNote : "";
  const wordsTyped = !!boxText.trim();
  const holdOf = useCallback((index: number) => held(index) ?? heldForWords(wordsTyped, decision.options[index], decision), [held, wordsTyped, decision]);
  const answerSingle = useCallback((index: number) => {
    if (!holdOf(index)) gate.answer(index, (presence) => onAnswer({ ...pickWithWords(decision.options[index], index, boxText), presence }));
  }, [onAnswer, holdOf, gate, decision.options, boxText]);
  const reviseRef = useRef<HTMLTextAreaElement>(null);
  const setRevising = useCallback((index: number) => {
    patchDraft({ revising: index });
    if (index >= 0) setTimeout(() => reviseRef.current?.focus(), 0);
  }, [patchDraft]);
  const closeNote = useCallback(() => { reviseRef.current?.blur(); setRevising(-1); }, [setRevising]);
  const sendRevise = useCallback(() => {
    const input = revising >= 0 ? reviseAnswer(revising, reviseNote) : null;
    if (input) onAnswer(input);
  }, [revising, reviseNote, onAnswer]);
  const pickSingle = useCallback((index: number) => {
    // A Revise sends what is in the card's one open box (the own words, or a gate's note), or moves into it when it is empty.
    if (takesWords && takesReviseNote(decision.options[index])) {
      const input = reviseAnswer(index, otherText);
      if (input) onAnswer(input); else otherRef.current?.focus();
    }
    else if (index === gateNote) { if (reviseNote.trim()) sendRevise(); else reviseRef.current?.focus(); }
    else if (takesReviseNote(decision.options[index])) setRevising(revising === index ? -1 : index);
    else answerSingle(index);
  }, [decision.options, takesWords, otherText, onAnswer, gateNote, reviseNote, sendRevise, setRevising, revising, answerSingle]);
  // A design card's box asks what should change, so where the card has a Revise its words are that Revise's note.
  const design = isDesignCard(decision);
  const wordsRevise = design && takesWords ? decision.options.findIndex((o) => takesReviseNote(o)) : -1;
  const answerText = useCallback(() => {
    const t = otherText.trim();
    if (!t) return;
    onAnswer((wordsRevise >= 0 && reviseAnswer(wordsRevise, t)) || { text: t });
  }, [onAnswer, otherText, wordsRevise]);

  const submit = useCallback(() => {
    if (!built) return;
    if ("input" in built) return onAnswer(built.input);
    setError(built.missing.length ? null : built.error);
    setPressedFor(decision._id);
    focusFormField(rootRef.current, built.missing);
  }, [built, decision._id, onAnswer]);

  const move = useCallback((from: number, dir: -1 | 1) => {
    const next = moveInOrder(order, from, dir);
    if (next) patchDraft({ order: next });
  }, [order, patchDraft]);

  // Digits answer a single; on a multi they toggle; Enter submits a multi,
  // rank or form; t focuses the typed answer; x dismisses. Capture phase, so
  // the global shortcut layer cannot eat the digits first. Exactly one
  // surface on screen may pass `keys`; stopImmediatePropagation is the belt
  // for a second claimant on the same window (two open stacks would answer
  // two decisions on one digit otherwise).
  useWatchEffect(() => {
    if (!keys) return;
    const onKey = (e: KeyboardEvent) => {
      if (passOpen || !answerKeyAllowed(e, keyScope)) return;
      const target = e.target as HTMLElement | null;
      const editing = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable || target.tagName === "SELECT");
      if (editing) {
        if (target === reviseRef.current) {
          if (e.key === "Escape") { e.preventDefault(); closeNote(); }
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendRevise(); }
        } else if (target === otherRef.current) {
          if (e.key === "Escape") { e.preventDefault(); otherRef.current?.blur(); }
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); answerText(); }
        } else if (kind === "form" && e.key === "Enter" && !e.shiftKey && target?.tagName !== "TEXTAREA") {
          e.preventDefault(); submit();
        }
        return;
      }
      if (e.key >= "1" && e.key <= "9") {
        const n = Number(e.key) - 1;
        if (n >= decision.options.length) return;
        e.preventDefault(); e.stopImmediatePropagation();
        if (kind === "single") pickSingle(n);
        else if (kind === "multi") togglePick(n);
        return;
      }
      // Enter picks the focused side of a yes/no; on the side already picked, as a click leaves it, it sends the form.
      if (e.key === "Enter" && target?.closest?.('[data-form-field] button:not([aria-checked="true"])')) return;
      if (e.key === "Enter" && kind !== "single") { e.preventDefault(); e.stopImmediatePropagation(); submit(); return; }
      if ((e.key === "t" || e.key === "T") && takesWords) {
        e.preventDefault(); e.stopImmediatePropagation();
        otherRef.current?.focus();
        return;
      }
      if ((e.key === "x" || e.key === "X") && onDismiss) { e.preventDefault(); e.stopImmediatePropagation(); onDismiss(); }
      if ((e.key === "p" || e.key === "P") && canPass) { e.preventDefault(); e.stopImmediatePropagation(); setPassOpen(true); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [keys, keyScope, kind, takesWords, decision.options.length, pickSingle, sendRevise, closeNote, answerText, submit, onDismiss, togglePick, passOpen, canPass]);

  const compact = size !== "full";
  const submitBtn = (
    <Button variant="green" size={compact ? "xs" : "default"} onClick={submit} aria-disabled={incomplete || undefined} className={incomplete ? "opacity-50" : undefined}>
      {keys && <KeyCap size="xs">return</KeyCap>}
      <span>{ANSWER_WORDS.send}</span>
    </Button>
  );
  // The marks after a label: a lead's recommendation, the default the agent
  // is already proceeding with on an advisory ask.
  // On an answer on record being changed, the current answer is marked where it sits.
  const onRecord = decision.status === "answered" && kind === "single" && !decision.answer_text ? chosenOptions(decision) : [];
  const tags = (i: number) => (
    <>
      {onRecord.includes(i) && <span className="text-meta px-1.5 py-0.5 rounded border border-sol-green/50 text-sol-green" data-decision-on-record>{ANSWER_WORDS.onRecord}</span>}
      {recommendation === i && <RecommendedMark count={recommenders.get(i)} />}
      {decision.default_option === i && !decision.blocking && <span className="text-meta px-1.5 py-0.5 rounded border border-sol-border text-sol-text-dim">{ANSWER_WORDS.proceeding}</span>}
    </>
  );

  const dismissBtn = onDismiss && (
    <button onClick={onDismiss} className="flex items-center gap-1.5 text-meta text-sol-text-dim hover:text-sol-red transition-colors" title="Dismiss without answering — the agent is not told">
      {keys && <KeyCap size="xs">x</KeyCap>}<span>Dismiss</span>
    </button>
  );

  const body = useMemo(() => {
    if (kind === "single") {
      // The recommended option (else the first) reads as the primary row.
      const primary = recommendation ?? 0;
      return (
        <div className="space-y-2">
          <DecisionOptionList
            // A permission ask (cast decide --run) stores Approve / Decline and reads as Yes / Not now everywhere.
            options={decision.run ? approvalOptionsAsShown(decision.options) : decision.options}
            keys={keys}
            compact={compact}
            onPick={pickSingle}
            tone={(n) => (onRecord.includes(n) || (n === revising && n !== gateNote) || (wordsTyped && takesReviseNote(decision.options[n])) ? "picked" : onRecord.length === 0 && n === primary && !holdOf(n) ? "primary" : "plain")}
            tags={tags}
            held={holdOf}
            gated={gate.gated}
            confirming={gate.confirming}
          />
        </div>
      );
    }
    if (kind === "multi") {
      return (
        <div className="space-y-2">
          <DecisionOptionList
            options={decision.options}
            keys={keys}
            compact={compact}
            onPick={togglePick}
            tone={(n) => (picked.includes(n) ? "picked" : "plain")}
            tags={tags}
            leading={(n) => (
              <span className="flex items-center gap-1.5">
                {picked.includes(n) ? <CheckSquare className="w-4 h-4 text-sol-green" /> : <Square className="w-4 h-4 text-sol-text-dim" />}
                {keys && n < 9 && <KeyCap size="xs">{String(n + 1)}</KeyCap>}
              </span>
            )}
          />
          <div className="flex items-center gap-3 pt-1">{submitBtn}<span className="text-meta text-sol-text-dim">{picked.length} picked</span></div>
        </div>
      );
    }
    if (kind === "rank") {
      // Rows in the reader's order; the badge is the rank, not the option's number.
      const ordered = order.map((i) => decision.options[i]).filter(Boolean);
      return (
        <div className="space-y-2">
          <DecisionOptionList
            options={ordered}
            compact={compact}
            tags={(pos) => tags(order[pos])}
            leading={(pos) => <span className="font-mono text-meta text-sol-text-dim w-5">{pos + 1}.</span>}
            trailing={(pos) => (
              <>
                <button onClick={() => move(pos, -1)} disabled={pos === 0} className="p-1 rounded hover:bg-sol-card disabled:opacity-30" title="Move up"><ArrowUp className="w-3.5 h-3.5" /></button>
                <button onClick={() => move(pos, 1)} disabled={pos === order.length - 1} className="p-1 rounded hover:bg-sol-card disabled:opacity-30" title="Move down"><ArrowDown className="w-3.5 h-3.5" /></button>
              </>
            )}
          />
          <div className="flex items-center gap-3 pt-1">{submitBtn}<span className="text-meta text-sol-text-dim">first is most preferred</span></div>
        </div>
      );
    }
    const fields = decision.form?.fields ?? [];
    return (
      <div className="space-y-2.5">
        <DecisionFormFields fields={fields} values={values} missing={missing} onValue={setValue} />
        <div className="pt-1">{submitBtn}</div>
      </div>
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, decision.options, decision.form, decision.default_option, decision.blocking, decision.status, decision.answer_index, decision.answer_json, decision.answer_text, picked, order, values, missing, incomplete, keys, recommendation, compact, pickSingle, revising, gateNote, wordsTyped, holdOf, gate, move, submit, togglePick, setValue]);

  const noteBox = (
    <div className={revising === gateNote ? "mb-3" : "mt-3"} data-revise-note>
      <textarea
        ref={reviseRef}
        value={reviseNote}
        onChange={(e) => setReviseNote(e.target.value)}
        rows={revising === gateNote ? 2 : 3}
        placeholder="What should the builder change?"
        className="w-full bg-sol-card border border-sol-border rounded px-2 py-1.5 text-sm text-sol-text placeholder:text-sol-text-dim focus:outline-none focus:border-sol-blue/50"
        onKeyDown={(e) => {
          if (keys) return; // the window listener handles it
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendRevise(); }
          if (e.key === "Escape") closeNote();
        }}
      />
      {(revising !== gateNote || reviseNote.trim()) && (
        <div className="flex items-center gap-3 mt-1.5">
          <Button variant="green" size={compact ? "xs" : "default"} onClick={sendRevise} disabled={!reviseNote.trim()}>
            {keys && <KeyCap size="xs">return</KeyCap>}
            <span>Send back with this note</span>
          </Button>
          {revising !== gateNote && <button onClick={closeNote} className="flex items-center gap-1 text-meta text-sol-text-dim hover:text-sol-text"><KeyCap size="xs">esc</KeyCap><span>cancel</span></button>}
        </div>
      )}
    </div>
  );

  const drawn = design && (kind === "single" || kind === "multi");
  const pick: DesignPick = kind === "multi"
    ? { onPick: togglePick, keys, tags, toggles: true }
    : { onPick: pickSingle, keys, tags, held: holdOf, gated: gate.gated, confirming: gate.confirming };
  const marked = new Set(kind === "multi" ? picked : onRecord);
  const boxKeys = (send: () => void, leave: () => void) => (e: KeyEvent<HTMLTextAreaElement>) => {
    if (keys) return; // the window listener handles it
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
    if (e.key === "Escape") leave();
  };

  return (
    <div ref={rootRef} className={design ? "design-answer" : undefined}>
      {design && <OptionPages decision={decision} pick={drawn ? pick : undefined} chosen={marked} />}
      {drawn && (
        <DesignFoot
          options={decision.options}
          pick={pick}
          chosen={marked}
          box={takesWords
            ? { boxRef: otherRef, value: otherText, onChange: setOtherText, onSend: answerText, onKeyDown: boxKeys(answerText, () => otherRef.current?.blur()) }
            : gateNote >= 0
              ? { boxRef: reviseRef, value: reviseNote, onChange: setReviseNote, onSend: sendRevise, onKeyDown: boxKeys(sendRevise, closeNote) }
              : undefined}
          keys={keys}
          submit={kind === "multi" ? submitBtn : undefined}
        />
      )}
      {!drawn && revising === gateNote && gateNote >= 0 && noteBox}
      {!drawn && takesWords && (
        <OwnWordsBox
          boxRef={otherRef}
          value={otherText}
          onChange={setOtherText}
          onSend={answerText}
          rows={compact ? 1 : 2}
          placeholder="Answer in your own words; this goes to the agent as a message."
          onKeyDown={(e) => {
            if (keys) return; // the window listener handles it
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); answerText(); }
            if (e.key === "Escape") otherRef.current?.blur();
          }}
        />
      )}
      {!drawn && (design ? <div className="mt-4">{body}</div> : body)}
      {error && <div className="mt-2 text-[12px] text-sol-red">{error}</div>}
      {gate.unanswered !== null && decision.status === "pending" && (
        <div className="mt-2 text-[12px] text-sol-orange" role="status" data-not-answered>Not answered: the passkey was not confirmed. Press it again to answer.</div>
      )}
      {revising >= 0 && revising !== gateNote && noteBox}
      {(dismissBtn || snooze) && (
        <div className="mt-3 flex items-center gap-4 text-meta text-sol-text-dim">
          {canPass && <PassDecision decisionId={decision._id} open={passOpen} onOpenChange={setPassOpen} keys={keys} />}
          {dismissBtn}
          {snooze}
        </div>
      )}
    </div>
  );
}

// The recorded answer, read-only, for an answered row: the chosen option(s)
// in order, or the form values, or the typed text.
export function DecisionRecordedAnswer({ decision }: { decision: Pick<SessionDecisionItem, "kind" | "status" | "options" | "answer_index" | "answer_text" | "answer_json" | "form" | "answer_unconfirmed"> }) {
  const kind = decision.kind ?? "single";
  if (decision.status !== "answered") return null;
  if (decision.answer_text) return <div className="text-sm text-sol-text">{decision.answer_text}</div>;
  if (kind === "form" && decision.answer_json && typeof decision.answer_json === "object") {
    return <RecordedFormAnswer decision={decision} />;
  }
  const list = chosenOptions(decision);
  return (
    <ol className="space-y-1">
      {list.map((i, pos) => (
        <li key={i} className="flex items-center gap-2 text-sm text-sol-text">
          {kind === "rank" ? <span className="font-mono text-meta text-sol-text-dim w-5">{pos + 1}.</span> : <Check className="w-3.5 h-3.5 text-sol-green" />}
          <span>{decision.options[i]?.label ?? `option ${i + 1}`}</span>
        </li>
      ))}
    </ol>
  );
}
