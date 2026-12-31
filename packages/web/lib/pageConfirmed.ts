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
const SHARED = "codecast:pages-open:v2";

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
  if (closed.length) {
    const held = shared();
    if (closed.some((slug) => Object.hasOwn(held, slug))) {
      for (const slug of closed) delete held[slug];
      writeShared(held);
    }
    onClosed?.(closed);
  }
  for (const wake of [...waiting]) wake();
}

/** What to do when the server says pages closed. */
export function whenPagesClose(fn: (slugs: string[]) => void) {
  onClosed = fn;
}

/** When each page was last known open by a connected syncing window, those within the bound. */
function shared(): Record<string, number> {
  try {
    const now = Date.now();
    const held = Object.entries(JSON.parse(localStorage.getItem(SHARED) ?? "{}") as Record<string, number>);
    return Object.fromEntries(held.filter(([, at]) => now - at >= 0 && now - at < BOUND_MS));
  } catch {
    return {};
  }
}

function writeShared(held: Record<string, number>) {
  try { localStorage.setItem(SHARED, JSON.stringify(held)); } catch { /* no storage: each window asks for itself */ }
}

/** The syncing window, while connected, tells the others what it holds as open. A page it has no answer about yet keeps
 *  the time an earlier window gave it: a window that just took over must not empty the list. */
export function shareConfirmed(slugs: string[]) {
  const mine = slugs.filter((s) => confirmed.has(s));
  if (!mine.length) return;
  const now = Date.now();
  writeShared({ ...shared(), ...Object.fromEntries(mine.map((s) => [s, now])) });
}

export function isPageConfirmed(slug: string): boolean {
  return confirmed.has(slug) || Object.hasOwn(shared(), slug);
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
