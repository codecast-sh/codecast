"use client";

import type { ReactNode, RefObject } from "react";
import { ExternalLink, Fingerprint, Lock, PenLine } from "lucide-react";
import type { DecisionOption } from "../../store/inboxStore";
import { KeyCap } from "../KeyboardShortcutsHelp";
import { MarkdownRenderer } from "../tools/MarkdownRenderer";

// One option, wherever a decision renders: the queue card, the transcript
// card, the answer controls, the document page. The row carries the number
// the digit key answers, the label, and what choosing it means directly
// beneath the label. Never a pill here and its meaning somewhere else: the
// reader compares consequences in the same place they click. Cost, risk,
// evidence and a body render when the option carries them, so the same row
// serves a two line `cast decide` and a full document option.
//
// The whole row is the click target when onPick is given (single answers,
// multi toggles). A rank row passes its arrows as `trailing` and no onPick,
// since a button cannot nest buttons. A `held` row is a disabled button
// whose reason sits at its end (an agent's tab: lib/agentTabGuard); a `gated`
// row carries a fingerprint, since picking it asks for a passkey first
// (lib/passkeyPresence useApproveGate).
/** The ladder's word on an option: "recommended", or how many leads recommend it when more than one does. */
export function RecommendedMark({ count = 1 }: { count?: number }) {
  return <span className="text-meta px-1.5 py-0.5 rounded border border-sol-cyan/40 text-sol-cyan" data-option-recommended={count}>{count > 1 ? `${count} leads recommend` : "recommended"}</span>;
}

export type OptionTone = "primary" | "picked" | "plain";

/** The asker's own "recommended" mark at the end of an option's label. */
const SUGGESTED_MARK = /\s*\((?:recommended|suggested)\)\s*$/i;

