"use client";

import { triggerPinLabel } from "@codecast/shared/contracts/triggerAgent";
import { TriggerPinPicker } from "../../components/triggers/TriggerPinPicker";
import { SelectBox } from "../../components/ui/select-box";
import { useT } from "../../hooks/useI18n";
import { useTriggerPinChoices } from "../../hooks/useTriggerPinChoices";
import { pinOfferCount, pinProfileKind, triggerAgentOptions, type RunWhere } from "../../lib/triggerPicks";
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

/** Who pays for the runs, and only when there is something to say. The viewer's own trigger offers the machine's login, an
 *  account or a profile in one control, once the agent offers two ways to pay (`pinOfferCount`), or the trigger already
 *  holds a pin (also one no machine reports now), or the save takes a pin off (`dropped`: the change of agent takes off the
 *  pin the new one cannot hold). Another person's shows only that it is pinned (`hidden`). A trigger that runs in a session
 *  (`session`) uses that session's account, which is the usual and says nothing. An agent that takes no pin has no row.
 *  `where` says where the run may start, so a machine is named only when the run can land there. */
export function RunsOnRow({ agent, session, takesPin, pin, held, hidden, dropped, locked, where, onPick }: {
  agent: string;
  session: boolean;
  takesPin: boolean;
  pin: TriggerPin;
  held: TriggerPin;
  hidden: boolean;
  dropped?: string;
  locked: boolean;
  where: RunWhere;
  onPick: (pin: TriggerPin) => void;
}) {
  const t = useT();
  const choices = useTriggerPinChoices(held, where);
  const kind = pinProfileKind(agent);
  const text = hidden ? t("Pinned by its owner") : dropped && !takesPin ? dropped : undefined;
  if (!text) {
    if (locked || !takesPin || session) return null;
    const choosable = !!kind && pinOfferCount(choices, kind) >= 2;
    if (!choosable && !dropped && !triggerPinLabel(held) && !triggerPinLabel(pin)) return null;
  }
  return (
    <FormRow label={t("Runs on")}>
      {text ? <span className="min-w-0 break-words py-2 text-meta text-sol-text-dim">{text}</span> : <TriggerPinPicker agent={agent} value={pin} choices={choices} onChange={onPick} />}
      {!text && dropped && <span className="min-w-0 text-meta text-sol-text-dim">{dropped}</span>}
    </FormRow>
  );
}
