import { describe, expect, test } from "bun:test";
import { accountRunway, byRoom, meterMoved, needsAccount, poolLine, poolPace, poolRunway, withKnownWindows, type MeterPoint } from "./accountRunway";
import type { CcUsage } from "./usageLimits";

const H = 3600_000, D = 24 * H;
const NOW = Date.UTC(2027, 0, 10, 12);
const usage = (week: number, weekIn: number, session = 0, sessionIn?: number): CcUsage => ({
  fetched_at: NOW, weekly: { percent: week, resets_at: NOW + weekIn },
  session: { percent: session, ...(sessionIn !== undefined ? { resets_at: NOW + sessionIn } : {}) },
});
const pace = (week: number, session = 0) => ({ week, session, since: NOW - D });
const hours = (at?: number) => (at! - NOW) / H;

describe("poolPace", () => {
  const p = (ago: number, week: number, week_reset = NOW + D): MeterPoint => ({ at: NOW - ago, week, week_reset });

  test("adds up every account's rise over the last day", () => {
    const got = poolPace([[p(D, 10), p(12 * H, 30), p(H, 34)], [p(20 * H, 50), p(2 * H, 74)]], NOW)!;
    expect(got.week).toBeCloseTo(48 / 24);
  });

  test("a reset inside the day counts what the new week has used, not a fall", () => {
    const got = poolPace([[p(20 * H, 96, NOW - 10 * H), p(5 * H, 12, NOW + 6 * D)]], NOW)!;
    expect(got.week).toBeCloseTo(12 / 20);
  });

  test("a rise read across the day's edge counts for its part inside", () => {
    expect(poolPace([[p(36 * H, 0), p(12 * H, 24)]], NOW)!.week).toBeCloseTo(12 / 24);
  });

  test("a dormant account's old reading adds nothing, and under three hours there is no pace", () => {
    expect(poolPace([[p(5 * D, 40)]], NOW)!.week).toBe(0);
    expect(poolPace([[p(2 * H, 10), p(H, 20)]], NOW)).toBeNull();
    expect(poolPace([], NOW)).toBeNull();
  });

  test("a reading that leaves a window out does not lose the value that window had, across a reset and the day's edge", () => {
    const s = (ago: number, session?: number, resetAgo?: number): MeterPoint =>
      ({ at: NOW - ago, week: 10, week_reset: NOW + D, ...(session !== undefined ? { session, session_reset: NOW - resetAgo! } : {}) });
    const full = [s(4 * H, 10, 1.5 * H), s(2 * H, 95, 1.5 * H), s(0, 45, -4 * H)];
    const gaps = [full[0]!, s(3 * H), full[1]!, s(H), full[2]!];
    expect(poolPace([gaps], NOW)!.session).toBeCloseTo((85 + 45) / 4);
    expect(poolPace([gaps], NOW)).toEqual(poolPace([full], NOW));
    // Measured at 26 hours ago and 22 hours ago, with a week alone between: half the rise is inside the day.
    expect(poolPace([[s(26 * H, 0, -H), s(25 * H), s(22 * H, 40, -H)]], NOW)!.session).toBeCloseTo(20 / 24);
  });

  test("the last day alone counts: older history does not stretch it", () => {
    expect(poolPace([[p(6 * D, 0), p(2 * D, 80), p(23 * H, 80), p(H, 92)]], NOW)!.week).toBeCloseTo(12 / 24);
  });
});

