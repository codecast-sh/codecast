"use client";

import { X } from "lucide-react";
import { useT } from "../../hooks/useI18n";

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

/** Who pays for the runs. `label` is the pin the trigger carries ("account work"), which only its owner reads;
 *  `hidden` is a pin that exists and is not the viewer's to read; `none` is a copy that arrives with no pin. The control
 *  beside the name takes it off, and the save carries that with the rest. A picker for another account or a profile
 *  goes in this row, beside the name. */
export function RunsOnRow({ label, hidden, none, removed, locked, onToggle }: {
  label?: string;
  hidden?: boolean;
  none?: boolean;
  removed: boolean;
  locked: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  if (!label && !hidden && !none) return null;
  return (
    <FormRow label={t("Runs on")}>
      {label ? (
        <>
          <span className={`py-2 text-meta font-mono ${removed ? "text-sol-text-dim line-through" : "text-sol-text-muted"}`}>{label}</span>
          {!locked && (
            <button
              type="button"
              onClick={onToggle}
              aria-pressed={removed}
              aria-label={removed ? t("Keep the pin") : t("Remove the pin")}
              title={removed ? t("Keep the pin") : t("Remove the pin")}
              className="inline-flex items-center gap-1 py-1 text-meta text-sol-text-dim hover:text-sol-text transition-colors"
            >
              {removed ? t("Keep") : <X className="w-3 h-3" />}
            </button>
          )}
        </>
      ) : (
        <span className="py-2 text-meta text-sol-text-dim font-mono">{hidden ? t("Pinned by its owner") : t("no pin")}</span>
      )}
    </FormRow>
  );
}
