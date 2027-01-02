import { useRef, useState } from "react";
import Link from "next/link";
import { Check, ChevronDown } from "lucide-react";
import { useT } from "../../hooks/useI18n";

type Choice = "paused" | "work" | "everything";

export type ShepherdWakeLimits = { owner_unlinked?: true; mine?: boolean; paused?: true };

// Why reviewers can comment and the shepherd stays quiet: its owner has no linked GitHub account, so the session's own
// words cannot be told from anyone else's, and only teammates with a linked one wake it (convex lib/prWakeAuthor).
const LIMIT_WHY = "Only teammates with a linked GitHub account wake this session.";

// What wakes the shepherd, in three states: nothing, what needs work, every
// change. Only a choice that differs from the default (what needs work) is a
// word on the header: the menu's own words are the short ones, the hover says it whole.
const CHOICES: { value: Choice; item: string; hover: string }[] = [
  { value: "paused", item: "Paused", hover: "Paused" },
  { value: "work", item: "What needs work", hover: "Wakes on what needs work" },
  { value: "everything", item: "Everything", hover: "Wakes on everything" },
];

/**
 * The three states of one pull request's shepherd, as a quiet chevron beside
 * the session. The default says nothing; "Everything" and "Paused" are the only
 * words, and they open the same menu. When the shepherd's owner has no linked
 * GitHub account the menu says why other reviewers cannot wake it: the owner
 * gets the way to end it as one item, anyone else the reason on the button's
 * hover. `awake` and `wakes` as the
 * row holds them (no `wakes` is "work"), and `paused` when a person paused its
 * trigger, which leaves the row enabled. Two facts then: the word beside the
 * session says Paused, and the menu's check stays on the saved choice, which a
 * pick there changes without resuming (Resume is its own press); "Paused" in
 * the menu is then a real choice, and turns the shepherd off. When the row itself
 * is off the check is on Paused. The list opens in place and closes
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
  limits,
  onChange,
}: {
  awake: boolean;
  paused?: boolean;
  wakes?: "work" | "everything" | null;
  limits?: ShepherdWakeLimits | null;
  onChange: (enabled: boolean, wakes?: "work" | "everything") => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const items = useRef<Array<HTMLElement | null>>([]);
  const saved: Choice = wakes === "everything" ? "everything" : "work";
  // What the menu checks: the saved choice, unless the row itself is off.
  const value: Choice = awake ? saved : "paused";
  // What the word beside the session says: a paused trigger reads Paused whatever is saved.
  const shown: Choice = awake && !paused ? saved : "paused";
  const checked = CHOICES.findIndex((c) => c.value === value);
  const shownAt = CHOICES.findIndex((c) => c.value === shown);
  const word = shown === "work" ? null : t(CHOICES[shownAt].item);
  const limited = awake && limits?.owner_unlinked === true;
  // A screen reader and a hover get both facts of a paused trigger: it is paused, and what it wakes on once resumed.
  const kept = awake && paused ? t(CHOICES[checked].hover) : null;
  const says = kept ? `${t("Paused")}\n${kept}` : t(CHOICES[shownAt].hover);
  // For the owner the limit is an item of the menu; for anyone else it is all the hover has to say.
  const hover = limited && !limits?.mine ? `${says}\n${t(LIMIT_WHY)} ${t("Other reviewers will once its owner links GitHub.")}` : says;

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
  const count = CHOICES.length + (limited && limits?.mine ? 1 : 0);
  const move = (to: number) => items.current[(to + count) % count]?.focus();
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
    else if (key === "End") move(count - 1);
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
        data-shepherd-wakes={shown}
        data-shepherd-checked={value}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={word ? `${t("What wakes the shepherd")}: ${word}${kept ? `, ${kept}` : ""}` : t("What wakes the shepherd")}
        title={hover}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => (open ? close() : setOpen(true))}
        className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-full py-0.5 transition-colors ${word ? "px-2" : "px-1"} ${
          shown === "everything" ? "bg-sol-green/10 text-sol-green hover:bg-sol-green/20" : word ? "bg-sol-bg-alt text-sol-text-dim hover:text-sol-text" : "text-sol-text-dim hover:bg-sol-bg-highlight hover:text-sol-text"
        }`}
      >
        {word && <span className="truncate">{word}</span>}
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
          {limited && limits?.mine && (
            <Link
              ref={(el) => { items.current[CHOICES.length] = el; }}
              href="/settings/accounts"
              role="menuitem"
              tabIndex={-1}
              title={`${t(LIMIT_WHY)} ${t("Other reviewers will once you link GitHub.")}`}
              className="mt-1 flex w-full items-center gap-2 rounded border-t border-sol-border/50 px-2 py-1 pl-7 text-left text-meta text-sol-yellow hover:bg-sol-bg-highlight focus-visible:bg-sol-bg-highlight focus-visible:outline-none"
            >
              <span className="truncate">{t("Link GitHub")}</span>
            </Link>
          )}
        </div>
      )}
    </span>
  );
}
