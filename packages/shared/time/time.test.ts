import { describe, expect, test } from "bun:test";
import {
  describeDates,
  describeDatesFull,
  formatDateSmart,
  formatRelative,
  formatDuration,
  formatShortDate,
  parseDuration,
  parseClockTime,
  relTimeShort,
  wasEdited,
} from "./index";

// A fixed clock so every expectation is deterministic: 2026-09-05 12:00 local.
const now = new Date(2026, 8, 5, 12, 0, 0).getTime();
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

describe("relTimeShort / formatRelative", () => {
  test("share buckets and round down", () => {
    expect(relTimeShort(now - 30_000, now)).toBe("now");
    expect(relTimeShort(now - 90_000, now)).toBe("1m");
    expect(relTimeShort(now - 5 * HOUR, now)).toBe("5h");
    expect(relTimeShort(now - 3 * DAY, now)).toBe("3d");
    expect(formatRelative(now - 30_000, now)).toBe("just now");
    expect(formatRelative(now - 3 * DAY, now)).toBe("3d ago");
  });
});

describe("formatDateSmart", () => {
  test("relative inside a week, calendar past it", () => {
    expect(formatDateSmart(now - 6 * DAY, now)).toBe("6d ago");
    expect(formatDateSmart(now - 8 * DAY, now)).toBe("Aug 28");
  });
  test("adds the year only when it differs from the current one", () => {
    const lastYear = new Date(2025, 7, 2).getTime();
    expect(formatShortDate(lastYear, now)).toBe("Aug 2, 2025");
    expect(formatShortDate(now - 8 * DAY, now)).toBe("Aug 28");
  });
});

describe("wasEdited / describeDates", () => {
  const created = now - 10 * DAY;
  test("a write inside the creation minute is not an edit", () => {
    expect(wasEdited({ created_at: created, updated_at: created })).toBe(false);
    expect(wasEdited({ created_at: created, updated_at: created + 30_000 })).toBe(false);
    expect(wasEdited({ created_at: created })).toBe(false);
  });
  test("a later write is", () => {
    expect(wasEdited({ created_at: created, updated_at: created + 2 * MIN })).toBe(true);
  });
  test("label shows creation alone until an edit lands", () => {
    expect(describeDates({ created_at: created, updated_at: created }, now)).toBe("Created Aug 26");
    expect(describeDates({ created_at: created, updated_at: now - 2 * HOUR }, now)).toBe("Created Aug 26 · Updated 2h ago");
  });
  test("full form puts each date on its own line", () => {
    const full = describeDatesFull({ created_at: created, updated_at: now - 2 * HOUR });
    const lines = full.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^Created \w+, August 26, 2026/);
    expect(lines[1]).toMatch(/^Updated \w+, September 5, 2026/);
    expect(describeDatesFull({ created_at: created })).not.toContain("\n");
  });
});

describe("a target day is a calendar day everywhere", () => {
  test("stores and reads back the same day, whatever the local timezone", async () => {
    const { targetDayStamp, targetDayOf } = await import("./index");
    const ts = targetDayStamp("2026-12-31")!;
    expect(targetDayOf(ts)).toBe("2026-12-31");
    expect(new Date(ts).toISOString()).toBe("2026-12-31T23:59:59.999Z");
    expect(targetDayOf(undefined)).toBeUndefined();
  });
  test("a malformed or rolled day is refused", async () => {
    const { targetDayStamp } = await import("./index");
    expect(targetDayStamp("2026-02-30")).toBeNull();
    expect(targetDayStamp("31/12/2026")).toBeNull();
  });
  test("prints the stored day and turns late by the viewer's own calendar, east and west of UTC", async () => {
    const { targetDayStamp, formatTargetDay, targetDayPassed, formatShortDate } = await import("./index");
    const ts = targetDayStamp("2026-10-30")!;
    const was = process.env.TZ;
    try {
      for (const zone of ["Europe/Berlin", "Asia/Tokyo", "America/New_York", "Pacific/Honolulu"]) {
        process.env.TZ = zone;
        expect(formatTargetDay(ts, Date.UTC(2026, 9, 1))).toBe("Oct 30");
        expect(formatTargetDay(ts, Date.UTC(2027, 5, 1))).toBe("Oct 30, 2026");
        // Noon on the day itself, where the viewer is: not late. Noon the day after: late.
        expect(targetDayPassed(ts, new Date(2026, 9, 30, 12).getTime())).toBe(false);
        expect(targetDayPassed(ts, new Date(2026, 9, 30, 23, 30).getTime())).toBe(false);
        expect(targetDayPassed(ts, new Date(2026, 9, 31, 0, 30).getTime())).toBe(true);
      }
      // The plain formatter names the local day of the stamp, which is why a day needs its own.
      process.env.TZ = "Europe/Berlin";
      expect(formatShortDate(ts, Date.UTC(2026, 9, 1))).toBe("Oct 31");
    } finally {
      if (was === undefined) delete process.env.TZ; else process.env.TZ = was;
    }
  });
});

