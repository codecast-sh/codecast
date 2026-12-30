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

// Chrome keeps frame navigations apart from ordinary fetches. Require
// embedded CSP before navigating: the browser must block every subresource
// or refuse the document. Sandbox alone still allows tracking pixels.
export function warmFrame(doc: Document, url: string, signal: AbortSignal): Promise<void> | undefined {
  const frame = doc.createElement("iframe");
  if (!("csp" in frame)) return;
  return new Promise(resolve => {
    const finish = () => {
      signal.removeEventListener("abort", finish);
      frame.onload = frame.onerror = null;
      frame.remove();
      resolve();
    };
    signal.addEventListener("abort", finish);
    frame.hidden = true;
    frame.setAttribute("sandbox", "");
    frame.setAttribute("csp", "default-src 'none'");
    frame.referrerPolicy = "no-referrer";
    frame.onload = frame.onerror = finish;
    frame.src = url;
    doc.body.appendChild(frame);
  });
}

export function warmDocuments(request: (url: string, init: RequestInit) => Promise<Response> = fetch, doc?: Document) {
  const active = new Set<AbortController>();
  const attempted = new Map<string, number>();
  let pending: string[] = [];

  async function load(url: string) {
    const controller = new AbortController();
    active.add(controller);
    attempted.set(url, Date.now());
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const navigation = doc && warmFrame(doc, url, controller.signal);
      if (navigation) {
        await navigation;
        return;
      }
      // Browsers without embedded CSP only download the bytes.
      const response = await request(url, {
        signal: controller.signal,
        credentials: "omit",
        referrerPolicy: "no-referrer",
        priority: "low",
      });
      // Drain without retaining a second copy or interpreting any markup.
      await response.body?.pipeTo(new WritableStream());
    } catch {
      // Offline or aborted. The ordinary open path still works independently.
    } finally {
      clearTimeout(timer);
      active.delete(controller);
      pump();
    }
  }

  function pump() {
    while (active.size < 3 && pending.length) void load(pending.shift()!);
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
      for (const controller of active) controller.abort();
    },
  };
}
