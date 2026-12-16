// /priorities emptied by a filter that asks what waits on the viewer
// (lib/priorityFilters emptyIsWin): a win, drawn as one. Nothing needs them
// anywhere is All clear; nothing here while some wait elsewhere is a smaller
// check with the way to those. The burst plays only on the press that cleared
// the last one (the page's `burst`), never on opening a page that was already
// clear, and once.
import type { CSSProperties } from "react";
import { Check, PartyPopper } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import { COARSE_TALL } from "../../lib/priorityList";
import { Button } from "../ui/button";
import "./priorities-cleared.css";

/** The confetti's pieces: where each flies (px) and its accent. */
const PIECES: ReadonlyArray<{ x: number; y: number; color: string }> = [
  { x: -64, y: -40, color: "bg-sol-green" }, { x: -42, y: -66, color: "bg-sol-yellow" }, { x: -12, y: -76, color: "bg-sol-cyan" },
  { x: 18, y: -74, color: "bg-sol-magenta" }, { x: 46, y: -62, color: "bg-sol-blue" }, { x: 66, y: -36, color: "bg-sol-orange" },
  { x: -70, y: -6, color: "bg-sol-violet" }, { x: 72, y: -4, color: "bg-sol-green" }, { x: -52, y: 26, color: "bg-sol-cyan" },
  { x: 54, y: 24, color: "bg-sol-yellow" }, { x: -24, y: 40, color: "bg-sol-magenta" }, { x: 26, y: 42, color: "bg-sol-blue" },
];

export function Cleared({ scope, elsewhere, working, burst, onElsewhere, onWorking }: {
  /** The one workspace the page shows, when it is narrowed to one; else null. */
  scope: string | null;
  /** The viewer's own priorities the filters hide that need them. */
  elsewhere: number;
  /** The priorities in this scope with work running. */
  working: number;
  /** The viewer just cleared the last one: celebrate. */
  burst: boolean;
  onElsewhere: () => void;
  onWorking: () => void;
}) {
  const t = useT();
  const all = elsewhere === 0;
  const Icon = all ? PartyPopper : Check;
  return (
    <div data-cleared={all ? "all" : "here"} className="flex flex-col items-center justify-center gap-3 px-6 py-12 text-center">
      <span className="relative flex size-12 items-center justify-center">
        <span data-cleared-burst={burst || undefined} className={burst ? "cleared-pop flex size-12 items-center justify-center rounded-full bg-sol-green/15 text-sol-green" : "flex size-12 items-center justify-center rounded-full bg-sol-green/15 text-sol-green"}>
          <Icon className="size-6" strokeWidth={all ? 2 : 3} aria-hidden />
        </span>
        {burst && all && PIECES.map((p, i) => (
          <span
            key={i}
            aria-hidden
            className={`cleared-piece pointer-events-none absolute left-1/2 top-1/2 size-1.5 rounded-[1px] ${p.color}`}
            style={{ "--dx": `${p.x}px`, "--dy": `${p.y}px`, animationDelay: `${(i % 4) * 30}ms` } as CSSProperties}
          />
        ))}
      </span>
      <div>
        <p className={all ? "text-title font-semibold text-sol-text" : "text-body font-medium text-sol-text"}>
          {all ? t("All clear") : scope ? t("{scope} is clear", { scope }) : t("Clear here")}
        </p>
        <p className="mt-0.5 text-meta text-sol-text-muted">
          {all && working > 0 ? t("Nothing needs you · {count} working", { count: working }) : t("Nothing needs you")}
        </p>
      </div>
      {all ? (
        working > 0 && (
          <Button type="button" size="sm" variant="secondary" data-cleared-working onClick={onWorking} className={COARSE_TALL}>
            {t("See what's working")}
          </Button>
        )
      ) : (
        <Button type="button" size="sm" variant="primary" data-cleared-elsewhere onClick={onElsewhere} className={COARSE_TALL}>
          {t("{count, plural, one {# needs you elsewhere} other {# need you elsewhere}}", { count: elsewhere })}
        </Button>
      )}
    </div>
  );
}
