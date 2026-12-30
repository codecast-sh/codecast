import { describe, expect, test } from "bun:test";
import { isUsageExhausted } from "@codecast/shared/contracts";
import { accountAtLimit, applyLimitMarks, noteMark, withLimitMark, type LimitMarks } from "./limitMarks";
import { sessionLimitUntil } from "./spendCaps";

const HOUR = 3600_000;
const at = Date.UTC(2026, 11, 28, 15, 47);
const until = Date.UTC(2026, 11, 28, 18, 10);

describe("sessionLimitUntil", () => {
  test("reads the next such time after the banner, in the zone it names", () => {
    expect(sessionLimitUntil("You've hit your 5-hour limit · resets 6:10pm (UTC)", at)).toBe(until);
    expect(sessionLimitUntil("You've hit your session limit · resets 1:10pm (America/New_York)", at)).toBe(until);
    expect(sessionLimitUntil("You've hit your 5-hour limit · resets 1am (UTC)", Date.UTC(2026, 11, 28, 22))).toBe(Date.UTC(2026, 11, 29, 1));
    // 02:00 UTC on the 29th is still the 28th in Los Angeles.
    expect(sessionLimitUntil("You've hit your session limit · resets 9pm (America/Los_Angeles)", Date.UTC(2026, 11, 29, 2))).toBe(Date.UTC(2026, 11, 29, 5));
  });
  test("ignores other banners and a reset no 5 hour window has", () => {
    expect(sessionLimitUntil("You've hit your weekly limit · resets Dec 31, 5am (UTC)", at)).toBeUndefined();
    expect(sessionLimitUntil("You've hit your 5-hour limit · resets 11:30pm (UTC)", at)).toBeUndefined();
  });
});

describe("a mark holds the 5 hour window only, and never outlives it", () => {
  test("no other kind of limit marks an account", () => {
    for (const banner of [
      "You've hit your weekly limit · resets 6:10pm (UTC)",
      "You've hit your Fable limit · resets 6:10pm (UTC)",
      "You've hit your Fable limit · resets Dec 30 at 2am (America/Los_Angeles). /model to switch",
      "You've hit your monthly spend limit. Run /usage-credits to manage your limit",
      "You've hit your usage limit · Resets 6:10pm (UTC)",
    ]) expect(sessionLimitUntil(banner, at)).toBeUndefined();
  });
  test("a missing or unreadable reset leaves no mark", () => {
    for (const tail of ["", " · resets soon", " · resets 6:10pm", " · resets 6:10pm (Nowhere/Land)", " · resets 18:10pm (UTC)", " · resets 5:75pm (UTC)"]) {
      expect(sessionLimitUntil(`You've hit your 5-hour limit${tail}`, at)).toBeUndefined();
    }
  });
  test("a mark leaves the spent week and the one model's week as the meter has them", () => {
    const mark = { limit_until: until, limit_seen_at: at };
    const week = until + 90 * HOUR;
    const spentWeek = { fetched_at: at - 1, weekly: { percent: 100, resets_at: week } };
    expect(isUsageExhausted(withLimitMark(spentWeek, mark, until), until)).toBe(true);
    const spentModel = { fetched_at: at - 1, weekly: { percent: 5, resets_at: week }, weekly_scoped: { label: "Fable", percent: 100, resets_at: week } };
    expect(isUsageExhausted(withLimitMark(spentModel, mark, at), at)).toBe(true);
    expect(isUsageExhausted(withLimitMark(spentModel, mark, until), until)).toBe(false);
    expect(isUsageExhausted(withLimitMark(spentModel, mark, until), until, ["claude-fable-5-2"])).toBe(true);
  });
  test("credits that read as available do not keep a refused account open", () => {
    const usage = { fetched_at: at - 1, extra: { enabled: true, percent: 10 } } as any;
    expect(isUsageExhausted(withLimitMark(usage, { limit_until: until, limit_seen_at: at }, at), at)).toBe(true);
  });
  test("half a mark is no mark", () => {
    expect(withLimitMark(undefined, { limit_seen_at: at } as any, at)).toBeUndefined();
    expect(withLimitMark(undefined, { limit_until: until } as any, at)).toBeUndefined();
  });
});

