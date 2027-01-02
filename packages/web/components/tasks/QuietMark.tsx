import type { ComponentType } from "react";
import { ShortcutTooltip } from "../ShortcutTooltip";

/**
 * A mark that says nothing at rest: a small icon in the tone of the meta beside it, its words and its reason on hover, and
 * the same words for a screen reader. Drawn only where something differs from the usual.
 */
export function QuietMark({ icon: Icon, words, why, className = "" }: {
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  words: string;
  why?: string;
  className?: string;
}) {
  return (
    <ShortcutTooltip label={words} hint={why} side="top">
      <span role="img" tabIndex={0} aria-label={why ? `${words}. ${why}` : words} className={`inline-flex flex-shrink-0 items-center text-sol-text-dim hover:text-sol-text-muted ${className}`}>
        <Icon className="h-3 w-3" aria-hidden />
      </span>
    </ShortcutTooltip>
  );
}
