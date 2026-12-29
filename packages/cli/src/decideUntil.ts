// `cast decide --until "<time> :: <what happens without an answer>"` (shared/contracts/decisionUntil.ts). A person reads
// the time on their own clock, so it has to name one instant: a clock time comes with its zone, and a bare one is refused.
import { invalidUntil, untilTime, untilWords, type DecisionUntil, type UntilInput } from "@codecast/shared/contracts/decisionUntil";

const ZONES: Record<string, string> = {
  UTC: "UTC", GMT: "UTC", Z: "UTC",
  // ET follows the clocks; EST and EDT each name one offset (Etc names run the other way round), as Arizona's MST does all year.
  ET: "America/New_York", EST: "Etc/GMT+5", EDT: "Etc/GMT+4",
  CT: "America/Chicago", CST: "Etc/GMT+6", CDT: "Etc/GMT+5",
  MT: "America/Denver", MST: "Etc/GMT+7", MDT: "Etc/GMT+6",
  PT: "America/Los_Angeles", PST: "Etc/GMT+8", PDT: "Etc/GMT+7",
};
const HOW = 'Give a time with its zone ("2026-12-28 17:00 ET", "2026-12-28T17:00-05:00", "2026-12-28 17:00 Europe/London") or a span from now ("3h", "2d").';
const MINUTES = { m: 1, h: 60, d: 1440 } as const;

function zoneNamed(name: string): string | null {
  const known = ZONES[name.toUpperCase()];
  if (known) return known;
  if (!name.includes("/")) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** How far the zone's clock is ahead of UTC at an instant, in ms. */
function offsetAt(at: number, timeZone: string): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(at).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - at;
}

/** Every instant a zone's clock reads this. At a fall-back hour there are two, so the caller must refuse it. */
function instantsOf(wall: number, timeZone: string): number[] {
  const DAY = 86_400_000;
  const offsets = new Set([offsetAt(wall - 2 * DAY, timeZone), offsetAt(wall, timeZone), offsetAt(wall + 2 * DAY, timeZone)]);
  return [...new Set([...offsets].map((offset) => wall - offset).filter((at) => at + offsetAt(at, timeZone) === wall))].sort();
}

/** The time a person wrote, as epoch ms. Throws, saying what to write, when it does not name one instant. */
export function parseUntilTime(raw: string, now: number): number {
  const text = raw.trim();
  const fail = (why: string): never => { throw new Error(`--until "${text}": ${why}. ${HOW}`); };
  const span = text.match(/^(\d+)\s*(m|h|d)$/i);
  if (span) return now + Number(span[1]) * MINUTES[span[2].toLowerCase() as keyof typeof MINUTES] * 60_000;
  if (/^\d{12,}$/.test(text)) return Number(text);
  const m = text.match(/^(\d{4})-(\d\d)-(\d\d)(?:[T ]+(\d\d?):(\d\d)(?::(\d\d)(?:\.\d+)?)?)?\s*(.*)$/);
  if (!m) return fail("not a time it can read");
  if (m[4] === undefined) return fail("a day alone names no hour");
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number);
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const d = new Date(wall);
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) return fail("no such day or time");
  const zone = m[7].trim();
  if (!zone) return fail("it names no time zone, so the reader's clock could show another time");
  const offset = zone.match(/^([+-])(\d\d):?(\d\d)$/);
  if (offset) {
    const minutes = Number(offset[2]) * 60 + Number(offset[3]);
    // The world's clocks run from 12 hours behind UTC to 14 ahead.
    if (Number(offset[3]) > 59 || minutes > (offset[1] === "-" ? 12 : 14) * 60) return fail(`no clock is ${zone} from UTC`);
    return wall - (offset[1] === "-" ? -1 : 1) * minutes * 60_000;
  }
  const named = zoneNamed(zone);
  if (!named) return fail(`"${zone}" is not a time zone it knows`);
  const instants = instantsOf(wall, named);
  if (instants.length > 1) return fail(`the clocks in ${named} repeat that ambiguous time; give an explicit offset`);
  return instants[0] ?? fail(`the clocks in ${named} skip that time`);
}

/** The whole flag. No "::" leaves the sentence alone, so an edit moves only the time; an empty one after it takes the sentence off. */
export function parseUntil(raw: string, now: number = Date.now()): UntilInput {
  const cut = raw.indexOf("::");
  const at = parseUntilTime(cut < 0 ? raw : raw.slice(0, cut), now);
  const input: UntilInput = { at, ...(cut < 0 ? {} : { then: raw.slice(cut + 2).trim() }) };
  const error = invalidUntil(input, now);
  if (error) throw new Error(`--until: ${error}.`);
  return input;
}

/** The time a flag or a `--spec` gives, flag first; `--no-until` (null) takes it off a card being edited. */
export function resolveUntil(flag: string | false | undefined, spec: unknown, editing: boolean, now: number = Date.now()): { until?: UntilInput | null } {
  if (flag === false) {
    if (!editing) throw new Error("--no-until takes the time off a card you already asked: use it with `cast decide edit`.");
    return { until: null };
  }
  const raw = flag ?? spec;
  if (raw === undefined) return {};
  if (typeof raw !== "string") throw new Error('--spec: until is the text you would give --until, "<time> :: <what happens without an answer>"');
  return { until: parseUntil(raw, now) };
}

/** The card's time in `cast decide ls` and `show`, which its readers and its asker read: also the one no person sees yet. */
export function describeUntil(until: DecisionUntil, now: number = Date.now()): string {
  const words = untilWords(until, now);
  if (!words) return `answer by ${untilTime(until.at)} (the card shows nothing until then: it does not say what happens without an answer)`;
  return [words.lead, words.moved, words.then ? `Without an answer: ${words.then}` : ""].filter(Boolean).join(" · ");
}
