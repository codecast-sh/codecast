import { describe, expect, test } from "bun:test";
import { withRunways } from "./runwayRows.js";
import {
  buildAccountUsage,
  buildUsageReport,
  renderAccountUsage,
  describeRecovery,
  loadLocalUsageProfiles,
  renderUsageReport,
  USAGE_WARN_PERCENT,
  withServerPoolMeters,
} from "./usageCommand";
import { parseUsageResponse } from "./ccAccounts";
import { poolShown } from "./poolDisplay";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const now = 1_800_000_000_000;
const H = 60 * 60 * 1000;
const c = { dim: "", reset: "", cyan: "", red: "", yellow: "", green: "" };

describe("buildUsageReport", () => {
  test("the 2026-08-15 shape: 5h pegged, 7d comfortable — reports the session window and its reset", () => {
    const profiles = [
      {
        name: "work",
        email: "w@x.com",
        active: true,
        usage: {
          fetched_at: now - 4 * 60_000,
          session: { percent: 100, resets_at: now + 1.5 * H },
          weekly: { percent: 39, resets_at: now + 12 * H },
        },
      },
      { name: "spare", email: "s@x.com", usage: { fetched_at: now - 60_000, session: { percent: 0 }, weekly: { percent: 20 } } },
    ];
    const r = buildUsageReport(profiles, now, { auto_switch: false, auto_continue: true });
    expect(r.active?.name).toBe("work");
    expect(r.worst).toBe(100);
    expect(r.exhausted).toBe(true);
    expect(r.next_reset).toBe(now + 1.5 * H);
    expect(r.fallbacks.map((f) => f.name)).toEqual(["spare"]);
    expect(describeRecovery(r)).toContain("resume on their own when the window resets");
    expect(describeRecovery(r)).toContain("next reset in 1h 30m");
    expect(describeRecovery(r)).toContain("(auto-switch off)");
  });

  test("auto-switch on with a fallback: describes the hop; no fallback: falls back to the resume story", () => {
    const active = {
      name: "work",
      email: "w@x.com",
      active: true,
      usage: { fetched_at: now, session: { percent: 90, resets_at: now + H } },
    };
    const withSpare = buildUsageReport(
      [active, { name: "spare", email: "s@x.com", usage: { fetched_at: now, session: { percent: 5 } } }],
      now,
      { auto_switch: true, auto_continue: true },
    );
    expect(describeRecovery(withSpare)).toContain("auto-switch hops to the best of 1 saved account(s)");
    const alone = buildUsageReport([active], now, { auto_switch: true, auto_continue: true });
    expect(describeRecovery(alone)).toContain("resume on their own");
    expect(describeRecovery(alone)).toContain("no other saved account with headroom");
    const nothing = buildUsageReport([active], now, { auto_switch: false, auto_continue: false });
    expect(describeRecovery(nothing)).toContain("park until you continue them");
    const unknown = buildUsageReport([active], now, null);
    expect(describeRecovery(unknown)).toContain("recovery flags unknown");
  });

  test("a window that rolled after the last reading is unmeasured and never sets next_reset; a pegged fallback is excluded", () => {
    const r = buildUsageReport(
      [
        {
          name: "work",
          email: "w@x.com",
          active: true,
          usage: { fetched_at: now - 6 * H, session: { percent: 100, resets_at: now - H }, weekly: { percent: 30 } },
        },
        { name: "pegged", email: "p@x.com", usage: { fetched_at: now, weekly: { percent: 100, resets_at: now + H } } },
      ],
      now,
      null,
    );
    expect(r.active?.windows[0]).toMatchObject({ label: "Session (5h)", percent: null, rolled: true });
    expect(r.active).toMatchObject({ reading: "unknown" });
    expect(r.worst).toBeNull();
    expect(r.exhausted).toBeNull();
    expect(r.next_reset).toBeUndefined();
    expect(r.fallbacks).toEqual([]);
  });

  test("a window read after it rolled keeps reading 0 and a known row", () => {
    const r = buildUsageReport([{ name: "work", active: true, usage: { fetched_at: now - H / 2, session: { percent: 0, resets_at: now - H }, weekly: { percent: 30, resets_at: now + H } } }], now, null);
    expect(r.active).toMatchObject({ reading: "known" });
    expect(r.active?.windows[0]).toMatchObject({ percent: 0, rolled: true });
    expect(r.worst).toBe(30);
    expect(r.exhausted).toBe(false);
    expect(renderUsageReport(r, c)).toContain("Session (5h)   reset");
  });

  describe("the default report reads a stale or failed reading like the rows do", () => {
    // 48h-old snapshot at 100% of a week that reset 24h ago, the poll failing on 401
    const old = { fetched_at: now - 48 * H, weekly: { percent: 100, resets_at: now - 24 * H } };
    const failing = { retry_at: now + H, failures: 4, reason: "HTTP 401", failed_at: now - 60_000, status: 401 };

    test("the maintainer's case is unknown with the failing poll, not worst 0 and not exhausted false", () => {
      const r = buildUsageReport([{ name: "w", email: "w@x.com", active: true, usage: old, retry: failing }], now, null);
      expect(r.active).toMatchObject({ reading: "unknown" });
      expect(r.active?.reason).toContain("HTTP 401");
      expect(r.active?.windows.map((w) => w.percent)).toEqual([null]);
      expect(r.worst).toBeNull();
      expect(r.exhausted).toBeNull();
      const json = JSON.parse(JSON.stringify(r));
      expect(json.active.reading).toBe("unknown");
      expect(json.worst).toBeNull();
      const text = renderUsageReport(r, c);
      expect(text).toContain("unknown: ");
      expect(text).toContain("HTTP 401");
      expect(text).not.toContain("0%");
    });

    test("an unknown reading carries no extra-spend percent and no next reset either", () => {
      const usage = { ...old, session: { percent: 90, resets_at: now + 2 * H }, extra: { enabled: true, percent: 80, limit: 100, used: 80 } };
      const live = buildUsageReport([{ name: "w", active: true, usage: { ...usage, fetched_at: now - 60_000 } }], now, null);
      expect(live.active?.extra).toMatchObject({ percent: 80, used: 80 });
      expect(live.next_reset).toBe(now + 2 * H);
      const r = buildUsageReport([{ name: "w", email: "w@x.com", active: true, usage, retry: failing }], now, null);
      expect(r.active?.reading).toBe("unknown");
      expect(r.active?.extra).toBeUndefined();
      expect(r.next_reset).toBeUndefined();
      const json = JSON.parse(JSON.stringify(r));
      expect(json.active.extra).toBeUndefined();
      expect(json.next_reset).toBeUndefined();
      const text = renderUsageReport(r, c);
      expect(text).not.toContain("Extra spend");
      expect(text).not.toContain("80%");
      expect(text).not.toContain("next reset");
    });

    test("without a failing poll the reason names the window that reset after the reading", () => {
      const r = buildUsageReport([{ name: "w", active: true, usage: old }], now, null);
      expect(r.active?.reason).toContain("reset after the last reading");
      expect(r.worst).toBeNull();
      expect(r.exhausted).toBeNull();
    });

    test("a live window at its limit still says exhausted beside an unmeasured one", () => {
      const usage = { fetched_at: now - 6 * H, session: { percent: 100, resets_at: now + 2 * H }, weekly: { percent: 90, resets_at: now - H } };
      const r = buildUsageReport([{ name: "w", active: true, usage }], now, null);
      expect(r.active).toMatchObject({ reading: "known" });
      expect(r).toMatchObject({ worst: 100, exhausted: true });
    });

    test("an active account the daemon has not read is unknown too", () => {
      const r = buildUsageReport([{ name: "w", active: true }], now, null);
      expect(r.active).toMatchObject({ reading: "unknown" });
      expect(r.worst).toBeNull();
    });
  });

  test("no active account renders the waiting note", () => {
    const r = buildUsageReport([], now, null);
    expect(r.active).toBeNull();
    expect(renderUsageReport(r, c)).toContain("No active Claude account with usage data yet");
    expect(USAGE_WARN_PERCENT).toBe(85);
  });
});

