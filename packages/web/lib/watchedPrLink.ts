// Where a pull request chip goes. One the App serves has a codecast page; one this person's own machine watches
// has none, so it opens GitHub in a new tab (docs/architecture/pull-requests.md S7).
import { watchedPrUrl, type WatchCard } from "@codecast/shared/contracts/watchedPr";
import { prPath } from "./externalEvents";

export type PrLink = { href: string; external: boolean };

/** The id of a pull request row the App serves (pull_requests): a watched one lives in another table, and no query that takes a pull request id may be asked for it. */
export const appPrId = (status: { pr_id?: unknown; watch?: unknown } | null | undefined): string | undefined =>
  status && !status.watch && status.pr_id != null ? String(status.pr_id) : undefined;

export function prLink(ref: { repository: string; number: number; watch?: WatchCard | null }): PrLink | null {
  if (ref.watch) return { href: watchedPrUrl(ref.repository, ref.number), external: true };
  const href = prPath(ref);
  return href ? { href, external: false } : null;
}