export function DecisionOptionRow({
  option,
  position,
  keys = false,
  onPick,
  tone = "plain",
  leading,
  trailing,
  tags,
  held,
  gated,
  confirming = false,
  compact = false,
}: {
  option: DecisionOption;
  /** Zero based position in the rendered list; the digit shown is position + 1. */
  position: number;
  /** Whether the digit keys are live on this surface (renders the number as a key cap). */
  keys?: boolean;
  onPick?: () => void;
  tone?: OptionTone;
  /** Replaces the number badge (a checkbox on a multi). */
  leading?: ReactNode;
  /** Controls at the row's end (a rank's arrows). */
  trailing?: ReactNode;
  /** Small marks after the label: recommended, the agent's default. */
  tags?: ReactNode;
  /** Why this row cannot be picked here; it renders disabled with the reason. */
  held?: string;
  /** Picking this row asks for a passkey first. */
  gated?: boolean;
  /** This row was picked and its passkey check is running. */
  confirming?: boolean;
  compact?: boolean;
}) {
  // An asker's "(Recommended)" is a mark, not part of the option's name: it
  // becomes the Suggested tag at the row's end.
  const suggested = SUGGESTED_MARK.test(option.label);
  const label = option.label.replace(SUGGESTED_MARK, "");
  const border =
    tone === "picked"
      ? "border-sol-green/50 bg-sol-green/5"
      : tone === "primary"
        ? "border-sol-yellow/50"
        : "border-sol-border/70";
  const hover = held
    ? "opacity-60 cursor-not-allowed"
    : onPick
      ? tone === "picked"
        ? "hover:bg-sol-green/10"
        : tone === "primary"
          ? "hover:bg-sol-yellow/10 hover:border-sol-yellow"
          : "hover:bg-sol-card hover:border-sol-text-dim"
      : "";
  const pad = compact ? "px-3 py-2" : "px-4 py-3";
  const number = position < 9 ? String(position + 1) : "·";
  const badge = leading ?? (
    keys ? (
      <KeyCap size={compact ? "xs" : "sm"}>{number}</KeyCap>
    ) : (
      <span className={`flex items-center justify-center rounded-full border font-mono text-sol-text-dim ${compact ? "w-5 h-5 text-meta" : "w-6 h-6 text-meta"} ${tone === "picked" ? "border-sol-green text-sol-green" : "border-sol-border"}`}>
        {number}
      </span>
    )
  );
  const extras = (option.cost || option.risk || option.evidence?.length) ? (
    <div className={`mt-1.5 flex flex-wrap gap-x-4 gap-y-1 ${compact ? "text-meta" : "text-[12px]"}`}>
      {option.cost && <span><span className="text-sol-text-dim">cost </span><span className="text-sol-text">{option.cost}</span></span>}
      {option.risk && <span><span className="text-sol-text-dim">risk </span><span className="text-sol-orange">{option.risk}</span></span>}
      {option.evidence?.map((e, k) => (
        <a key={k} href={e.url} target="_blank" rel="noreferrer" onClick={(ev) => ev.stopPropagation()} className="inline-flex items-center gap-1 text-sol-blue hover:underline">
          {e.label}<ExternalLink className="w-3 h-3" />
        </a>
      ))}
    </div>
  ) : null;

  const body = (
    <>
      <span className={`shrink-0 ${compact ? "mt-[3px]" : "mt-[2px]"}`}>{badge}</span>
      <span className="min-w-0 flex-1 text-left [overflow-wrap:anywhere]">
        <span className="flex items-center gap-2 flex-wrap">
          <span className={`${compact ? "text-[13px]" : "text-[15px]"} leading-snug text-sol-text`}>{label}</span>
          {tags}
        </span>
        {option.description && (
          <span className={`block mt-0.5 leading-snug text-sol-text-muted ${compact ? "text-[12px]" : "text-sm"}`}>{option.description}</span>
        )}
        {option.body_md && (
          <span className={`block mt-1.5 text-sol-text-muted decision-option-body ${compact ? "text-[12px]" : "text-sm"}`}><MarkdownRenderer content={option.body_md} /></span>
        )}
        {extras}
      </span>
      {held && <span data-held className="shrink-0 self-center inline-flex items-center gap-1 text-meta font-medium text-sol-text-dim"><Lock className="w-3 h-3" />{held}</span>}
      {confirming && !held && <span data-confirming-mark className="shrink-0 self-center inline-flex items-center gap-1 text-meta font-medium text-sol-text-muted"><Fingerprint className="w-3.5 h-3.5 animate-pulse" />Confirming with a passkey</span>}
      {gated && !held && !confirming && <Fingerprint data-gated aria-label="Asks for a passkey" className="shrink-0 self-center w-3.5 h-3.5 text-sol-text-dim" />}
      {suggested && <span data-cc-suggested className="shrink-0 self-center text-meta font-medium text-sol-text-dim">Suggested</span>}
      {trailing && <span className="shrink-0 flex items-center gap-0.5 self-center">{trailing}</span>}
    </>
  );
  const cls = `decision-option w-full flex items-start gap-3 rounded-lg border transition-colors ${pad} ${border} ${hover}`;
  return held ? (
    <button type="button" disabled title={held} className={cls} data-option={position} data-suggested={suggested ? "" : undefined}>{body}</button>
  ) : onPick ? (
    <button type="button" onClick={onPick} title={gated ? "Confirm with a passkey" : undefined} className={cls} data-option={position} data-suggested={suggested ? "" : undefined} aria-busy={confirming || undefined} data-confirming={confirming ? "" : undefined}>{body}</button>
  ) : (
    <div className={cls} data-option={position} data-suggested={suggested ? "" : undefined}>{body}</div>
  );
}