describe("fallbacks show what the rows show", () => {
  const live = (p: number) => ({ fetched_at: now - 60_000, session: { percent: p, resets_at: now + 2 * H }, weekly: { percent: 5, resets_at: now + 30 * H } });
  const active = { name: "work", email: "w@x.com", active: true, usage: { ...live(100) } };
  const failing = { retry_at: now + H, failures: 3, reason: "HTTP 401", failed_at: now - 1000 };

  test("a fallback whose poll is failing shows no percent and is labeled as unread, in the same order the switcher gives", () => {
    const report = buildUsageReport([active, { name: "b", email: "b@x.com", usage: live(12), retry: failing }, { name: "c", email: "c@x.com", usage: live(40) }], now, { auto_switch: true, auto_continue: true });
    expect(report.fallbacks.map((f) => f.name)).toEqual(["b", "c"]);
    expect(report.fallbacks[0]).toMatchObject({ name: "b", worst: null, reading: "unknown" });
    expect(report.fallbacks[1]).toMatchObject({ name: "c", worst: 40, reading: "known" });
    const sentence = describeRecovery(report);
    expect(sentence).not.toContain("12%");
    expect(sentence).toContain("best: b (no usage reading)");
    // the rows agree
    expect(buildAccountUsage([{ name: "b", email: "b@x.com", usage: live(12), retry: failing }], now)[0]).toMatchObject({ reading: "unknown", worst: null });
  });

  test("the footer under --all names the same best account as the default report, failing poll or not", () => {
    const profiles = [active, { name: "b", email: "b@x.com", usage: live(12), retry: failing }, { name: "c", email: "c@x.com", usage: live(40) }];
    const report = buildUsageReport(profiles, now, { auto_switch: true, auto_continue: true });
    expect(describeRecovery(report)).toContain("best: b (no usage reading)");
    const rows = buildAccountUsage(profiles, now);
    // the switcher's own order, which never sees the failing poll
    expect(rows.map((r) => [r.name, r.switch_rank])).toEqual([["work", undefined], ["b", 1], ["c", 2]]);
    const text = renderAccountUsage(rows, now, c);
    expect(text).toContain("work is spent; sessions parked on a limit continue now on b (no usage reading)");
    expect(text).toContain("cast accounts use b --continue");
    expect(text).not.toContain("cast accounts use c");
  });

  test("a fallback with a reading keeps its percent", () => {
    const report = buildUsageReport([active, { name: "c", email: "c@x.com", usage: live(40) }], now, { auto_switch: true, auto_continue: true });
    expect(report.fallbacks[0]).toMatchObject({ worst: 40, reading: "known" });
    expect(describeRecovery(report)).toContain("best: c at 40%");
  });
});

