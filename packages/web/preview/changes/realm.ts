// The browser the app finds inside the gallery's frame. A published page runs with no origin of its own, where storage,
// cookies and caches throw and the address may not change its path, so the app is given its own in memory: storage that
// lasts as long as the page, and an address with a history (vite.gallery.config.ts points `window.location` and
// `window.history` in the app's code at these). Imports nothing: it must run before any module of the app does.
declare global {
  var __sampleLocation: Location;
  var __sampleHistory: History;
}

class MemoryStorage {
  private held = new Map<string, string>();
  get length() { return this.held.size; }
  key(i: number) { return [...this.held.keys()][i] ?? null; }
  getItem(k: string) { return this.held.get(String(k)) ?? null; }
  setItem(k: string, v: string) { this.held.set(String(k), String(v)); }
  removeItem(k: string) { this.held.delete(String(k)); }
  clear() { this.held.clear(); }
}
const put = (on: object, key: string, value: unknown) => Object.defineProperty(on, key, { value, configurable: true, writable: true });
put(window, "localStorage", new MemoryStorage());
put(window, "sessionStorage", new MemoryStorage());
put(window, "indexedDB", undefined);
put(window, "caches", undefined);
Object.defineProperty(document, "cookie", { get: () => "", set: () => {}, configurable: true });
put(navigator, "serviceWorker", { controller: null, ready: new Promise(() => {}), addEventListener() {}, removeEventListener() {}, getRegistration: async () => undefined, getRegistrations: async () => [], register: () => Promise.reject(new Error("no service worker in the sample")) });
put(navigator, "locks", { request: async (_name: string, a: unknown, b?: unknown) => ((b ?? a) as (lock: unknown) => unknown)({ name: _name, mode: "exclusive" }), query: async () => ({ held: [], pending: [] }) });

const ORIGIN = "https://codecast.sh";
type Entry = { url: URL; state: unknown };
let entries: Entry[] = [{ url: new URL("/", ORIGIN), state: null }];
let at = 0;
const watchers = new Set<(path: string) => void>();
export const samplePath = () => { const { url } = entries[at]!; return url.pathname + url.search + url.hash; };
/** Called with the address whenever it changes. */
export const onSamplePath = (fn: (path: string) => void) => { watchers.add(fn); };
const moved = () => watchers.forEach((fn) => fn(samplePath()));
const popped = () => { moved(); window.dispatchEvent(new PopStateEvent("popstate", { state: entries[at]!.state })); };
const resolve = (to: string | URL | null | undefined) => new URL(to == null ? "" : String(to), entries[at]!.url);

function visit(to: string | URL, replace: boolean) {
  const url = resolve(to);
  // Nothing outside the sample opens from here.
  if (url.origin !== ORIGIN) return;
  entries = replace ? [...entries.slice(0, at), { url, state: null }, ...entries.slice(at + 1)] : [...entries.slice(0, at + 1), { url, state: null }];
  at = replace ? at : entries.length - 1;
  popped();
}
/** Opens a page of the app at its start, before it has booted. */
export const startAt = (path: string) => { entries = [{ url: new URL(path, ORIGIN), state: null }]; at = 0; };
export const openPath = (path: string) => visit(path, false);

const history: Pick<History, "length" | "state" | "scrollRestoration" | "go" | "back" | "forward" | "pushState" | "replaceState"> = {
  get length() { return entries.length; },
  get state() { return entries[at]!.state; },
  scrollRestoration: "auto",
  go(n = 0) { const next = at + n; if (!n || next < 0 || next >= entries.length) return; queueMicrotask(() => { at = next; popped(); }); },
  back() { this.go(-1); },
  forward() { this.go(1); },
  pushState(state, _title, url) { entries = [...entries.slice(0, at + 1), { url: resolve(url), state }]; at = entries.length - 1; moved(); },
  replaceState(state, _title, url) { entries[at] = { url: resolve(url), state }; moved(); },
};
const location = { reload: () => document.location.reload(), assign: (to: string | URL) => visit(to, false), replace: (to: string | URL) => visit(to, true), toString: () => entries[at]!.url.href, ancestorOrigins: [] };
for (const part of ["href", "origin", "protocol", "host", "hostname", "port", "pathname", "search", "hash"] as const) {
  Object.defineProperty(location, part, {
    enumerable: true,
    get: () => entries[at]!.url[part],
    set: (value: string) => { if (part === "href") { visit(value, false); return; } const next = new URL(entries[at]!.url); if (part !== "origin") next[part] = value; visit(next, false); },
  });
}
globalThis.__sampleHistory = history as unknown as History;
globalThis.__sampleLocation = location as unknown as Location;