describe("accountAtLimit", () => {
  const p = (name: string, resets_at?: number) => ({ email: `${name}@x.com`, usage: resets_at ? { fetched_at: at, session: { percent: 100, resets_at } } : undefined });
  test("the account whose window resets then, even when the machine has moved on", () => {
    expect(accountAtLimit({ until, at, profiles: [p("old", until), p("fleet")], fleetEmail: "fleet@x.com", fleetSince: at - 1 })).toBe("old@x.com");
  });
  test("the machine's account when its window is unmeasured and it was already there", () => {
    const profiles = [p("fleet", at - HOUR), p("other", at + HOUR)];
    expect(accountAtLimit({ until, at, profiles, fleetEmail: "fleet@x.com", fleetSince: at - 1 })).toBe("fleet@x.com");
    expect(accountAtLimit({ until, at, profiles, fleetEmail: "fleet@x.com", fleetSince: at + 1 })).toBeUndefined();
  });
  test("a pinned session's own account, unless its live window resets at another time", () => {
    const profiles = [p("pinned", at - HOUR), p("other", until), p("fleet")];
    expect(accountAtLimit({ until, at, profiles, pinned: "Pinned@x.com" })).toBe("pinned@x.com");
    expect(accountAtLimit({ until, at, profiles: [p("pinned", at + HOUR), p("other", until)], pinned: "pinned@x.com" })).toBe("other@x.com");
  });
  test("nobody when the machine's account has a live window that resets at another time", () => {
    expect(accountAtLimit({ until, at, profiles: [p("fleet", at + HOUR)], fleetEmail: "fleet@x.com" })).toBeUndefined();
  });
});

test("a meter read after the banner outranks the mark, and the mark ends at the reset", () => {
  const mark = { limit_until: until, limit_seen_at: at };
  expect(withLimitMark({ fetched_at: at - 1 }, mark, at)?.session).toEqual({ percent: 100, resets_at: until });
  const open = { percent: 3, resets_at: until + HOUR };
  expect(withLimitMark({ fetched_at: at + 1, session: open }, mark, at)?.session).toEqual(open);
  expect(withLimitMark({ fetched_at: at - 1 }, mark, until)?.session).toBeUndefined();
});

test("a newer reading of the week alone, or of a window that had rolled, leaves the refusal standing", () => {
  const mark = { limit_until: until, limit_seen_at: at };
  const weekly = { percent: 10, resets_at: until + 90 * HOUR };
  for (const session of [undefined, { percent: 15, resets_at: at - HOUR }]) {
    const read = withLimitMark({ fetched_at: at + 5000, weekly, session, extra: { enabled: true, percent: 10 } } as any, mark, at + 6000);
    expect(read).toMatchObject({ fetched_at: at + 5000, weekly, session: { percent: 100, resets_at: until } });
    expect(isUsageExhausted(read, at + 6000)).toBe(true);
    expect(isUsageExhausted(withLimitMark(read, mark, until), until)).toBe(false);
  }
});

test("the newest banner of a login stands, on every copy whose meter is not newer", () => {
  const marks: LimitMarks = new Map();
  noteMark(marks, "J@x.com", { limit_until: until, limit_seen_at: at });
  noteMark(marks, "j@x.com", { limit_until: until + 1, limit_seen_at: at - 1 });
  noteMark(marks, "j@x.com", null);
  const profiles = [{ email: "j@x.com", usage: { fetched_at: at - 1 } }, { email: "J@x.com", usage: { fetched_at: at + 1, session: { percent: 3, resets_at: until + 5 } } }, { email: "other@x.com" }];
  const out = applyLimitMarks(profiles as any[], marks, at);
  expect(out.map((p) => p.usage?.session?.resets_at)).toEqual([until, until + 5, undefined]);
  expect(out[2]).toBe(profiles[2]);
});