describe("a stuck usage poll (ct-49527)", () => {
  const active = {
    name: "work",
    email: "w@x.com",
    active: true,
    usage: { fetched_at: now - 40 * 60_000, session: { percent: 42, resets_at: now + H } },
  };

  test("says why the reading is old and when the poll tries again", () => {
    const retry = {
      retry_at: now + 9 * 60_000,
      failures: 4,
      reason: "usage endpoint 429",
      failed_at: now - 60_000,
      status: 429,
      retry_after: true,
    };
    const r = buildUsageReport([{ ...active, retry }], now, { auto_switch: true, auto_continue: true });
    const out = renderUsageReport(r, c);
    expect(out).toContain("usage poll failing");
    expect(out).toContain("usage endpoint 429");
    expect(out).toContain("(4 in a row)");
    expect(out).toContain("next try in 9m");
    expect(out).toContain("as the endpoint asked");
  });

  test("stays silent while the poll is healthy", () => {
    const r = buildUsageReport([active], now, { auto_switch: true, auto_continue: true });
    expect(renderUsageReport(r, c)).not.toContain("usage poll failing");
  });
});

describe("auto-switch ranking vs extra spend", () => {
  test("does not hop to a stale rolled snapshot that displays as 2% used", () => {
    const active = {
      name: "work",
      email: "w@x.com",
      active: true,
      usage: {
        fetched_at: now,
        session: { percent: 16, resets_at: now + H },
        weekly: { percent: 42, resets_at: now + 48 * H },
        weekly_scoped: { percent: 77, resets_at: now + 48 * H, label: "Fable" },
      },
    };
    const staleRolled = {
      name: "stale",
      email: "stale@x.com",
      usage: {
        fetched_at: now - 6 * H,
        session: { percent: 2, resets_at: now + H },
        weekly: { percent: 54, resets_at: now - 3 * H },
        weekly_scoped: { percent: 100, resets_at: now - 3 * H, label: "Fable" },
      },
    };
    const known = {
      name: "known",
      email: "known@x.com",
      usage: {
        fetched_at: now - 60_000,
        session: { percent: 0, resets_at: now + H },
        weekly: { percent: 37, resets_at: now + 48 * H },
        weekly_scoped: { percent: 69, resets_at: now + 48 * H, label: "Fable" },
      },
    };
    const r = buildUsageReport([active, staleRolled, known], now, { auto_switch: true, auto_continue: true });
    expect(r.fallbacks.map((f) => f.name)).toEqual(["known", "stale"]);
    // The account's own week, not its Fable week (limitWindows).
    expect(r.fallbacks[0].worst).toBe(37);
    expect(r.fallbacks[1].worst).toBeNull();
    expect(describeRecovery(r)).toContain("best: known at 37%");
  });

  test("prints extra spend dollars when the cap is reached", () => {
    const r = buildUsageReport(
      [
        {
          name: "acme",
          email: "u@x.com",
          active: true,
          usage: {
            fetched_at: now,
            weekly_scoped: { percent: 100, resets_at: now + H, label: "Fable" },
            extra: { percent: 100, enabled: false, limit: 70000, used: 72740, spend_limit_reached: true },
          },
        },
      ],
      now,
      { auto_switch: true, auto_continue: true },
    );
    const out = renderUsageReport(r, c);
    expect(out).toContain("Extra spend");
    expect(out).toContain("$72,740 / $70,000");
    expect(out).toContain("cap reached");
  });
});

describe("cast usage --all", () => {
  test("one row per saved account with its windows, its status, and whether auto-switch could land there", () => {
    const usage = (session: number, weekly: number) => ({ fetched_at: now - 60_000, session: { percent: session, resets_at: now + 2 * H }, weekly: { percent: weekly, resets_at: now + 30 * H } });
    const rows = buildAccountUsage([
      { name: "work", email: "w@x.com", active: true, usage: usage(70, 34) },
      { name: "spare", email: "s@x.com", usage: usage(0, 20) },
      { name: "pegged", email: "p@x.com", usage: usage(100, 31) },
      { name: "dead", email: "d@x.com", usage: usage(0, 10), login_expired_at: now - H },
      { name: "kept", email: "k@x.com", usage: usage(0, 5), reserved_for: "reviews" },
      { name: "new", email: "n@x.com" },
    ], now);
    expect(rows.map((r) => [r.name, r.status, r.switch_target])).toEqual([
      ["work", "active", false],
      ["spare", "headroom", true],
      ["pegged", "exhausted", false],
      ["dead", "login expired", false],
      ["kept", "reserved", false],
      ["new", "no data", true],
    ]);
    expect(rows[0]!.windows.map((w) => [w.label, Math.round(w.percent ?? NaN)])).toEqual([["Session (5h)", 70], ["Week (7d)", 34]]);
    const text = renderAccountUsage(rows, now, c);
    expect(text.split("\n")[0]).toContain("Session (5h) 70% 2h");
    expect(text).toContain("2 of 6 accounts are auto-switch targets");
    expect(text).toContain("continue now on work, the account in use");
    expect(text).toContain("cast accounts continue --yes --include-subagents");
    expect(text).not.toContain("cast accounts use spare");
  });

  test("names another account only when the one in use is spent", () => {
    const usage = (session: number) => ({ fetched_at: now - 60_000, session: { percent: session, resets_at: now + 2 * H }, weekly: { percent: 20, resets_at: now + 30 * H } });
    const rows = buildAccountUsage([
      { name: "work", email: "w@x.com", active: true, usage: usage(100) },
      { name: "spare", email: "s@x.com", usage: usage(0) },
    ], now);
    const text = renderAccountUsage(rows, now, c);
    expect(text).toContain("work is spent");
    expect(text).toContain("cast accounts use spare --continue --yes --include-subagents");
  });
});

