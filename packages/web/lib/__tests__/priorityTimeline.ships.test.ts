import { describe, expect, test } from "bun:test";
import type { PriorityShip } from "@codecast/shared/contracts/priorities";
import { pageTimeline, placeShips } from "../priorityTimeline";
import { moreCommits, shipChip } from "../priorityShips";

// Where a priority page's pushes sit on its History, and what their chips say. Synthetic data only.

const TZ = "America/Los_Angeles";
const at = (iso: string) => Date.parse(iso);
const ship = (key: string, session: string, when: string, extra: Partial<PriorityShip> = {}): PriorityShip => ({
  key, session: { id: session, short_id: session, title: `Session ${session}` }, at: at(when), subject: key, commits: 1, repository: "acme/app", targets: [], ...extra,
});
const sessionItem = (id: string, when: string) => ({ kind: "session", id, last_active_at: at(when) });

describe("placeShips", () => {
  test("a session that finished on the push's day carries it; any other push is one entry per session per day", () => {
    const ships = [
      ship("a", "s1", "2026-12-15T22:00:00-08:00"),
      ship("b", "s1", "2026-12-15T09:00:00-08:00"),
      ship("c", "s1", "2026-12-14T20:00:00-08:00"),
      ship("d", "s2", "2026-12-14T19:00:00-08:00"),
      ship("e", "s2", "2026-12-14T08:00:00-08:00"),
    ];
    const done = [sessionItem("s1", "2026-12-15T23:00:00-08:00")];
    const { under, groups } = placeShips(ships, done, TZ);
    expect(under.get("s1")!.map((s) => s.key)).toEqual(["a", "b"]);
    expect(groups.map((g) => [g.session, g.at, g.ships.map((s) => s.key)])).toEqual([
      ["s1", at("2026-12-14T20:00:00-08:00"), ["c"]],
      ["s2", at("2026-12-14T19:00:00-08:00"), ["d", "e"]],
    ]);
    // The entries land on their days among the done rows, newest first.
    const t = pageTimeline(done, [], at("2026-12-16T12:00:00-08:00"), TZ, [], groups);
    expect(t.days.map((d) => [d.key, d.entries.map((e) => (e.item ? "item" : e.shipped!.session))])).toEqual([
      ["2026-12-15", ["item"]],
      ["2026-12-14", ["s1", "s2"]],
    ]);
  });
});

describe("shipChip", () => {
  const push = at("2026-12-15T18:00:00-08:00");
  test("live: target, version and the time it went live, with its date when another day", () => {
    expect(shipChip({ target: "cli", state: "live", deploy: { short_id: "dp-1", at: at("2026-12-15T21:03:00-08:00"), version: "1.1.443" } }, push, TZ)).toMatchObject({ label: "cli 1.1.443 9:03 PM", tone: "live", deploy: "dp-1" });
    expect(shipChip({ target: "web", state: "live", deploy: { short_id: "dp-2", at: at("2026-12-16T01:10:00-08:00") } }, push, TZ).label).toBe("web Dec 16 1:10 AM");
  });
  test("every other state says itself", () => {
    expect(shipChip({ target: "web", state: "going_out", deploy: { short_id: "dp-3", at: push } }, push, TZ)).toMatchObject({ label: "web going out", tone: "moving" });
    expect(shipChip({ target: "web", state: "failed", deploy: { short_id: "dp-4", at: push } }, push, TZ)).toMatchObject({ label: "web failed", tone: "bad" });
    expect(shipChip({ target: "web", state: "rolled_back", deploy: null }, push, TZ)).toMatchObject({ label: "web rolled back", tone: "bad" });
    expect(shipChip({ target: "web", state: "waiting", deploy: null }, push, TZ)).toMatchObject({ label: "web waiting", tone: "waiting", deploy: null });
  });
  test("+N commits beyond the first", () => {
    expect(moreCommits({ commits: 1 })).toBeNull();
    expect(moreCommits({ commits: 2 })).toBe("+1 commit");
    expect(moreCommits({ commits: 4 })).toBe("+3 commits");
  });
});
