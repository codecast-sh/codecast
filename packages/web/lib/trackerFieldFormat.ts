// How a tracker field's date reads. Pure, and the phone reads this file too: no React, no store.

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A date as a person reads it. A plain date ("2026-12-31", Linear's due date) is a calendar day with no
 * zone, so it is written as that day wherever the reader is. A timestamp (Kaneo's due date) is an instant, so
 * it is written as the day it is for the reader. Unreadable text comes back as it is.
 */
export function trackerDateText(date: string, locale?: string): string {
  const at = Date.parse(date);
  if (!Number.isFinite(at)) return date;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", ...(DATE_ONLY.test(date) ? { timeZone: "UTC" } : {}) }).format(at);
  } catch {
    return date;
  }
}

/** A number as a person reads it: whole when it is whole, else as many decimals as it has (Linear's estimates are points). */
export const trackerNumberText = (n: number, locale?: string): string => {
  try {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(n);
  } catch {
    return String(n);
  }
};