describe("the footer under the Claude rows", () => {
  const live = (session: number) => ({ fetched_at: now - 60_000, session: { percent: session, resets_at: now + 2 * H }, weekly: { percent: 20, resets_at: now + 30 * H } });
  const failing = { retry_at: now + H, failures: 3, reason: "HTTP 401", failed_at: now - 1000 };

  test("an unknown account in use is not called spent and no switch is claimed", () => {
    const rows = buildAccountUsage([
      { name: "work", email: "w@x.com", active: true, usage: live(10), retry: failing },
      { name: "spare", email: "s@x.com", usage: live(0) },
    ], now);
    expect(rows[0]).toMatchObject({ reading: "unknown", has_room: null });
    const text = renderAccountUsage(rows, now, c);
    expect(text).not.toContain("spent");
    expect(text).not.toContain("continue now on");
    expect(text).not.toContain("cast accounts use");
  });

  test("a spent account in use still names the best target", () => {
    const text = renderAccountUsage(buildAccountUsage([
      { name: "work", email: "w@x.com", active: true, usage: live(100) },
      { name: "spare", email: "s@x.com", usage: live(0) },
    ], now), now, c);
    expect(text).toContain("work is spent; sessions parked on a limit continue now on spare");
  });

  test("an account in use the daemon has never read makes no claim about where sessions go", () => {
    const rows = buildAccountUsage([
      { name: "work", email: "w@x.com", active: true },
      { name: "spare", email: "s@x.com", usage: live(0) },
    ], now);
    expect(rows[0]).toMatchObject({ reading: "unknown", has_room: true });
    const text = renderAccountUsage(rows, now, c);
    expect(text).toContain("no usage reading");
    expect(text).not.toContain("continue now on");
    expect(text).not.toContain("spent");
  });

  test("a target with no reading is labeled as such, in the count and as where sessions go", () => {
    const rows = buildAccountUsage([
      { name: "work", email: "w@x.com", active: true, usage: live(100) },
      { name: "new", email: "n@x.com" },
    ], now);
    const text = renderAccountUsage(rows, now, c);
    expect(text).toContain("1 of 2 accounts are auto-switch targets now (no data, reachable, not reserved)");
    expect(text).toContain("continue now on new (no usage reading)");
    expect(text).toContain("cast accounts use new --continue");
  });

  test("a mix of headroom and no data lists both, and the account with a reading comes first", () => {
    const rows = buildAccountUsage([
      { name: "work", email: "w@x.com", active: true, usage: live(100) },
      { name: "new", email: "n@x.com" },
      { name: "spare", email: "s@x.com", usage: live(100 - 1) },
    ], now);
    const text = renderAccountUsage(rows, now, c);
    expect(text).toContain("2 of 3 accounts are auto-switch targets now (no data or headroom, reachable, not reserved)");
    expect(text).toContain("continue now on spare, workers included");
  });
});

