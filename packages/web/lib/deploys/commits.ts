// Changes on their way to main with how long is left of each (docs/architecture/changes.md CH13), timed against the
// changes like them that went before (./forecast). Pure: no store, no React.
import type { ShippingRun } from "@codecast/shared/contracts/deployTargets";
import { plus, toMain, type Span, type Trips } from "./forecast";
import type { ChangeStatus } from "./status";

export type OnItsWay = { run: ShippingRun; status: ChangeStatus; main: ReturnType<typeof toMain>; live: Span | null };

/** One repository's changes on their way, furthest from live first: those nothing can time, then the longest wait down to the next to land. */
export function onTheirWay(items: ReadonlyArray<{ run: ShippingRun; status: ChangeStatus }>, o: { trips: Trips; deploy: Span | null; now: number }): OnItsWay[] {
  const rows = items.map(({ run, status }) => { const main = toMain(run, status, o.trips, o.now); return { run, status, main, live: main && o.deploy ? plus(main, o.deploy) : null }; });
  const place = (x: OnItsWay) => x.status.place ?? 0;
  const tier = (x: OnItsWay) => (x.status.kind === "line" ? 2 : x.main?.landing ? 3 : x.main ? 1 : 0);
  rows.sort((a, b) => tier(a) - tier(b) || (tier(a) === 2 ? place(b) - place(a) : tier(a) === 0 ? (b.status.since ?? 0) - (a.status.since ?? 0) : (b.main?.mid ?? 0) - (a.main?.mid ?? 0)));
  // A change ahead in the line lands no later than the one behind it, the one landing now included, so one with no time of
  // its own, or a later one, takes that time.
  let behind: OnItsWay | null = null;
  return rows.map((x) => {
    if (x.status.kind !== "line" && !(x.status.kind === "moving" && x.run.lease_place?.holds)) return x;
    if (behind?.main && (!x.main || x.main.mid > behind.main.mid)) x = { ...x, main: behind.main, live: behind.live };
    return (behind = x);
  });
}
