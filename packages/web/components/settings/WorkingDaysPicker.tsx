import { normalizeWorkingDays, workingDaysText } from "@codecast/shared/contracts/decisionAreas";

const ORDER = [1, 2, 3, 4, 5, 6, 0];
const LETTER = ["S", "M", "T", "W", "T", "F", "S"];
const NAME = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function WorkingDaysPicker({ days, name, editable, onChange }: {
  days: readonly number[] | null | undefined;
  name: string;
  editable: boolean;
  onChange: (days: number[] | null) => void;
}) {
  const set = normalizeWorkingDays(days);
  const on = (d: number) => !set || set.includes(d);
  const toggle = (d: number) => {
    const next = ORDER.filter((x) => (x === d ? !on(x) : on(x)));
    if (next.length === 0) return;
    onChange(normalizeWorkingDays(next) ?? null);
  };
  return (
    <div role="group" aria-label={`${name} works ${workingDaysText(set)}`} title={`Works ${workingDaysText(set)}`} className="flex items-center gap-0.5">
      {ORDER.map((d) => (
        <button
          key={d}
          type="button"
          disabled={!editable}
          aria-pressed={on(d)}
          aria-label={NAME[d]}
          onClick={() => toggle(d)}
          className={`h-5 w-5 rounded text-[10px] font-semibold leading-none transition-colors ${
            on(d) ? "bg-sol-cyan/15 text-sol-cyan" : "bg-transparent text-sol-text-dim line-through"
          } ${editable ? "hover:bg-sol-cyan/25 cursor-pointer" : "cursor-default"}`}
        >
          {LETTER[d]}
        </button>
      ))}
    </div>
  );
}