describe("cast usage --all --json row shape", () => {
  const usage = { fetched_at: now - 60_000, session: { percent: 70, resets_at: now + 2 * H }, weekly: { percent: 34, resets_at: now + 30 * H } };

  test("a Claude row keeps every field it had and gains provider, session and weekly slots", () => {
    const [row] = buildAccountUsage([{ name: "work", email: "w@x.com", active: true, usage }], now);
    expect(row).toMatchObject({
      name: "work",
      email: "w@x.com",
      active: true,
      status: "active",
      switch_target: false,
      has_room: true,
      worst: 70,
      fetched_at: usage.fetched_at,
      provider: "claude",
      reading: "known",
      session: { percent: 70, resets_at: now + 2 * H },
      weekly: { percent: 34, resets_at: now + 30 * H },
    });
    expect(row!.windows.map((w) => w.label)).toEqual(["Session (5h)", "Week (7d)"]);
    expect(row).not.toHaveProperty("monthly");
    expect(row).not.toHaveProperty("reason");
  });

  test("a window that rolled after the last reading is unmeasured: no percent, never 0", () => {
    const [row] = buildAccountUsage([{ name: "w", usage: { fetched_at: now - 6 * H, session: { percent: 90, resets_at: now - H }, weekly: { percent: 40, resets_at: now + H } } }], now);
    expect(row).toMatchObject({ reading: "unknown", worst: null });
    expect(row).not.toHaveProperty("session");
    expect(row).not.toHaveProperty("weekly");
    expect(row!.windows.find((w) => w.label.startsWith("Session"))).toMatchObject({ percent: null, rolled: true });
  });

  test("worst is the account's own session and week, as before: a model-scoped week is listed but does not set it", () => {
    const [row] = buildAccountUsage([{ name: "w", usage: { fetched_at: now - 60_000, session: { percent: 5, resets_at: now + H }, weekly: { percent: 37, resets_at: now + 48 * H }, weekly_scoped: { percent: 100, resets_at: now + 48 * H, label: "Fable" } } }], now);
    expect(row).toMatchObject({ reading: "known", status: "headroom", worst: 37, has_room: true });
    expect(row!.windows.map((w) => [w.label, w.percent])).toEqual([["Session (5h)", 5], ["Week (7d)", 37], ["Fable (7d)", 100]]);
  });

  test("a row with only a model-scoped window has no worst, not that window's percent", () => {
    const [row] = buildAccountUsage([{ name: "w", usage: { fetched_at: now - 60_000, weekly_scoped: { percent: 100, resets_at: now + 48 * H, label: "Fable" } } }], now);
    expect(row).toMatchObject({ reading: "known", status: "headroom", has_room: true, worst: null });
    expect(row!.windows.map((w) => [w.label, w.percent])).toEqual([["Fable (7d)", 100]]);
  });

  // The old code also read 0 here, so this does not prove the new rule. It guards the other side of it: a window read AFTER its reset is measured, and must not be nulled.
  test("a reading taken after the window rolled stays a measured 0, not a null", () => {
    const [row] = buildAccountUsage([{ name: "w", usage: { fetched_at: now - H / 2, session: { percent: 0, resets_at: now - H }, weekly: { percent: 40, resets_at: now + H } } }], now);
    expect(row).toMatchObject({ reading: "known", worst: 40, status: "headroom" });
    expect(row!.windows.map((w) => w.percent)).toEqual([0, 40]);
    expect(row!.session).toEqual({ percent: 0, resets_at: now - H });
  });

  describe("a stale or failed reading", () => {
    // 48h-old snapshot at 100% of a week that reset 24h ago
    const old = { fetched_at: now - 48 * H, weekly: { percent: 100, resets_at: now - 24 * H } };
    const rowOf = (p: Record<string, unknown>) => buildAccountUsage([{ name: "w", email: "w@x.com", ...p }], now)[0]!;
    const unknownShape = (r: ReturnType<typeof rowOf>) => {
      expect(r.reading).toBe("unknown");
      expect(r.status).toBe("no data");
      expect(r.has_room).toBeNull();
      expect(r.worst).toBeNull();
      expect(r).not.toHaveProperty("weekly");
      expect(r.windows[0]).toMatchObject({ percent: null });
      // a reset time from the same stale snapshot is no more a fact than its percent
      expect(r.windows.some((w) => w.resets_at !== undefined)).toBe(false);
    };

    test("the weekly window that reset after the last reading is unknown, not 0% with headroom", () => {
      const r = rowOf({ usage: old });
      unknownShape(r);
      expect(r.reason).toContain("Week (7d)");
      expect(r.reason).toContain("reset after the last reading");
    });

    test("the same snapshot with the poll failing on 401 names the poll", () => {
      const r = rowOf({ usage: old, retry: { retry_at: now + H, failures: 4, reason: "HTTP 401", failed_at: now - 60_000, status: 401 } });
      unknownShape(r);
      expect(r.reason).toContain("HTTP 401");
    });

    test("a failing poll makes even a still-current snapshot unknown", () => {
      const live = { fetched_at: now - 3 * H, weekly: { percent: 20, resets_at: now + 24 * H } };
      const r = rowOf({ usage: live, retry: { retry_at: now + H, failures: 1, reason: "HTTP 429", failed_at: now - 60_000 } });
      expect(r.reading).toBe("unknown");
      expect(r.reason).toContain("HTTP 429");
      expect(r.has_room).toBeNull();
      expect(r.status).toBe("no data");
    });

    test("a failure with no failed_at counts as newer than the reading", () => {
      const live = { fetched_at: now - 60_000, weekly: { percent: 20, resets_at: now + 24 * H } };
      const r = rowOf({ usage: live, retry: { retry_at: now + H, failures: 2, reason: "HTTP 500" } });
      expect(r).toMatchObject({ reading: "unknown", has_room: null });
      expect(r.reason).toContain("HTTP 500");
    });

    test("a failure older than the reading does not hide it", () => {
      const live = { fetched_at: now - 60_000, weekly: { percent: 20, resets_at: now + 24 * H } };
      const r = rowOf({ usage: live, retry: { retry_at: now + H, failures: 1, reason: "HTTP 429", failed_at: now - H } });
      expect(r).toMatchObject({ reading: "known", status: "headroom", has_room: true });
    });

    test("one unmeasured window makes the row unknown, and an unknown row carries no percent at all", () => {
      const r = rowOf({ usage: { fetched_at: now - 6 * H, session: { percent: 40, resets_at: now + 2 * H }, weekly: { percent: 90, resets_at: now - H } } });
      expect(r).toMatchObject({ reading: "unknown", status: "no data", has_room: null, worst: null });
      expect(r.windows.map((w) => w.percent)).toEqual([null, null]);
      expect(r).not.toHaveProperty("session");
      expect(r).not.toHaveProperty("weekly");
    });

    test("a live window at its limit still says exhausted next to an unmeasured one", () => {
      const r = rowOf({ usage: { fetched_at: now - 6 * H, session: { percent: 100, resets_at: now + 2 * H }, weekly: { percent: 90, resets_at: now - H } } });
      expect(r).toMatchObject({ reading: "known", status: "exhausted", has_room: false, worst: 100 });
      expect(r).not.toHaveProperty("weekly");
    });

    test("the human listing says unknown with the reason and never headroom or 0%", () => {
      const text = renderAccountUsage(buildAccountUsage([{ name: "w", email: "w@x.com", usage: old, retry: { retry_at: now + H, failures: 4, reason: "HTTP 401", failed_at: now - 60_000 } }], now), now, c).split("\n")[0]!;
      expect(text).toContain("unknown: ");
      expect(text).toContain("HTTP 401");
      expect(text).not.toContain("headroom");
      expect(text).not.toContain("0%");
    });
  });

  test("an account with no reading is unknown with a reason, never a percent", () => {
    const [row] = buildAccountUsage([{ name: "new", email: "n@x.com" }], now);
    expect(row).toMatchObject({ provider: "claude", reading: "unknown", status: "no data", worst: null });
    expect(row!.reason).toContain("no usage reading");
    expect(row).not.toHaveProperty("session");
    expect(row).not.toHaveProperty("weekly");
    expect(row!.windows).toEqual([]);
  });

  test("a failing poll is named in the reason", () => {
    const [row] = buildAccountUsage([{ name: "new", retry: { retry_at: now + H, failures: 3, reason: "HTTP 429", failed_at: now } }], now);
    expect(row!.reading).toBe("unknown");
    expect(row!.reason).toContain("HTTP 429");
  });

  test("a reading with no windows in it is unknown, not an empty bar", () => {
    const [row] = buildAccountUsage([{ name: "bare", usage: { fetched_at: now } }], now);
    expect(row!.reading).toBe("unknown");
    expect(row!.reason).toContain("no limit windows");
  });
});