// The options as one column of rows. `tone` and `tags` are per position so a
// single can mark its primary, a multi its picks, a recorded answer its
// chosen. Compact rows are the queue card's; full rows the document page's.
export function DecisionOptionList({
  options,
  keys = false,
  onPick,
  tone,
  tags,
  leading,
  trailing,
  held,
  gated,
  confirming,
  compact = false,
}: {
  options: DecisionOption[];
  keys?: boolean;
  onPick?: (position: number) => void;
  tone?: (position: number) => OptionTone;
  tags?: (position: number) => ReactNode;
  leading?: (position: number) => ReactNode;
  trailing?: (position: number) => ReactNode;
  held?: (position: number) => string | undefined;
  gated?: (position: number) => boolean;
  /** The position whose passkey check is running, if any. */
  confirming?: number | null;
  compact?: boolean;
}) {
  return (
    <div className={compact ? "space-y-1.5" : "space-y-2"} data-option-list>
      {options.map((o, n) => (
        <DecisionOptionRow
          key={n}
          option={o}
          position={n}
          keys={keys}
          onPick={onPick ? () => onPick(n) : undefined}
          tone={tone?.(n)}
          tags={tags?.(n)}
          leading={leading?.(n)}
          trailing={trailing?.(n)}
          held={held?.(n)}
          gated={gated?.(n)}
          confirming={confirming === n}
          compact={compact}
        />
      ))}
    </div>
  );
}

// The open-ended answer, drawn as a row the size of an option so it reads as
// one of the choices: every decision a person can answer offers it, whatever
// the options are, because the options an agent wrote never cover everything
// the person may want to say. `keys` shows the t key that opens it.
export function OpenAnswerRow({ onOpen, keys = false, compact = false }: { onOpen: () => void; keys?: boolean; compact?: boolean }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      data-open-answer
      className={`decision-option w-full flex items-start gap-3 rounded-lg border border-dashed border-sol-text-dim/60 transition-colors hover:bg-sol-card hover:border-sol-text-dim ${compact ? "px-3 py-2" : "px-4 py-3"}`}
    >
      <span className={`shrink-0 ${compact ? "mt-[3px]" : "mt-[2px]"}`}>
        {keys ? <KeyCap size={compact ? "xs" : "sm"}>t</KeyCap> : (
          <span className={`flex items-center justify-center rounded-full border border-sol-border text-sol-text-dim ${compact ? "w-5 h-5" : "w-6 h-6"}`}><PenLine className="w-3 h-3" /></span>
        )}
      </span>
      <span className="min-w-0 flex-1 text-left">
        <span className={`block ${compact ? "text-[13px]" : "text-[15px]"} leading-snug text-sol-text`}>Something else</span>
        <span className={`block mt-0.5 leading-snug text-sol-text-muted ${compact ? "text-[12px]" : "text-sm"}`}>Write your own answer; it goes to the agent as a message</span>
      </span>
    </button>
  );
}

/** The open answer's box: the person's words, return sends, esc closes. With `keys`, the surface's window listener owns those keys. */
export function OpenAnswerBox({ boxRef, value, onChange, onSend, onCancel, keys = false, rows = 3, className = "mt-3" }: {
  boxRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (text: string) => void;
  onSend: () => void;
  onCancel: () => void;
  keys?: boolean;
  rows?: number;
  className?: string;
}) {
  return (
    <div className={className} data-open-answer-box>
      <textarea
        ref={boxRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={rows}
        placeholder="Answer in your own words; this goes to the agent as a message."
        className="w-full bg-sol-card border border-sol-border rounded px-2 py-1.5 text-sm text-sol-text placeholder:text-sol-text-dim focus:outline-none focus:border-sol-blue/50"
        onKeyDown={(e) => {
          if (keys) return;
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSend(); }
          if (e.key === "Escape") onCancel();
        }}
      />
      <div className="flex items-center gap-2 mt-1 text-meta text-sol-text-dim">
        <button onClick={onSend} disabled={!value.trim()} className="flex items-center gap-1 hover:text-sol-text disabled:opacity-40"><KeyCap size="xs">return</KeyCap><span>send</span></button>
        <button onClick={onCancel} className="flex items-center gap-1 hover:text-sol-text"><KeyCap size="xs">esc</KeyCap><span>cancel</span></button>
      </div>
    </div>
  );
}
