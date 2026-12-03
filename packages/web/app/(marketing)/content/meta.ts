/**
 * Publishing fields every content registry shares (blog/posts.ts,
 * documentation/guides/guides.ts). Pure data and plain functions: the
 * Bun-run server and tests import the registries through lib/seoRoutes.
 *
 * A page is live when it is not a draft and its date has come. The site is
 * built at deploy, so a page dated in the future goes live with the first
 * deploy on or after that date.
 */
export type Publishing = {
  /** Kept out of every list, the sitemap, RSS and llms.txt; opens only on a dev server. */
  draft?: boolean;
  tags?: string[];
};

/** Today as YYYY-MM-DD in UTC, the form every registry date uses. */
export function todayIso(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function isLive(item: Publishing, date: string, today = todayIso()): boolean {
  return !item.draft && date <= today;
}

/** True on a Vite dev server, where drafts and future pages open by their URL. */
export const PREVIEW_UNPUBLISHED = (import.meta as { env?: { DEV?: boolean } }).env?.DEV === true;

/** "2026-07-20" as "July 20, 2026". */
export function formatContentDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
}