describe("pool copies read the server's meter", () => {
  const week = (percent: number, fetched_at: number) => ({ fetched_at, session: { percent: 0, resets_at: now + 2 * H }, weekly: { percent, resets_at: now + 30 * H } });

  // jx7bvat:484: every pool-* row read "no usage reading from the daemon yet" and counted as an auto-switch target,
  // because this machine's daemon never polls a copy it is not running.
  test("a copy takes the meter auto-switch ranks it on, so a spent one is no longer a switch target", () => {
    const profiles = withServerPoolMeters(
      [
        { name: "work", email: "w@x.com", active: true, usage: week(40, now - 60_000) },
        { name: "pool-arc", email: "arc@x.com", pool_share_id: "sh1" },
        { name: "pool-riley", email: "riley@x.com", pool_share_id: "sh2" },
      ],
      [
        { name: "pool-arc", pool_share_id: "sh1", usage: week(100, now - 5 * 60_000) },
        { name: "pool-riley", pool_share_id: "sh2", usage: week(12, now - 5 * 60_000) },
      ],
    );
    const rows = buildAccountUsage(profiles, now);
    // A copy's row never spells the address its profile name was built from (see poolShown).
    expect(rows.map((r) => [r.name, r.status, r.switch_target])).toEqual([
      ["work", "active", false],
      ["shared by a teammate (sh1)", "exhausted", false],
      ["shared by a teammate (sh2)", "headroom", true],
    ]);
    expect(rows[2].reason).toBeUndefined();
  });

  test("the server's answer replaces the local one, and a copy it no longer lists is gone", () => {
    const own = { name: "spare", email: "s@x.com", usage: week(20, now - H) };
    const probed = { name: "pool-arc", email: "arc@x.com", pool_share_id: "sh1", usage: week(30, now - 60_000), retry: { failures: 2, failed_at: now - H, retry_at: now + H, reason: "429" } };
    const unread = { name: "pool-cam", email: "cam@x.com", pool_share_id: "sh2", usage: week(90, now - 2 * H) };
    const gone = { name: "pool-old", email: "old@x.com", pool_share_id: "sh9" };
    const out = withServerPoolMeters([own, probed, unread, gone], [
      { name: "pool-arc", pool_share_id: "sh1", usage: week(80, now - H) },
      { name: "pool-cam", pool_share_id: "sh2", usage: null },
    ]);
    expect(out[0]).toBe(own);
    expect(out.slice(1)).toEqual([
      { name: "pool-arc", email: "arc@x.com", pool_share_id: "sh1", usage: week(80, now - H) },
      { name: "pool-cam", email: "cam@x.com", pool_share_id: "sh2" },
    ]);
  });

  test("a login saved here takes the server's reading only when it is newer, as a refusal elsewhere is", () => {
    const full = { fetched_at: now - 60_000, session: { percent: 100, resets_at: now + H } };
    const saved = (fetched_at: number) => ({ name: "spare", email: "s@x.com", usage: week(20, fetched_at) });
    const read = (p: any, usage: any) => withServerPoolMeters([p], [{ name: p.name, email: p.email, usage }])[0];
    expect(buildAccountUsage([read(saved(now - H), full)!], now)[0]).toMatchObject({ status: "exhausted", switch_target: false });
    const fresh = saved(now);
    expect(read(fresh, full)).toEqual(fresh);
    expect(read({ name: "(active login)", email: "a@x.com", active: true }, full)?.usage).toBe(full as any);
  });

  test("a newer reading of the week alone keeps the server's 5 hour refusal, until it resets", () => {
    const server = { fetched_at: now - 5000, session: { percent: 100, resets_at: now + H } };
    const weekOnly = parseUsageResponse({
      seven_day: { utilization: 10, resets_at: new Date(now + 90 * H).toISOString() },
      extra_usage: { is_enabled: true, utilization: 5 },
    }, now);
    const read = (usage: any, at = now) => withServerPoolMeters([
      { name: "spare", email: "s@x.com", usage },
      { name: "other", email: "o@x.com", usage: week(20, now) },
    ], [{ name: "spare", email: "s@x.com", usage: server }], at);
    const targets = (profiles: any[], at = now) => buildAccountUsage(profiles, at).filter((r) => r.switch_target).map((r) => r.name);
    expect(targets(read(weekOnly))).toEqual(["other"]);
    expect(read(weekOnly)[0]!.usage?.weekly?.percent).toBe(10);
    expect(read(weekOnly, now + H)[0]!.usage?.session).toBeUndefined();
    expect(targets(read({ ...weekOnly, session: { percent: 5, resets_at: now + 4 * H } }))).toContain("spare");
    // The other way round: a server reading of the week alone does not drop the window measured here.
    const here = { fetched_at: now - 6000, session: { percent: 100, resets_at: now + H } };
    expect(withServerPoolMeters([{ name: "spare", email: "s@x.com", usage: here }], [{ name: "spare", email: "s@x.com", usage: weekOnly as any }], now)[0]!.usage?.session?.percent).toBe(100);
  });

  test("a name now on another account does not take the reading of the one it was on", () => {
    const full = { fetched_at: now, session: { percent: 100, resets_at: now + H } };
    const login = { name: "(active login)", email: "new@x.com", active: true, usage: week(10, now - H) };
    const copy = { name: "pool-arc", email: "arc@x.com", pool_share_id: "sh2" };
    expect(withServerPoolMeters([login, copy], [
      { name: "(active login)", email: "old@x.com", usage: full },
      { name: "pool-arc", pool_share_id: "sh1", usage: full },
    ])).toEqual([login]);
  });

  test("both reports name the account the server would pick, the one with fewer machines on it", () => {
    const profiles = withServerPoolMeters([
      { name: "work", email: "w@x.com", active: true, usage: { fetched_at: now, session: { percent: 100, resets_at: now + H } } },
      { name: "busy", email: "b@x.com", usage: week(10, now) },
      { name: "idle", email: "i@x.com", usage: week(20, now) },
    ], [
      { name: "busy", email: "b@x.com", usage: null, on_machines: 6 },
      { name: "idle", email: "i@x.com", usage: null, on_machines: 0 },
    ]);
    expect(buildUsageReport(profiles, now, null).fallbacks.map((f) => f.name)).toEqual(["idle", "busy"]);
    const rows = buildAccountUsage(profiles, now);
    expect(rows.map((r) => [r.name, r.switch_rank])).toEqual([["work", undefined], ["busy", 2], ["idle", 1]]);
    expect(renderAccountUsage(rows, now, c)).toContain("cast accounts use idle --continue");
  });

  test("when the server cannot be asked, each copy says so instead of blaming the daemon", () => {
    const rows = buildAccountUsage(withServerPoolMeters(
      [{ name: "pool-arc", email: "arc@x.com", pool_share_id: "sh1" }, { name: "spare", email: "s@x.com" }],
      { error: "fetch failed" },
    ), now);
    expect(rows[0]!.reason).toBe("the pool meter could not be read from the server: fetch failed");
    expect(rows[1]!.reason).toBe("no usage reading from the daemon yet");
  });
});

