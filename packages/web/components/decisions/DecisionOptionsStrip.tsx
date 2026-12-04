import { ChevronDown } from "lucide-react";
import { KeyCap } from "../KeyboardShortcutsHelp";

/** The decision sheet's foot while its options sit below the reasoning: it
 *  names every option with its key, and a click jumps to them. */
export function DecisionOptionsStrip({ options, onJump }: { options: readonly { label: string }[]; onJump: () => void }) {
  return (
    <button
      onClick={onJump}
      className="shrink-0 w-full border-t border-sol-border bg-sol-bg hover:bg-sol-card transition-colors"
      title="The options are below the reasoning: jump to them"
      data-decision-options-strip
    >
      {/* Each answer reads whole: a long one wraps in its column, and in a narrow pane they stack. */}
      <div className="decision-sheet-col mx-auto w-full px-6 py-2 flex items-start gap-x-4 gap-y-1.5 min-w-0 text-left text-meta leading-snug text-sol-text-muted">
        <ChevronDown className="w-3.5 h-3.5 mt-px shrink-0 text-sol-text-dim" />
        <span className="flex flex-1 flex-wrap gap-x-4 gap-y-1.5 min-w-0">
          {options.map((o, n) => (
            <span key={n} className="flex-[1_1_12rem] min-w-0 flex items-start gap-1.5">
              {n < 9 && <KeyCap size="xs">{String(n + 1)}</KeyCap>}
              <span className="min-w-0 [overflow-wrap:anywhere]">{o.label.replace(" (Recommended)", "")}</span>
            </span>
          ))}
        </span>
      </div>
    </button>
  );
}
