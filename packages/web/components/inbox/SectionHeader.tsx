import type { CSSProperties, ReactNode } from "react";
import type { WorkState } from "@codecast/shared/contracts";
import { ORG_STATE_META } from "../org/orgMeta";
import { useIsModernStyle } from "../../hooks/useVisualStyle";
import { useT } from "../../hooks/useI18n";
import { ModernSectionHeader } from "./ModernSectionHeader";

// The states a group header tallies: the two a person acts on or watches.
const HEADER_STATES: WorkState[] = ["needs_input", "working"];

// The collapsible caption over an inbox section: its name, its count and the
// chevron. The color rides on the header element itself so simple view can
// tint the divider rule with currentColor; children set their own. It sticks
// to the top of the list while its section scrolls under it, so the reader
// always knows which section they are in; every style must keep it opaque.
//
// `label` is shown as it is given. It is often a name a person typed (a
// project, a device, a role), so it never goes through t(): a name that read
// like a sentence would be translated, and a `{word}` in it would render
// empty. A fixed heading (Needs You, Stashed) is translated where it is
// written, before it is passed in.
export function SectionHeader({
  label,
  count,
  color,
  sectionKey,
  collapsed,
  monoLabel,
  landedColor,
  onToggle,
  action,
  inRow = false,
  icon,
  states,
  facts,
  nameLabel,
  hideCount,
}: {
  label: string;
  count: number;
  /** A text color class (e.g. "text-sol-magenta"). */
  color: string;
  /** The section's collapse key, also its data-inbox-section. */
  sectionKey: string;
  collapsed: boolean;
  /** A monospace, normal-case, truncating label instead of the uppercased
   *  caption, for long mixed-case identifiers like a plan heading. */
  monoLabel?: boolean;
  /** A row just moved into this collapsed section: wash the header in its color. */
  landedColor?: string;
  onToggle?: () => void;
  /** One text action beside the caption ("Try again" on Couldn't finish).
   *  The header is then a row holding the toggle and the action, since a
   *  button cannot hold another. */
  action?: ReactNode;
  /** Drawn inside an action row, which does the sticking. */
  inRow?: boolean;
  /** Drawn before the label (a role's face in "By reports"). */
  icon?: ReactNode;
  /** Work-state tallies over the group's rows, nested ones included. */
  states?: Partial<Record<WorkState, number>>;
  /** A group's own facts after its count (a plan's wait and tasks). */
  facts?: ReactNode;
  /** The label is a thing's name (a plan's title): normal case, the body face. */
  nameLabel?: boolean;
  /** The header shows no count (the group's cards already say it). */
  hideCount?: boolean;
}) {
  // Modern draws one quiet header for every section (ModernSectionHeader).
  const t = useT();
  const modern = useIsModernStyle();
  if (modern && !inRow) {
    return <ModernSectionHeader label={label} count={count} color={color} sectionKey={sectionKey} collapsed={collapsed} monoLabel={monoLabel} landedColor={landedColor} onToggle={onToggle} action={action} icon={icon} states={states} facts={facts} nameLabel={nameLabel} hideCount={hideCount} />;
  }
  if (action) {
    return (
      <div data-sv-sec-row className={`sticky top-0 z-10 flex items-center bg-sol-bg ${color}`}>
        <SectionHeader label={label} count={count} color={color} sectionKey={sectionKey} collapsed={collapsed} monoLabel={monoLabel} landedColor={landedColor} onToggle={onToggle} inRow icon={icon} states={states} facts={facts} nameLabel={nameLabel} hideCount={hideCount} />
        <span className="shrink-0 pr-3 border-b border-sol-border/30 self-stretch flex items-center" data-sv-sec-action>{action}</span>
      </div>
    );
  }
  return (
    <button
      data-sv-sec
      data-inbox-section={sectionKey}
      data-inbox-section-count={count}
      onClick={onToggle}
      className={`${inRow ? "flex-1 min-w-0" : "sticky top-0 z-10 w-full"} px-3 py-1.5 bg-sol-bg border-b border-sol-border/30 flex items-center justify-between gap-2 ${color}`}
      style={landedColor ? ({ "--hold-dest": landedColor } as CSSProperties) : undefined}
    >
      {landedColor && <span key={landedColor} aria-hidden className="absolute inset-0 pointer-events-none animate-inbox-landed" />}
      {monoLabel || nameLabel ? (
        <span className={`text-meta font-semibold flex items-center gap-1.5 min-w-0 ${nameLabel ? "text-sol-text" : color}`}>
          {icon}
          <span className={`truncate ${nameLabel ? "text-sm font-medium" : "font-mono"}`}>{label}</span>
          {!hideCount && <span className="opacity-70 shrink-0">({count})</span>}
          {facts}
        </span>
      ) : (
        <span className={`text-mark font-semibold uppercase tracking-wider ${color}`}>
          {label} ({count})
        </span>
      )}
      {states && (
        <span className="ml-auto flex items-center gap-2 shrink-0 font-mono text-meta tabular-nums">
          {HEADER_STATES.map((k) => (states[k] ?? 0) > 0 && (
            <span key={k} title={`${states[k]} ${t(ORG_STATE_META[k].label)}`} className="flex items-center gap-1" style={{ color: ORG_STATE_META[k].color }}>
              <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ background: ORG_STATE_META[k].color }} />
              {states[k]}
            </span>
          ))}
        </span>
      )}
      <svg className={`w-3 h-3 transition-transform ${color} ${collapsed ? "" : "rotate-180"}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
      </svg>
    </button>
  );
}