describe("a pooled copy never prints the address its owner hides", () => {
  const colors = c;
  const copy = { name: "pool-mia.cole", email: "mia.cole@example.dev", active: true, pool_share_id: "share-ab12cd", pool_contributor: "Mia" };

  test("the active row, the fallbacks and the account rows name the share by who shared it", () => {
    const out = renderUsageReport(buildUsageReport([copy, { ...copy, name: "pool-mia.cole-2", active: false }], now, null), colors);
    expect(out).not.toContain("mia.cole");
    expect(out).not.toContain("example.dev");
    expect(out).toContain("shared by Mia (ab12cd)");
    const rows = buildAccountUsage([copy], now);
    expect(JSON.stringify(rows)).not.toContain("mia");
    expect(rows[0].name).toBe("shared by Mia (ab12cd)");
  });

  test("a copy whose sharer shows the login reads as it did, in the report and in the account rows", () => {
    const shown = { ...copy, pool_hidden: false };
    expect(renderUsageReport(buildUsageReport([shown], now, null), colors)).toContain("pool-mia.cole");
    expect(buildAccountUsage([shown], now)[0].name).toBe("pool-mia.cole");
  });

  test("the server's label stands for a hidden copy, and a copy whose sharer shows the login is untouched", () => {
    expect(poolShown({ ...copy, pool_hidden: true, pool_label: "pool-mia-ab12cd" })).toEqual({ name: "pool-mia-ab12cd", email: undefined });
    expect(poolShown({ ...copy, pool_hidden: false })).toEqual({ name: "pool-mia.cole", email: "mia.cole@example.dev" });
    expect(poolShown({ name: "work", email: "w@x.com" })).toEqual({ name: "work", email: "w@x.com" });
    expect(poolShown({ ...copy, pool_contributor: "mia@example.dev" }).name).toBe("shared by a teammate (ab12cd)");
  });
});

