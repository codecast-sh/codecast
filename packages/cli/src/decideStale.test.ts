import { expect, test } from "bun:test";
import { formatStaleReport, readStaleCards } from "./decideStale";

const DAY = 86_400_000;

test("reads the waiting cards once and one window a day, then counts each card on the days it was stale", async () => {
  const now = new Date(2026, 11, 15, 12, 0, 0).getTime();
  const since = now - 2 * DAY;
  const calls: Array<Record<string, unknown>> = [];
  const call = async (body: Record<string, unknown>) => {
    calls.push(structuredClone(body));
    if (body.pending) return { person: { name: "Jason" }, read: 1, stale: [{ id: "h", short_id: "sd-9", kind: "hidden_waiting", from: now, until: now }] };
    // The same card comes back from both windows; it counts once a day.
    return { read: 2, stale: [{ id: "a", short_id: "sd-1", kind: "reasked", from: since + 3_600_000, until: since + DAY + 1000 }] };
  };
  const report = await readStaleCards(call, since, "@ashot", now);
  expect(calls).toEqual([
    { user: "@ashot", from: 0, to: 0, pending: true, time_passed: true },
    { user: "@ashot", from: since, to: since + DAY, time_passed: true },
    { user: "@ashot", from: since + DAY, to: now, time_passed: true },
  ]);
  expect(report.days.map((d) => d.total)).toEqual([1, 1, 1]);
  expect(report.read).toBe(5);
  const text = formatStaleReport(report);
  expect(text).toContain("Stale decision cards for Jason");
  expect(text).toContain("2026-12-15:\n  hidden while its run waits: sd-9");
  expect(text).toContain("2026-12-13:\n  re-asked after approval, with no new reason: sd-1");
});
