import { useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { useT } from "../../hooks/useI18n";

type Choice = "paused" | "work" | "everything";

// What wakes the shepherd, in three states: nothing, what needs work, every
// change. The trigger wears the state, so it reads without opening.
const CHOICES: { value: Choice; label: string }[] = [
  { value: "paused", label: "Paused" },
  { value: "work", label: "What needs work" },
  { value: "everything", label: "Everything" },
];

/**
 * The three states of one pull request's shepherd: `awake` and `wakes` as the
 * row holds them (no `wakes` is "work"). The list opens in place and closes
 * when focus leaves it. It listens on its own element only and portals nowhere,
 * so the product film's PR header, which sits inside a sandbox that lets
 * nothing reach the document, can draw it. It opens upward over the strip it
 * sits in: the tab bar under the header band is sticky and paints over
 * anything that hangs out of the band's bottom.
 */
export function ShepherdWakesMenu({
  awake,
  wakes,
  onChange,
}: {
  awake: boolean;
  wakes?: "work" | "everything" | null;
  onChange: (enabled: boolean, wakes?: "work" | "everything") => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const value: Choice = !awake ? "paused" : wakes === "everything" ? "everything" : "work";
  const label = t(CHOICES.find((c) => c.value === value)!.label);
  const choose = (next: Choice) => {
    setOpen(false);
    if (next === value) return;
    if (next === "paused") onChange(false);
    else onChange(true, next);
  };
  return (
    <span
      className="relative inline-flex min-w-0 max-w-full"
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false); }}
      onKeyDown={(e) => { if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); } }}
    >
      <button
        type="button"
        data-shepherd-wakes={value}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("Wakes the session on: {what}", { what: label })}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full px-2 py-0.5 transition-colors ${
          awake ? "bg-sol-green/10 text-sol-green hover:bg-sol-green/20" : "bg-sol-bg-alt text-sol-text-dim hover:text-sol-text"
        }`}
      >
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${awake ? "bg-sol-green" : "bg-sol-text-dim"}`} />
        <span className="truncate">{label}</span>
        <ChevronDown aria-hidden className="h-3 w-3 shrink-0 opacity-70" />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 bottom-full z-30 mb-1 min-w-[10.5rem] rounded-md border border-sol-border bg-sol-bg p-1 shadow-lg">
          {CHOICES.map((c) => (
            <button
              key={c.value}
              type="button"
              role="menuitemradio"
              aria-checked={c.value === value}
              onClick={() => choose(c.value)}
              className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-meta text-sol-text hover:bg-sol-bg-highlight"
            >
              <span className="inline-flex h-3 w-3 shrink-0 items-center justify-center">
                {c.value === value && <Check aria-hidden className="h-3 w-3" />}
              </span>
              <span className="truncate">{t(c.label)}</span>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
