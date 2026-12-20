// The words and tones of a priority page's pushes (hooks/usePriorityShips),
// for both apps' History (web components/priorities/ShipLines, phone
// components/priorities/ShipLines). The phone's Metro bundle reads this
// file: relative imports only.
import type { PriorityShip, PriorityShipTarget } from "@codecast/shared/contracts/priorities";
import { tActive } from "@codecast/shared/i18n";
import { dayKeyIn } from "./priorityTimeline";

/** A day's lines shown before "+N more". */
export const SHIPS_SHOWN = 3;

export type ShipTone = "live" | "moving" | "bad" | "waiting";

const formats = new Map<string, { time: Intl.DateTimeFormat; date: Intl.DateTimeFormat }>();
/** The time and date formats in `tz` (the device's zone when absent). */
function formatsIn(tz?: string) {
  const k = tz ?? "";
  let f = formats.get(k);
  if (!f) {
    const zone = tz ? { timeZone: tz } : {};
    f = { time: new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", ...zone }), date: new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", ...zone }) };
    formats.set(k, f);
  }
  return f;
}

/**
 * One target's chip: live with its version and the time it went live (with
 * its date when that was another day than the push), else its state.
 */
export function shipChip(t: PriorityShipTarget, pushAt: number, tz?: string): { label: string; tone: ShipTone; deploy: string | null } {
  const deploy = t.deploy?.short_id ?? null;
  if (t.state === "live" && t.deploy) {
    const at = t.deploy.at;
    const f = formatsIn(tz);
    const when = dayKeyIn(at, tz) === dayKeyIn(pushAt, tz) ? f.time.format(at) : `${f.date.format(at)} ${f.time.format(at)}`;
    return { label: [t.target, t.deploy.version, when].filter(Boolean).join(" "), tone: "live", deploy };
  }
  const target = t.target;
  if (t.state === "going_out" || t.state === "queued") return { label: tActive("{target} going out", { target }), tone: "moving", deploy };
  if (t.state === "failed") return { label: tActive("{target} failed", { target }), tone: "bad", deploy };
  if (t.state === "rolled_back") return { label: tActive("{target} rolled back", { target }), tone: "bad", deploy };
  return { label: tActive("{target} waiting", { target }), tone: "waiting", deploy };
}

/** "+3 commits" beside a line that carried more than one. */
export const moreCommits = (s: Pick<PriorityShip, "commits">): string | null =>
  s.commits > 1 ? tActive("{count, plural, one {+# commit} other {+# commits}}", { count: s.commits - 1 }) : null;
