// What the chip of a pull request this person's own machine watches says once the watching has stopped
// (docs/architecture/pull-requests.md S7, contracts watchedPr). Only what the person must mend wears a mark on the card:
// gh signed out on a machine, or no access to the repository. Its press leads to that machine's row in Settings, where the
// fix is. A rate limit and a machine that is off end by themselves, so the card says them on hover and the session's
// panel in a word or two. A pull request gh cannot find is said in the panel alone.
import Link from "next/link";
import { TriangleAlert } from "lucide-react";
import { watchFixHref, type WatchCard } from "@codecast/shared/contracts/watchedPr";
import { useT } from "../hooks/useI18n";
import type { WatchSay } from "../hooks/useWatchSay";
import { ShortcutTooltip } from "./ShortcutTooltip";

/** The mark, its own target beside the number: a press leads to the fix and never opens GitHub or the session behind the card. */
export function WatchMark({ watch, say }: { watch: WatchCard; say: WatchSay }) {
  const t = useT();
  const words = t(say.words);
  return (
    <ShortcutTooltip label={words} side="top">
      <Link
        href={watchFixHref(watch.device_id)}
        data-watch-mark={watch.problem}
        aria-label={t("{words}. Open this machine's settings", { words })}
        draggable={false}
        onClick={(e) => e.stopPropagation()}
        // The press area reaches past the glyph (a finger needs more than 12px) without making the chip any taller.
        className="relative inline-flex h-3 w-3 shrink-0 items-center justify-center text-sol-orange after:absolute after:-inset-1.5 after:content-['']"
      >
        <TriangleAlert aria-hidden className="h-3 w-3" />
      </Link>
    </ShortcutTooltip>
  );
}

/** The panel's words beside the chip: a word or two, dim, with the whole sentence on hover. Nothing while the machine is looking. */
export function WatchWords({ say, className = "" }: { say: WatchSay | null; className?: string }) {
  const t = useT();
  if (!say) return null;
  return (
    <ShortcutTooltip label={t(say.words)} side="top">
      <span data-watch-words={say.group} className={`shrink-0 text-meta text-sol-text-dim ${className}`}>{t(say.short)}</span>
    </ShortcutTooltip>
  );
}
