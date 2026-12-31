// Where a listed change opens on the phone (docs/architecture/changes.md CH13).
import type { RepoChange } from '@codecast/web/hooks/useChangesOf';
import { mobileRouteForUrl } from '@/lib/linkRoutes';

/** The screen a listed change opens: its own, else what it is on, else the session at work on it. Null for one the phone has nothing to show of. */
export function listedRoute(c: RepoChange): string | null {
  for (const href of [c.links.href, c.links.pr, ...c.writers.map((w) => w.href)]) {
    const route = href ? mobileRouteForUrl(href) : null;
    if (route) return route;
  }
  return null;
}
