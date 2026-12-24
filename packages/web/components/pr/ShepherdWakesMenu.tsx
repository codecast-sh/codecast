import { ChevronDown } from "lucide-react";
import { useT } from "../../hooks/useI18n";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";

type Choice = "paused" | "work" | "everything";

// What wakes the shepherd, in three states: nothing, what needs work, every
// change. The trigger wears the state, so it reads without opening.
const CHOICES: { value: Choice; label: string }[] = [
  { value: "paused", label: "Paused" },
  { value: "work", label: "What needs work" },
  { value: "everything", label: "Everything" },
];

/** The three states of one pull request's shepherd: `awake` and `wakes` as the row holds them (no `wakes` is "work"). */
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
  const value: Choice = !awake ? "paused" : wakes === "everything" ? "everything" : "work";
  const label = t(CHOICES.find((c) => c.value === value)!.label);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-shepherd-wakes={value}
          aria-label={t("Wakes the session on: {what}", { what: label })}
          className={`inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full px-2 py-0.5 transition-colors ${
            awake ? "bg-sol-green/10 text-sol-green hover:bg-sol-green/20" : "bg-sol-bg-alt text-sol-text-dim hover:text-sol-text"
          }`}
        >
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${awake ? "bg-sol-green" : "bg-sol-text-dim"}`} />
          <span className="truncate">{label}</span>
          <ChevronDown aria-hidden className="h-3 w-3 shrink-0 opacity-70" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={(next) => {
            if (next === value) return;
            if (next === "paused") onChange(false);
            else onChange(true, next as "work" | "everything");
          }}
        >
          {CHOICES.map((c) => (
            <DropdownMenuRadioItem key={c.value} value={c.value}>{t(c.label)}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
