import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_LOCALE, getActiveLocale, setActiveLocale } from "@codecast/shared/i18n";
import { readCriticalUiPrefs, writeCriticalUiPrefs } from "../../store/criticalUiPrefs";
import { formatDuration, formatRelativeTime } from "../../lib/conversationFormat";

afterEach(() => {
  setActiveLocale(DEFAULT_LOCALE);
});

describe("web i18n wiring", () => {
  test("criticalUiPrefs persists locale for zero-flash first paint", () => {
    const store = new Map<string, string>();
    const prev = (globalThis as any).localStorage;
    (globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    try {
      writeCriticalUiPrefs({ locale: "zh-CN", theme: "dark" });
      const read = readCriticalUiPrefs();
      expect(read.locale).toBe("zh-CN");
      expect(read.theme).toBeUndefined();
    } finally {
      (globalThis as any).localStorage = prev;
    }
  });

  test("conversationFormat switches relative time and duration with locale", () => {
    const now = new Date(2026, 9, 16, 12, 0).getTime();
    expect(formatRelativeTime(now - 20_000, now, "en")).toBe("just now");
    expect(formatRelativeTime(now - 5 * 60_000, now, "en")).toBe("5m ago");
    expect(formatDuration(now - 90 * 60_000, now, "en")).toBe("1h 30m");

    expect(formatRelativeTime(now - 20_000, now, "zh-CN")).toBe("刚刚");
    expect(formatRelativeTime(now - 5 * 60_000, now, "zh-CN")).toBe("5分钟前");
    expect(formatRelativeTime(now - 2 * 3_600_000, now, "zh-CN")).toBe("2小时前");
    expect(formatDuration(now - 90 * 60_000, now, "zh-CN")).toBe("1小时 30分钟");

    setActiveLocale("zh-CN");
    expect(getActiveLocale()).toBe("zh-CN");
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe("5分钟前");
  });
});