describe("parseDuration", () => {
  test("reads short, decimal and long unit spellings alike", () => {
    expect(parseDuration("30m")).toBe(30 * 60_000);
    expect(parseDuration("1.5h")).toBe(90 * 60_000);
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("30min")).toBe(30 * 60_000);
    expect(parseDuration("2hours")).toBe(2 * 3_600_000);
    expect(parseDuration("1 day")).toBe(86_400_000);
    expect(parseDuration("90sec")).toBe(90_000);
    expect(parseDuration("1w")).toBe(7 * 86_400_000);
    expect(parseDuration("2 weeks")).toBe(14 * 86_400_000);
  });

  test("adds up compound durations", () => {
    expect(parseDuration("4h40m")).toBe(280 * 60_000);
    expect(parseDuration("2h30m")).toBe(150 * 60_000);
    expect(parseDuration("1d 12h")).toBe(36 * 3_600_000);
    expect(parseDuration("5m30s")).toBe(330_000);
  });

  test("refuses what is not a duration, naming the input", () => {
    expect(() => parseDuration("4h40")).toThrow(/"4h40"/);
    expect(() => parseDuration("5mo")).toThrow();
    expect(() => parseDuration("")).toThrow();
    expect(() => parseDuration("soon")).toThrow(/"soon"/);
    expect(() => parseDuration("2026-10-01")).toThrow();
    expect(() => parseDuration("0m")).toThrow(/positive/);
  });

  test("formatDuration prints the largest whole unit", () => {
    expect(formatDuration(7_200_000)).toBe("2h");
    expect(formatDuration(30_000)).toBe("30s");
  });
});

describe("parseClockTime", () => {
  const now = Date.UTC(2026, 9, 16, 22, 0); // 2026-10-16 22:00 UTC
  test("a time of day is its next occurrence, in the named zone", () => {
    expect(parseClockTime("06:00 UTC", now)).toBe(Date.UTC(2026, 9, 17, 6, 0));
    expect(parseClockTime("23:30 UTC", now)).toBe(Date.UTC(2026, 9, 16, 23, 30));
    expect(parseClockTime("6am", now, "UTC")).toBe(Date.UTC(2026, 9, 17, 6, 0));
    expect(parseClockTime("6:15pm UTC", now)).toBe(Date.UTC(2026, 9, 17, 18, 15));
    // 09:00 in New York (EDT, UTC-4) is 13:00 UTC, already past today.
    expect(parseClockTime("09:00 America/New_York", now)).toBe(Date.UTC(2026, 9, 17, 13, 0));
  });
  test("an ISO moment reads its offset, else the zone", () => {
    expect(parseClockTime("2026-10-17T06:00:00Z", now)).toBe(Date.UTC(2026, 9, 17, 6, 0));
    expect(parseClockTime("2026-10-17T06:00+02:00", now)).toBe(Date.UTC(2026, 9, 17, 4, 0));
    expect(parseClockTime("2026-10-17 06:00", now, "UTC")).toBe(Date.UTC(2026, 9, 17, 6, 0));
    expect(parseClockTime("2026-10-17T06:00 Europe/Paris", now)).toBe(Date.UTC(2026, 9, 17, 4, 0));
  });
  test("refuses what is not a moment", () => {
    expect(parseClockTime("6", now)).toBeNull();
    expect(parseClockTime("25:00", now)).toBeNull();
    expect(parseClockTime("06:00 Mars/Base", now)).toBeNull();
    expect(parseClockTime("2026-02-30T06:00", now)).toBeNull();
    expect(parseClockTime("2026-10-17", now)).toBeNull();
    expect(parseClockTime("tomorrow", now)).toBeNull();
  });
});

describe("zh-CN time formatting", () => {
  const now = new Date(2026, 9, 16, 12, 0).getTime();

  test("formats relative stamps in Simplified Chinese", () => {
    expect(relTimeShort(now - 10_000, now, "zh-CN")).toBe("刚刚");
    expect(relTimeShort(now - 5 * 60_000, now, "zh-CN")).toBe("5分钟");
    expect(relTimeShort(now - 2 * 3_600_000, now, "zh-CN")).toBe("2小时");
    expect(relTimeShort(now - 3 * 86_400_000, now, "zh-CN")).toBe("3天");

    expect(formatRelative(now - 10_000, now, "zh-CN")).toBe("刚刚");
    expect(formatRelative(now - 5 * 60_000, now, "zh-CN")).toBe("5分钟前");
    expect(formatRelative(now - 2 * 3_600_000, now, "zh-CN")).toBe("2小时前");
    expect(formatRelative(now - 3 * 86_400_000, now, "zh-CN")).toBe("3天前");
  });

  test("formats calendar dates and row descriptions in Simplified Chinese", () => {
    const aug2 = new Date(2026, 7, 2, 12, 0).getTime();
    const prevYear = new Date(2025, 7, 2, 12, 0).getTime();
    expect(formatShortDate(aug2, now, "zh-CN")).toBe("8月2日");
    expect(formatShortDate(prevYear, now, "zh-CN")).toBe("2025年8月2日");
    expect(describeDates({ created_at: now - 2 * 3_600_000 }, now, "zh-CN")).toBe("创建于 2小时前");
    expect(describeDates({ created_at: aug2, updated_at: now - 3_600_000 }, now, "zh-CN")).toBe("创建于 8月2日 · 更新于 1小时前");
  });
});
