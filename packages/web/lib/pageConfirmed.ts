// Which published pages the server has said are open, recently enough to draw
// one from its kept body (pageBodies). The row in the store does not answer
// that: it is saved on disk and may be days old. A page counts when a feed in
// this window named it open, or when the window that syncs did within the
// bound every other copy of a page obeys.
//
// No imports: the phone's bundle reaches this through hooks/pageEmbedQuery.

type Row = { slug: string; gated?: boolean; missing?: true; version?: number; kind?: string; expires_at?: number };

/** HELD_BOUND_MS in packages/convex/convex/lib/heldCopies.ts: how long a copy may outlive a page's access. */
const BOUND_MS = 360_000;
const SHARED = "codecast:pages-open:v1";

const confirmed = new Set<string>();
const waiting = new Set<() => void>();
let onClosed: ((slugs: string[]) => void) | undefined;

/** The version of a page that may be kept and drawn here, or undefined. A bundle is several files at an address of
 *  its own, so it is never asked for. */
export function keepableVersion(row: Row | undefined): number | undefined {
  return row && row.gated === false && !row.missing && !row.expires_at && row.kind !== "bundle" && row.version ? row.version : undefined;
}

/** Every answer the server gives about pages passes here, whichever feed asked. */
export function confirmPages(rows: Row[]) {
  const closed: string[] = [];
  for (const row of rows) {
    if (keepableVersion(row)) confirmed.add(row.slug);
    else {
      confirmed.delete(row.slug);
      closed.push(row.slug);
    }
  }
  if (closed.length) onClosed?.(closed);
  for (const wake of [...waiting]) wake();
}

/** What to do when the server says pages closed. */
export function whenPagesClose(fn: (slugs: string[]) => void) {
  onClosed = fn;
}

/** The syncing window, while connected, tells the others what it holds as open. */
export function shareConfirmed(slugs: string[]) {
  try {
    localStorage.setItem(SHARED, JSON.stringify({ at: Date.now(), slugs: slugs.filter((s) => confirmed.has(s)) }));
  } catch { /* no storage: each window asks for itself */ }
}

export function isPageConfirmed(slug: string): boolean {
  if (confirmed.has(slug)) return true;
  try {
    const { at, slugs } = JSON.parse(localStorage.getItem(SHARED) ?? "null") ?? {};
    const age = Date.now() - at;
    return age >= 0 && age < BOUND_MS && Array.isArray(slugs) && slugs.includes(slug);
  } catch {
    return false;
  }
}

/** Resolves once the server has confirmed the page; `signal` gives up. */
export function pageConfirmed(slug: string, signal: AbortSignal): Promise<boolean> {
  if (isPageConfirmed(slug)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (yes: boolean) => { waiting.delete(check); resolve(yes); };
    const check = () => { if (confirmed.has(slug)) done(true); };
    waiting.add(check);
    signal.addEventListener("abort", () => done(false), { once: true });
  });
}

export function forgetConfirmed() {
  confirmed.clear();
  try { localStorage.removeItem(SHARED); } catch { /* no storage */ }
}