describe("accountRunway", () => {
  test("the pool's room over its pace, when no reset comes first", () => {
    const r = accountRunway([usage(40, 5 * D), usage(80, 6 * D)], pace(4), NOW);
    expect(r).toMatchObject({ state: "short", accounts: 2, with_room: 2 });
    expect(hours(r.dry_at)).toBeCloseTo(20, 0);
    expect(hours(r.room_at)).toBeCloseTo(5 * 24, 0);
  });

  test("a reset before the pool is dry puts it off", () => {
    // 80 points at 4 an hour is 20 hours, and the spent account returns with 100 more at hour 10.
    const r = accountRunway([usage(20, 6 * D), usage(100, 10 * H)], pace(4), NOW);
    expect(hours(r.dry_at)).toBeCloseTo(45, 0);
    expect(hours(r.room_at)).toBeCloseTo(6 * 24, 0);
  });

  test("lasts when resets keep up, and says nothing is needed", () => {
    const r = accountRunway([usage(20, D), usage(20, 4 * D)], pace(0.5), NOW);
    expect(r.state).toBe("lasts");
    expect(needsAccount(r)).toBe(false);
    expect(r.line[0]).toEqual({ at: NOW, used: 20 });
  });

  test("the five hour window can run dry with the week nearly empty", () => {
    const r = accountRunway([usage(5, 6 * D, 60, 3 * H)], pace(1, 40), NOW);
    expect(r.state).toBe("short");
    expect(hours(r.dry_at)).toBeCloseTo(1, 0);
    expect(hours(r.room_at)).toBeCloseTo(3, 0);
  });

  test("no room now: back at the first account whose every full window has reset", () => {
    const r = accountRunway([usage(100, 9 * H, 100, H), usage(100, 2 * D), { ...usage(10, D), blocked_until: NOW + 30 * H }], null, NOW);
    expect(r).toMatchObject({ state: "empty", with_room: 0, dry_at: NOW, room_at: NOW + 9 * H });
    expect(needsAccount(r)).toBe(true);
  });

  test("a week that reset since it was read is room again", () => {
    expect(accountRunway([usage(100, -H)], null, NOW)).toMatchObject({ state: "measuring", with_room: 1 });
  });

  test("an account with no reading is neither room nor full", () => {
    expect(accountRunway([null], null, NOW)).toMatchObject({ state: "unknown", accounts: 1, with_room: 0, unread: 1 });
    const mixed = accountRunway([null, usage(100, D)], pace(1), NOW);
    expect(mixed).toMatchObject({ state: "unknown", accounts: 2, with_room: 0, unread: 1, room_at: NOW + D });
    expect(mixed.dry_at).toBeUndefined();
    expect(needsAccount(mixed)).toBe(false);
    expect(accountRunway([null, usage(10, D)], null, NOW)).toMatchObject({ state: "measuring", with_room: 1, unread: 1 });
  });

  test("a reading over a day old is no proof of room, only of a window still full", () => {
    const old = (u: CcUsage): CcUsage => ({ ...u, fetched_at: NOW - 100 * D });
    // Its week reset long ago, so its meter would read 0%.
    const silent = old(usage(53, -93 * D));
    const fresh = usage(40, 5 * D);
    const mixed = accountRunway([fresh, silent], pace(4), NOW);
    expect(mixed).toMatchObject({ state: "short", accounts: 2, with_room: 1, unread: 1 });
    expect(mixed.dry_at).toBe(accountRunway([fresh], pace(4), NOW).dry_at!);
    // It cannot silence the warning while the accounts that do answer are full.
    expect(accountRunway([usage(100, D), silent], pace(1), NOW)).toMatchObject({ state: "empty", room_at: NOW + D });
    // With every machine asleep, nothing is known.
    expect(accountRunway([old(usage(100, D)), silent], null, NOW)).toMatchObject({ state: "unknown", room_at: NOW + D });
    expect(accountRunway([old(usage(100, D)), fresh], null, NOW)).toMatchObject({ with_room: 1, unread: 0 });
  });

  test("an account a limit turned away is full, with no meter read", () => {
    expect(accountRunway([{ fetched_at: NOW, blocked_until: NOW + 2 * H }], null, NOW)).toMatchObject({ state: "empty", unread: 0, room_at: NOW + 2 * H });
  });

  test("a latest reading with the week alone keeps the five hour limit the account is known to have", () => {
    const weekOnly: CcUsage = { fetched_at: NOW, weekly: { percent: 5, resets_at: NOW + 6 * D } };
    const read = (reset: number): MeterPoint[] => [{ at: NOW - 2 * H, week: 5, week_reset: NOW + 6 * D, session: 40, session_reset: reset }, { at: NOW - H, week: 5, week_reset: NOW + 6 * D }];
    expect(accountRunway([weekOnly], pace(0, 30), NOW).state).toBe("lasts");
    // Its window has reset since: 100 points at 30 an hour.
    const reopened = accountRunway([withKnownWindows(weekOnly, read(NOW - H))], pace(0, 30), NOW);
    expect(reopened.state).toBe("short");
    expect(hours(reopened.dry_at)).toBeCloseTo(10 / 3, 0);
    // Still open at 40%: 60 points.
    expect(hours(accountRunway([withKnownWindows(weekOnly, read(NOW + 3 * H))], pace(0, 30), NOW).dry_at)).toBeCloseTo(2, 0);
    expect(withKnownWindows(weekOnly, [])).toEqual(weekOnly);
  });

  test("a wait of minutes before a reset is not a shortage", () => {
    expect(accountRunway([usage(90, 20.2 * H)], pace(0.5), NOW).state).toBe("lasts");
  });

  test("reserved, signed out and refused accounts are not room", () => {
    const a = (state: any, u: CcUsage) => ({ key: state, label: state, state, usage: u });
    const accounts = [a("usable", usage(100, D)), a("reserved", usage(0, D)), a("signed_out", usage(0, D)), a("refused", usage(0, D))];
    expect(poolRunway({ accounts, pace: pace(1) }, NOW)).toMatchObject({ state: "empty", accounts: 1 });
    expect(poolRunway({ accounts: accounts.slice(1), pace: pace(1) }, NOW).state).toBe("none");
  });
});

test("poolLine is the mean of the accounts read by each hour, emptied at their resets", () => {
  const line = poolLine([
    [{ at: NOW - 4 * H, week: 100, week_reset: NOW - 2 * H }],
    [{ at: NOW - 3 * H, week: 50, week_reset: NOW + D }],
  ], NOW, 5 * H);
  expect(line.map((p) => p.used)).toEqual([100, 75, 25, 25, 25]);
});

test("a reset time worded a few seconds apart is not a new reading", () => {
  const p = { at: 1, week: 5, week_reset: NOW };
  expect(meterMoved(p, { ...p, at: 2, week_reset: NOW + 900 })).toBe(false);
  expect(meterMoved(p, { ...p, at: 2, week: 6 })).toBe(true);
  expect(meterMoved(undefined, p)).toBe(true);
});

test("accounts are listed by the room they have: one just reset leads, an unread one comes before the full", () => {
  const of = (key: string, u: CcUsage | null, state: "usable" | "reserved" = "usable") => ({ key, label: key, state, usage: u });
  const old = { ...usage(10, 3 * D), fetched_at: NOW - 2 * D };
  const reset = { ...usage(100, -H), fetched_at: NOW - 2 * H };
  const listed = byRoom([of("kept", usage(0, D), "reserved"), of("full", usage(100, D)), of("old", old), of("never", null), of("most", usage(99.8, D)), of("half", usage(50, D)), of("reset", reset)], NOW);
  expect(listed.map((a) => a.key)).toEqual(["reset", "half", "most", "old", "never", "full", "kept"]);
});
