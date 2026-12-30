import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "../testDb";
import { limitResetsPatch, spendCapUntil, spendCapsOf, weeklyLimitUntil, withSpendCap } from "./spendCaps";

describe("spendCapUntil — a spend-limit park names the week that lifts it", () => {
  const ts = Date.UTC(2026, 10, 12, 23, 44);
  test("reads the org form's weekly reset in UTC", () => {
    const banner = "You've hit your org's monthly spend limit · ask your admin to raise it at https://claude.ai/admin-settings/usage · your weekly limit resets Nov 19, 5am (UTC)";
    expect(spendCapUntil(banner, ts)).toBe(Date.UTC(2026, 10, 19, 5));
  });
  test("resolves a named zone and rolls into next year", () => {
    const banner = "You've hit your monthly spend limit · your weekly limit resets Jan 2, 5:30pm (America/New_York)";
    expect(spendCapUntil(banner, Date.UTC(2026, 11, 30))).toBe(Date.UTC(2027, 0, 2, 22, 30));
  });
  test("ignores other limit banners", () => {
    expect(spendCapUntil("You've hit your weekly limit · resets Nov 19, 5am (UTC)", ts)).toBeUndefined();
  });
});

describe("weeklyLimitUntil — a weekly park names the week that is already spent", () => {
  const ts = Date.UTC(2026, 10, 12, 23, 44);
  test("reads the dated reset, with or without 'at'", () => {
    expect(weeklyLimitUntil("You've hit your weekly limit · resets Nov 19, 7pm (UTC)", ts)).toBe(Date.UTC(2026, 10, 19, 19));
    expect(weeklyLimitUntil("You've hit your weekly limit · resets Nov 16 at 1pm (America/New_York)", ts)).toBe(Date.UTC(2026, 10, 16, 18));
    // A reset in another year prints it, in either form.
    expect(weeklyLimitUntil("You've hit your weekly limit · resets Jan 6, 2027 at 5am (America/New_York)", ts)).toBe(Date.UTC(2027, 0, 6, 10));
    expect(weeklyLimitUntil("You've hit your weekly limit · resets Jan 4, 2027, 5pm (UTC)", ts)).toBe(Date.UTC(2027, 0, 4, 17));
    expect(spendCapUntil("You've hit your org's monthly spend limit · your weekly limit resets Jan 4, 2027, 5pm (UTC)", ts)).toBe(Date.UTC(2027, 0, 4, 17));
    expect(weeklyLimitUntil("You’ve hit your weekly limit · resets Nov 19, 5am (UTC)", ts)).toBe(Date.UTC(2026, 10, 19, 5));
  });
  test("rolls into next year", () => {
    expect(weeklyLimitUntil("You've hit your weekly limit · resets Jan 2, 5:30pm (America/New_York)", Date.UTC(2026, 11, 30))).toBe(Date.UTC(2027, 0, 2, 22, 30));
  });
  test("ignores a Fable banner, a 5-hour banner, a dateless weekly line, and a spend banner", () => {
    expect(weeklyLimitUntil("You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.", ts)).toBeUndefined();
    expect(weeklyLimitUntil("You've reached your Fable 5 limit. Run /usage-credits to continue or switch models with /model.", ts)).toBeUndefined();
    expect(weeklyLimitUntil("You've hit your 5-hour limit · resets 5:50am (UTC)", ts)).toBeUndefined();
    expect(weeklyLimitUntil("You've hit your session limit · resets 11:30pm (America/New_York)", ts)).toBeUndefined();
    expect(weeklyLimitUntil("You've hit your weekly limit · resets 7am (UTC)", ts)).toBeUndefined();
    expect(weeklyLimitUntil("You've hit your org's monthly spend limit · your weekly limit resets Nov 19, 5am (UTC)", ts)).toBeUndefined();
  });
});

describe("withSpendCap — the printed reset marks that account", () => {
  const until = Date.UTC(2026, 10, 19, 19);
  const profiles = [
    { name: "claude7", usage: { weekly: { resets_at: until } } },
    { name: "mike", usage: { weekly: { resets_at: until + 3 * 24 * 3600_000 } } },
    { name: "empty", usage: { session: { percent: 0 } } },
  ];
  test("blocks the account whose week resets with the banner, and no other", () => {
    const marked = withSpendCap(profiles, [until]);
    expect(marked[0].usage.blocked_until).toBe(until);
    expect(marked[1].usage.blocked_until).toBeUndefined();
    expect(marked[2].usage.blocked_until).toBeUndefined();
  });

  // 2026-11-14: claude2's weekly banner (resets 10:00) blocked mike, whose
  // week resets at 09:00 and who was running sessions at 32%.
  test("blocks only the nearest account when weeks reset close together", () => {
    const nine = Date.UTC(2026, 10, 21, 9);
    const ten = Date.UTC(2026, 10, 21, 10);
    const pool = [
      { name: "mike", usage: { weekly: { resets_at: nine } } },
      { name: "claude3", usage: { weekly: { resets_at: nine } } },
      { name: "claude2", usage: { weekly: { resets_at: ten } } },
    ];
    const marked = withSpendCap(pool, [ten]);
    expect(marked.map((p) => p.usage.blocked_until)).toEqual([undefined, undefined, ten]);
  });

  test("blocks neither account when two weeks reset at the banner's time", () => {
    const nine = Date.UTC(2026, 10, 21, 9);
    const pool = [
      { name: "mike", usage: { weekly: { resets_at: nine } } },
      { name: "claude3", usage: { weekly: { resets_at: nine } } },
    ];
    expect(withSpendCap(pool, [nine]).map((p) => p.usage.blocked_until)).toEqual([undefined, undefined]);
  });
});

