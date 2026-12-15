import { expect, test } from "bun:test";
import { leasePlaceSig, leasePlaceWords, sameLeasePlace, stationLeasePlace } from "./leasePlace";

const now = new Date(2026, 11, 15, 13, 53).getTime();
const at = (h: number, m: number) => new Date(2026, 11, 15, h, m).getTime();

test("a place reads with the line's length when the reader has it, and without it from the run row", () => {
  expect(leasePlaceWords({ holds: false, position: 6, of: 34, since: at(13, 24) }, now)).toBe("6th of 34 in line since 13:24");
  expect(leasePlaceWords({ holds: false, position: 6, since: at(13, 24) }, now)).toBe("6th in line since 13:24");
  expect(leasePlaceWords({ holds: true, since: at(13, 40) }, now)).toBe("holds the lease since 13:40");
  expect(leasePlaceWords({ holds: false, position: 2, since: new Date(2026, 11, 14, 9, 5).getTime() }, now)).toBe("2nd in line since Dec 14 09:05");
});

test("two places are the same only when every field the row keeps agrees", () => {
  expect(sameLeasePlace(undefined, null)).toBe(true);
  expect(sameLeasePlace({ holds: false, position: 3, since: 1 }, { holds: false, position: 3, since: 1 })).toBe(true);
  expect(sameLeasePlace({ holds: false, position: 3, since: 1 }, { holds: false, position: 2, since: 1 })).toBe(false);
  expect(sameLeasePlace({ holds: false, position: 1, since: 1 }, { holds: true, since: 1 })).toBe(false);
  expect(sameLeasePlace({ holds: true, since: 1 }, undefined)).toBe(false);
});

test("only the station a running run is at, while it runs, shows the run's place", () => {
  const place = { holds: false, position: 4, since: 1 };
  const run = { status: "running", current_node_id: "land__merge", lease_place: place };
  expect(stationLeasePlace(run, "land__merge", "running")).toEqual(place);
  expect(stationLeasePlace(run, "land__read", "completed")).toBeUndefined();
  expect(stationLeasePlace(run, "land__merge", "completed")).toBeUndefined();
  expect(stationLeasePlace({ ...run, status: "failed" }, "land__merge", "running")).toBeUndefined();
  expect(stationLeasePlace({ ...run, lease_place: undefined }, "land__merge", "running")).toBeUndefined();
});

test("leasePlaceSig moves with every field of the place, and an absent place differs from any present one", () => {
  const base = { holds: false, since: 1000, position: 6 };
  const sigs = [
    leasePlaceSig(undefined),
    leasePlaceSig(base),
    leasePlaceSig({ ...base, position: 5 }),
    leasePlaceSig({ ...base, since: 1001 }),
    leasePlaceSig({ holds: true, since: 1000 }),
    leasePlaceSig({ holds: false, since: 1000 }),
  ];
  expect(new Set(sigs).size).toBe(sigs.length);
  expect(leasePlaceSig(null)).toBe(leasePlaceSig(undefined));
  expect(leasePlaceSig({ ...base })).toBe(leasePlaceSig(base));
});
