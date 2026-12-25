// The parts of a native date or time field, as a tree prints them: one
// spinbutton for each of month, day, year, hours and so on, each only a number.
// A number says nothing about whose it is, so the parts of one field are read
// together and compared with the dates the page holds (fieldValues.ts).

/** The page's native date and time fields, as their `value` spells them: "1990-04-21", "14:30", "2034-12", "2029-W33". HALF_TYPED for one with parts still empty, whose value no script can read. */
export interface PageDates {
  open: string[];
  /** Those of sensitive fields and of a payment provider's frame. */
  hidden: string[];
}

export const NO_DATES: PageDates = { open: [], hidden: [] };
export const HALF_TYPED = "?";

/** Chrome names each part twice ("Month Month"), which no page's own number field is likely to do. A diff puts a sign before it. */
const PART_LINE = /^([+-]?)\s*(?:- )?spinbutton "(.+?) \2(?: \(\d+[a-z]+\))?"(?: .*?)?(?:\]: | value=")(\d+)\b/;
/** The next field starts: something that can be acted on, or a date field's own line. */
const FIELD_STARTS = /\bref=e\d+\]|#e\d+$|^[+-]?\s*(?:- )?(?:Date|DateTime|InputTime)\b/;

/** Numbers as one key. An empty part prints as 0, and so does a zero minute, so zeros say nothing. */
const keyOf = (numbers: number[]) => numbers.filter(Boolean).sort((a, b) => a - b).join(" ");

/** What the parts of a field with this value can be: its numbers, with hours counted to 24 or to 12 with AM (1) or PM (2). */
function keysOf(value: string): string[] {
  const [date, time] = value.includes(":") ? [value.split("T").length > 1 ? value.split("T")[0] : "", value.split("T").pop()!] : [value, ""];
  const numbers = (s: string) => (s.match(/\d+/g) ?? []).map(Number);
  const days = numbers(date);
  if (!time) return [keyOf(days)];
  const [hour, ...rest] = numbers(time);
  return [keyOf([...days, hour, ...rest]), keyOf([...days, hour % 12 || 12, hour < 12 ? 1 : 2, ...rest])];
}

/**
 * How each date part among these tree lines may print, by line: as it is, not
 * at all, or as an empty field. A part of a date the page does not openly hold
 * is hidden. Lines that are no date part are not in the answer.
 */
export function datePartLines(lines: readonly string[], dates: PageDates, o: { all?: boolean; strict?: boolean } = {}): Map<number, "shown" | "hidden" | "empty"> {
  const out = new Map<number, "shown" | "hidden" | "empty">();
  const open = new Set(dates.open.filter((v) => v !== HALF_TYPED).flatMap(keysOf));
  const hidden = new Set(dates.hidden.filter((v) => v !== HALF_TYPED).flatMap(keysOf));
  const halfOpen = !o.strict && dates.open.includes(HALF_TYPED) && !dates.hidden.includes(HALF_TYPED);
  let group: Array<{ at: number; name: string; n: number }> = [];
  const close = () => {
    const key = keyOf(group.map((p) => p.n));
    const known = !o.all && !hidden.has(key) && open.has(key);
    const half = !o.all && !hidden.has(key) && halfOpen && group.some((p) => !p.n);
    for (const p of group) out.set(p.at, known ? "shown" : !p.n ? "empty" : half ? "shown" : "hidden");
    group = [];
  };
  for (const [at, line] of lines.entries()) {
    const part = PART_LINE.exec(line);
    if (!part) {
      if (FIELD_STARTS.test(line)) close();
      continue;
    }
    // What a diff took away is an earlier date, which nothing here can account for.
    if (part[1] === "-" && /^-\s*- /.test(line)) {
      out.set(at, "hidden");
      continue;
    }
    if (group.some((p) => p.name === part[2])) close();
    group.push({ at, name: part[2], n: Number(part[3]) });
  }
  close();
  return out;
}
