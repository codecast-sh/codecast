// Cloudflare as the worker sees it, for tests: a cache per location, a purge
// by tag that reaches every location, and the PageClears objects. Used here
// and by packages/convex/convex/pageClears.test.ts.
import worker, { PageClears } from "./worker.js";

const PURGE_URL = "https://api.cloudflare.com/client/v4/zones/zone1/purge_cache";

/** `origin(url, init)` answers what the worker fetches; the rest is Cloudflare. */
export function makeEdge(origin) {
  const locations = new Map();
  const objects = new Map();
  const edge = {
    env: {
      EDGE_CLEAR_SECRET: "clear-secret",
      CLOUDFLARE_CACHE_PURGE_TOKEN: "purge-token",
      CLOUDFLARE_ZONE_ID: "zone1",
      PAGE_CLEARS: {
        idFromName: (name) => name,
        get: (name) => ({
          fetch: async (url, init) => {
            if (edge.clearsDown) throw new Error("object unreachable");
            if (!objects.has(name)) objects.set(name, new PageClears({ storage: memoryStorage() }));
            return objects.get(name).fetch(new Request(url, init));
          },
        }),
      },
    },
    /** Purge calls Cloudflare took, as tag lists. */
    purges: [],
    /** Every request made to Cloudflare's API, taken or not. */
    apiCalls: [],
    /** Set to answer the purge call otherwise. */
    purgeAnswer: null,
    clearsDown: false,
    background: [],
    /** Every address held anywhere, as "<location> <path>". */
    held: () => [...locations].flatMap(([name, { store }]) => [...store.keys()].map((url) => `${name} ${new URL(url).pathname.replace("/__held/cli/a", "")}${new URL(url).search}`)),
    settle: async () => {
      while (edge.background.length) await Promise.all(edge.background.splice(0));
    },
    /** One request at a location, with whatever it left running unless `leave`. */
    at: async (location, path, init, { leave = false } = {}) => {
      if (!locations.has(location)) locations.set(location, memoryCache());
      globalThis.caches = { default: locations.get(location).cache };
      const res = await worker.fetch(new Request(`https://a.codecast.sh${path}`, init), edge.env, { waitUntil: (p) => void edge.background.push(p) });
      if (!leave) await edge.settle();
      return res;
    },
    fetch: async (url, init) => {
      if (new URL(url).hostname === "api.cloudflare.com") edge.apiCalls.push({ url: String(url), method: init?.method, body: init?.body && JSON.parse(init.body) });
      if (String(url) !== PURGE_URL) return origin(String(url), init);
      if (edge.purgeAnswer) return edge.purgeAnswer();
      if (init.headers.Authorization !== "Bearer purge-token") return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });
      const { tags } = JSON.parse(init.body);
      edge.purges.push(tags);
      for (const { store } of locations.values()) {
        for (const [key, { tags: on }] of store) if (on.some((tag) => tags.includes(tag))) store.delete(key);
      }
      return Response.json({ success: true, errors: [] });
    },
  };
  return edge;
}

function memoryStorage() {
  const data = new Map();
  return {
    get: async (key) => data.get(key),
    put: async (key, value) => void data.set(key, value),
    setAlarm: async () => {},
    deleteAll: async () => data.clear(),
  };
}

/** One location's cache. As on Cloudflare, a matched copy does not say its tags. */
function memoryCache() {
  const store = new Map();
  const urlOf = (key) => (typeof key === "string" ? key : key.url);
  return {
    store,
    cache: {
      match: async (key) => store.get(urlOf(key))?.res.clone(),
      put: async (key, res) => {
        const tags = (res.headers.get("Cache-Tag") ?? "").split(",").filter(Boolean);
        const body = await res.arrayBuffer();
        const copy = new Response(res.status === 200 ? body : null, res);
        copy.headers.delete("Cache-Tag");
        store.set(urlOf(key), { res: copy, tags });
      },
      delete: async (key) => store.delete(urlOf(key)),
    },
  };
}