describe("the saved profiles a usage report reads", () => {
  test("a pooled copy brings the server's word on its login and its label, so a shown login reads as it did", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-pool-"));
    const was = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = dir;
    try {
      const copy = { pool_share_id: "share-ab12cd", pool_contributor: "Mia" };
      fs.writeFileSync(path.join(dir, "cc-accounts.json"), JSON.stringify({ profiles: {
        "pool-mia.cole": { email: "mia.cole@example.dev", ...copy, pool_hidden: true, pool_label: "pool-mia-ab12cd" },
        "pool-zed": { email: "zed@example.dev", ...copy, pool_hidden: false },
      } }));
      const rows = loadLocalUsageProfiles(null);
      expect(poolShown(rows.find((r) => r.name === "pool-mia.cole")!)).toEqual({ name: "pool-mia-ab12cd", email: undefined });
      expect(poolShown(rows.find((r) => r.name === "pool-zed")!)).toEqual({ name: "pool-zed", email: "zed@example.dev" });
    } finally {
      if (was === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = was;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the runway under each provider's accounts", () => {
  const week = (percent: number, hours: number) => ({ fetched_at: now, weekly: { percent, resets_at: now + hours * H } });
  const account = (label: string, usage: any, state: any = "usable") => ({ key: label, label, state, usage });
  const rows = buildAccountUsage([{ name: "work", email: "w@x.com", active: true, usage: week(60, 100) }], now);
  const pace = { week: 4, session: 0, since: now - 24 * H };

  test("says when they run out, when a reset helps, and how to add one", () => {
    const got = withRunways(rows, [{ provider: "claude", accounts: [account("w@x.com", week(60, 100)), account("k@x.com", week(0, 100), "reserved")], pace, line: [] }], now);
    expect(got[0]!.pool_runway).toMatchObject({ state: "short", accounts: 1, with_room: 1 });
    expect(got[0]!.pool_runway).not.toHaveProperty("line");
    expect(renderAccountUsage(got, now, c)).toContain("Runway: 1 of 1 account with room; at the last day's pace they run out in 10h, and the next reset that helps is in 4d. Add an account: Settings > Account pool");
  });

  test("an account with no recent reading is said to be unread, never full", () => {
    const of = (accounts: any[]) => withRunways(rows, [{ provider: "claude", accounts, pace, line: [] }], now);
    const alone = of([account("w@x.com", null)]);
    expect(alone[0]!.pool_runway).toMatchObject({ state: "unknown", accounts: 1, with_room: 0, unread: 1 });
    expect(renderAccountUsage(alone, now, c)).toContain("Runway: no account is known to have room, and 1 of 1 has no recent reading");
    const mixed = of([account("w@x.com", null), account("v@x.com", week(100, 20))]);
    expect(mixed[0]!.pool_runway).toMatchObject({ state: "unknown", unread: 1 });
    expect(renderAccountUsage(mixed, now, c)).not.toContain("Add an account");
  });

  test("full accounts beside one not read lately still ask for another, without calling that one full", () => {
    const old = { ...week(10, 72), fetched_at: now - 48 * H };
    const got = withRunways(rows, [{ provider: "claude", accounts: [account("w@x.com", week(100, 72)), account("v@x.com", old)], pace, line: [] }], now);
    expect(got[0]!.pool_runway).toMatchObject({ state: "empty", with_room: 0, unread: 1, add_account: true });
    const out = renderAccountUsage(got, now, c);
    expect(out).toContain("no account is known to have room (1 of 2 with no recent reading); the next reset that helps is in 3d. Add an account");
    expect(out).not.toContain("no account has room");
  });

  test("with room to spare it asks for nothing, and without the server the rows stand alone", () => {
    const got = withRunways(rows, [{ provider: "claude", accounts: [account("w@x.com", week(10, 20))], pace: { ...pace, week: 0.1 }, line: [] }], now);
    expect(renderAccountUsage(got, now, c)).toContain("resets keep up for the next 7 days");
    expect(renderAccountUsage(got, now, c)).not.toContain("Add an account");
    expect(withRunways(rows, [], now)).toEqual(rows);
    expect(renderAccountUsage(rows, now, c)).not.toContain("Runway");
  });
});
