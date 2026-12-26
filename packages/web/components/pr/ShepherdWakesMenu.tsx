import { useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { useT } from "../../hooks/useI18n";

type Choice = "paused" | "work" | "everything";

// What wakes the shepherd, in three states: nothing, what needs work, every
// change. The closed pill says it whole; the open list keeps the short words.
const CHOICES: { value: Choice; item: string; pill: string }[] = [
  { value: "paused", item: "Paused", pill: "Paused" },
  { value: "work", item: "What needs work", pill: "Wakes on what needs work" },
  { value: "everything", item: "Everything", pill: "Wakes on everything" },
];

/**
 * The three states of one pull request's shepherd: `awake` and `wakes` as the
 * row holds them (no `wakes` is "work"), and `paused` when a person paused its
 * trigger, which leaves the row enabled: that reads Paused as well, and picking a choice there changes it without resuming. The list opens in place and closes
 * when focus leaves it. It listens on its own element only and portals nowhere,
 * so the product film's PR header, which sits inside a sandbox that lets
 * nothing reach the document, can draw it. It opens upward over the strip it
 * sits in: the tab bar under the header band is sticky and paints over
 * anything that hangs out of the band's bottom.
 *
 * Focus is the whole of its keyboard and outside-click handling. Opening puts
 * focus on the checked item (it mounts with autoFocus), so arrows, Home and End move among the items and
 * a click anywhere else takes focus away and closes it (Safari never focuses a
 * clicked button, so nothing would otherwise leave it). A press on the button
 * or the list does not move focus by itself, or that same leaving would close
 * the list before its click lands. Choosing and Escape give focus back to the
 * button.
 */
export function ShepherdWakesMenu({
  awake,
  paused = false,
  wakes,
  onChange,
}: {
  awake: boolean;
  paused?: boolean;
  wakes?: "work" | "everything" | null;
  onChange: (enabled: boolean, wakes?: "work" | "everything") => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const items = useRef<Array<HTMLButtonElement | null>>([]);
  const value: Choice = !awake || paused ? "paused" : wakes === "everything" ? "everything" : "work";
  const checked = CHOICES.findIndex((c) => c.value === value);
  const label = t(CHOICES[checked].pill);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  const choose = (next: Choice) => {
    close();
    if (next === value) return;
    if (next === "paused") onChange(false);
    else onChange(true, next);
  };
  const move = (to: number) => items.current[(to + CHOICES.length) % CHOICES.length]?.focus();
  const onKeys = (e: React.KeyboardEvent) => {
    const at = items.current.findIndex((el) => el === document.activeElement);
    const key = e.key;
    if (key === "Escape") { if (open) { e.stopPropagation(); close(); } return; }
    if (!open) {
      if (key === "ArrowDown" || key === "ArrowUp") { e.preventDefault(); setOpen(true); }
      return;
    }
    if (key === "ArrowDown") move(at + 1);
    else if (key === "ArrowUp") move(at < 0 ? checked : at - 1);
    else if (key === "Home") move(0);
    else if (key === "End") move(CHOICES.length - 1);
    else return;
    e.preventDefault();
  };
  return (
    <span
      className="relative inline-flex min-w-0 max-w-full"
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false); }}
      onKeyDown={onKeys}
    >
      <button
        ref={button}
        type="button"
        data-shepherd-wakes={value}
        aria-haspopup="menu"
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => (open ? close() : setOpen(true))}
        className={`inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full px-2 py-0.5 transition-colors ${
          value !== "paused" ? "bg-sol-green/10 text-sol-green hover:bg-sol-green/20" : "bg-sol-bg-alt text-sol-text-dim hover:text-sol-text"
        }`}
      >
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${value !== "paused" ? "bg-sol-green" : "bg-sol-text-dim"}`} />
        <span className="truncate">{label}</span>
        <ChevronDown aria-hidden className="h-3 w-3 shrink-0 opacity-70" />
      </button>
      {open && (
        <div
          role="menu"
          onMouseDown={(e) => e.preventDefault()}
          className="absolute right-0 bottom-full z-30 mb-1 min-w-[10.5rem] rounded-md border border-sol-border bg-sol-bg p-1 shadow-lg"
        >
          {CHOICES.map((c, i) => (
            <button
              key={c.value}
              ref={(el) => { items.current[i] = el; }}
              type="button"
              role="menuitemradio"
              aria-checked={c.value === value}
              tabIndex={-1}
              autoFocus={c.value === value}
              onClick={() => choose(c.value)}
              className="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-meta text-sol-text hover:bg-sol-bg-highlight focus-visible:bg-sol-bg-highlight focus-visible:outline-none"
            >
              <span className="inline-flex h-3 w-3 shrink-0 items-center justify-center">
                {c.value === value && <Check aria-hidden className="h-3 w-3" />}
              </span>
              <span className="truncate">{t(c.item)}</span>
            </button>
          ))}
        </div>
      )}
    </span>
  );
}
