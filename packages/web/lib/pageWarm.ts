import { pageEmbedSrc, canvasPageUrl } from "./publishedPageUrls";

type Gallery = { _id: string; pages: { slug: string; created_at: number }[] };
type Page = { slug: string; gated?: boolean; version?: number };

export function pageSessions(visits: readonly { kind: string; key: string }[], warm: ReadonlySet<string>) {
  return [...new Set([...visits.filter(v => v.kind === "session").map(v => v.key), ...warm])];
}

export function publicPageUrls(pages: Page[], theme: string) {
  const urls = new Set<string>();
  for (const page of pages) {
    if (page.gated !== false || !page.version) continue;
    urls.add(pageEmbedSrc(page.slug, theme, "", page.version));
    urls.add(canvasPageUrl(page.slug, page.version));
  }
  return [...urls];
}

// The open gallery owns the live subscription. Ahead of a click, read each
// membership once per message count, bounded even on a cold inbox.
export function warmGalleries(read: (id: string) => Promise<Gallery>, apply: (row: Gallery) => void) {
  let wanted = new Map<string, number>();
  const asked = new Map<string, number>();
  let pending: string[] = [];
  let active = 0;
  function pump() {
    while (active < 2 && pending.length) {
      const id = pending.shift()!;
      const count = wanted.get(id)!;
      asked.set(id, count);
      active++;
      void read(id).then(row => {
        if (wanted.get(id) === count) apply(row);
      }).catch(() => {
        if (asked.get(id) === count) asked.delete(id);
      }).finally(() => { active--; pump(); });
    }
  }
  return {
    update(next: Map<string, number>) {
      wanted = next;
      for (const key of asked.keys()) if (!wanted.has(key)) asked.delete(key);
      pending = [...wanted.keys()].filter(id => asked.get(id) !== wanted.get(id));
      pump();
    },
    stop() { wanted = new Map(); pending = []; },
  };
}

// Chrome partitions a prefetch link separately from a cross-site frame.
// Navigate a frame with scripts disabled to populate the right HTTP cache
// without starting apps or their view beacons. The server controls expiry.
export function warmDocuments(doc: Document) {
  const active = new Map<string, () => void>();
  const attempted = new Map<string, number>();
  let pending: string[] = [];
  function pump() {
    while (active.size < 3 && pending.length) {
      const url = pending.shift()!;
      const frame = doc.createElement("iframe");
      const finish = () => {
        clearTimeout(timer);
        frame.onload = frame.onerror = null;
        frame.remove();
        active.delete(url);
        pump();
      };
      const timer = setTimeout(finish, 20_000);
      active.set(url, finish);
      attempted.set(url, Date.now());
      frame.hidden = true;
      frame.setAttribute("sandbox", "");
      frame.referrerPolicy = "no-referrer";
      frame.src = url;
      frame.onload = finish;
      frame.onerror = finish;
      doc.body.appendChild(frame);
    }
  }
  return {
    update(urls: string[]) {
      const now = Date.now();
      for (const [url, time] of attempted) if (now - time >= 300_000) attempted.delete(url);
      pending = urls.filter(url => !attempted.has(url));
      pump();
    },
    stop() {
      pending = [];
      for (const finish of active.values()) finish();
    },
  };
}
