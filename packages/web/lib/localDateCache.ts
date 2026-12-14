import { getActiveLocale, type AppLocale } from "@codecast/shared/i18n";
import { LRUCache } from "./lruCache";

/** Pure locale-explicit cache: never reads module-level activeLocale, so React Compiler can prove its callers reactive. */
export function cacheLocaleDateFormat(format: (date: Date, locale: AppLocale) => string): (ts: number, locale: AppLocale) => string {
  const cache = new LRUCache<readonly [number, number, string], string>(512);
  return (ts, locale) => {
    const date = new Date(ts);
    const navLang = typeof navigator === "undefined" ? "" : navigator.language;
    const key = [ts, date.getTimezoneOffset(), `${locale}|${navLang}`] as const;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const value = format(date, locale);
    cache.set(key, value);
    return value;
  };
}

export function cacheLocalDateFormat(format: (date: Date, locale: AppLocale) => string): (ts: number, locale?: AppLocale) => string {
  const byLocale = cacheLocaleDateFormat(format);
  return (ts, explicitLocale) => byLocale(ts, explicitLocale ?? getActiveLocale());
}