describe("spendCapsOf — an earlier weekly banner still blocks after a later hop", () => {
  test("keeps the weekly reset when the newest banner is a 5-hour limit", async () => {
    const now = Date.UTC(2026, 10, 13, 0, 50);
    const weekly = "You've hit your weekly limit · resets Nov 19, 7pm (UTC)";
    const session = "You've hit your 5-hour limit · resets 5:50am (UTC)";
    const db = makeFakeDb({
      conversations: [{ _id: "c1", user_id: "users_a", pending_api_error: true, pending_api_error_kind: "limit" }],
      messages: [
        { _id: "m1", conversation_id: "c1", role: "assistant", content: weekly, timestamp: now - 30 * 60_000 },
        { _id: "m2", conversation_id: "c1", role: "assistant", content: session, timestamp: now - 60_000 },
      ],
    });
    expect(await spendCapsOf({ db }, "users_a" as any, now)).toEqual([Date.UTC(2026, 10, 19, 19)]);
  });
});

describe("limit_resets — the park stores its resets so the readers skip the transcript", () => {
  const now = Date.UTC(2026, 10, 13, 0, 50);
  const weekly = "You've hit your weekly limit · resets Nov 19, 7pm (UTC)";
  const session = "You've hit your 5-hour limit · resets 5:50am (UTC)";
  const banner = (content: string, timestamp: number) => ({ role: "assistant", content, timestamp });
  const reset = Date.UTC(2026, 10, 19, 19);
  const window = Date.UTC(2026, 10, 13, 5, 50);

  test("a fresh park starts the list from its banner, and a later hop keeps it", () => {
    const first = limitResetsPatch({}, [banner(weekly, now - 30 * 60_000)], { pending: true, liftedAt: 0, now });
    expect(first).toEqual({ limit_resets: [reset] });
    const hop = limitResetsPatch({ pending_api_error: true, limit_resets: [reset] }, [banner(session, now - 60_000)], { pending: true, liftedAt: 0, now });
    expect(hop).toEqual({ session_limit: { until: window, at: now - 60_000 } });
    // Its 5 hour banner stays on record through later banners of other kinds, and only a newer one replaces it.
    const held = { pending_api_error: true, limit_resets: [reset], session_limit: { until: window, at: now - 60_000 } };
    expect(limitResetsPatch(held, [banner(weekly, now)], { pending: true, liftedAt: 0, now })).toBeNull();
    expect(limitResetsPatch(held, [banner(session, now - 90_000)], { pending: true, liftedAt: 0, now })).toBeNull();
    expect(limitResetsPatch(held, [banner(session, now)], { pending: true, liftedAt: 0, now })).toEqual({ session_limit: { until: window, at: now } });
    expect("session_limit" in limitResetsPatch(held, [], { pending: false, liftedAt: now, now })!).toBe(true);
  });

  test("a fresh park with no dated banner still writes an empty list", () => {
    expect(limitResetsPatch({}, [banner(session, now)], { pending: true, liftedAt: 0, now })).toEqual({ limit_resets: [], session_limit: { until: window, at: now } });
  });

  test("a lifted park clears the list; a real turn restarts it", () => {
    expect(limitResetsPatch({ pending_api_error: true, limit_resets: [reset] }, [], { pending: false, liftedAt: now, now })).toEqual({ limit_resets: undefined });
    const reopened = limitResetsPatch(
      { pending_api_error: true, limit_resets: [reset] },
      [banner(weekly, now - 120_000), { role: "user", content: "go on", timestamp: now - 60_000 }, banner(session, now)],
      { pending: true, liftedAt: now - 60_000, now },
    );
    expect(reopened).toEqual({ limit_resets: [], session_limit: { until: window, at: now } });
  });

  test("a park stamped before the field existed keeps scanning its tail", () => {
    expect(limitResetsPatch({ pending_api_error: true }, [banner(weekly, now)], { pending: true, liftedAt: 0, now })).toBeNull();
  });

  test("spendCapsOf reads the stored list without touching messages", async () => {
    const db = makeFakeDb({
      conversations: [{ _id: "c1", user_id: "users_a", pending_api_error: true, pending_api_error_kind: "limit", limit_resets: [reset, now - 1] }],
      messages: [{ _id: "m1", conversation_id: "c1", role: "assistant", content: "You've hit your weekly limit · resets Nov 20, 7pm (UTC)", timestamp: now - 60_000 }],
    });
    expect(await spendCapsOf({ db }, "users_a" as any, now)).toEqual([reset]);
  });
});
