"use client";

import { triggerPinLabel } from "@codecast/shared/contracts/triggerAgent";
import { TriggerPinPicker } from "../../components/triggers/TriggerPinPicker";
import { SelectBox } from "../../components/ui/select-box";
import { useT } from "../../hooks/useI18n";
import { triggerAgentOptions } from "../../lib/triggerPicks";
import type { TriggerPin } from "./triggerFormCheck";

// A labeled row on a hairline: label in a fixed column, the control bare
// beside it. The rule under each row is the control's line; it turns cyan
// while the row holds focus. Same grammar as the settings kit's rows.
// Module scope on purpose: declared inside TriggerForm it was a new component
// type each render, so every field remounted and lost focus.
export function FormRow({ label, children, className = "" }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`flex items-start gap-4 border-b border-sol-border/40 focus-within:border-sol-cyan/70 transition-colors ${className}`}>
      <span className="w-[4.75rem] flex-shrink-0 whitespace-nowrap pt-2 select-none text-mark uppercase tracking-widest text-sol-text-dim">{label}</span>
      <div className="flex-1 min-w-0 flex flex-wrap items-center gap-x-4 gap-y-1">{children}</div>
    </div>
  );
}

/** The agent definition the runs start as, and what it holds them to. */
export function RunsAsRow({ name, limits }: { name: string; limits: string[] }) {
  const t = useT();
  return (
    <FormRow label={t("Runs as")}>
      <span className="py-2 text-meta font-mono text-sol-text-muted">{name}</span>
      {limits.map((l) => <span key={l} className="py-2 text-meta text-sol-text-dim break-words">{l}</span>)}
    </FormRow>
  );
}

/** Which agent runs the trigger: every agent a trigger can run, in the new-session picker's order and names. `children`
 *  sit beside it (the read-only box). */
export function AgentRow({ agent, locked, lockedTitle, onChange, children }: { agent: string; locked: boolean; lockedTitle: string; onChange: (agent: string) => void; children?: React.ReactNode }) {
  const t = useT();
  const options = triggerAgentOptions();
  return (
    <FormRow label={t("Agent")}>
      <SelectBox variant="bare" aria-label={t("Agent")} value={agent} disabled={locked} title={locked ? lockedTitle : undefined} onChange={(e) => onChange(e.target.value)} className="py-2 disabled:cursor-not-allowed disabled:opacity-60">
        {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        {!options.some((o) => o.id === agent) && <option value={agent}>{agent}</option>}
      </SelectBox>
      {children}
    </FormRow>
  );
}

/** Who pays for the runs. The viewer's own trigger offers the machine's login, an account or a profile in one control.
 *  Another person's shows only that it is pinned (`hidden`). `dropped` is a pin the save takes off, because the picked
 *  agent takes none, or takes another kind. `none` is a copy that arrives with no pin, because the original's is its owner's. A trigger that runs
 *  in a session (`session`) uses that session's account. An agent that takes no pin has no row. */
export function RunsOnRow({ agent, session, takesPin, pin, held, hidden, none, dropped, locked, onPick }: {
  agent: string;
  session: boolean;
  takesPin: boolean;
  pin: TriggerPin;
  held: TriggerPin;
  hidden: boolean;
  none: boolean;
  dropped?: string;
  locked: boolean;
  onPick: (pin: TriggerPin) => void;
}) {
  const t = useT();
  const text = hidden ? t("Pinned by its owner") : dropped && !takesPin ? dropped : session ? t("Its session's own account") : undefined;
  if (!text && (locked || !takesPin)) return null;
  return (
    <FormRow label={t("Runs on")}>
      {text ? <span className="min-w-0 break-words py-2 text-meta text-sol-text-dim">{text}</span> : <TriggerPinPicker agent={agent} value={pin} held={held} onChange={onPick} />}
      {!text && dropped && <span className="min-w-0 text-meta text-sol-text-dim">{dropped}</span>}
      {!text && none && !triggerPinLabel(pin) && <span className="text-meta text-sol-text-dim">{t("no pin")}</span>}
    </FormRow>
  );
}
