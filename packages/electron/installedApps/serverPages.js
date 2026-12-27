// Where an installed app's page opens from when a self-hosted server is chosen
// (docs/architecture/installed-apps.md, "Apps from your own server").
//
// codecast.sh pages open from one constant, https://a.codecast.sh
// (sourceOverrides.js). A self-hosted server names its own: the main process
// asks the server the person confirmed in the menu, over https, with that
// server's saved access headers, where /a/<slug> sends a viewer (the redirect
// the web server already answers: ARTIFACT_EDGE_URL, else the backend's own
// /cli/a/<slug>). The answer is kept with the install, so a later switch of
// servers moves nothing. The address never comes from a page, a link, a
// renderer message or the environment.
//
// Access headers go to the page's exact origin only, and never after a
// redirect to another origin (pageFetch below; appAccess.js for the window).
// A page address on the backend's own host may not carry them: the proxy sets
// its own cookie for the whole host, whatever the port, and an installed page
// runs with allow-same-origin, so its scripts could reach the rest of the
// backend with that cookie alone. With headers saved, such an install is refused and the
// message says what to set.
//
// Kept free of electron so it is unit-testable (serverPages.test.js).
const { originOf, resolveAccessFor } = require("../accessHeaders");
const { handOver, cookieHeaderFor, cookieHeaderOf, setCookiesOf } = require("./proxyCookies");

const CODECAST_PAGE_ORIGIN = "https://a.codecast.sh";
const MAX_HOPS = 5;
const FETCH_TIMEOUT_MS = 15_000;
// A page address is an origin and, at most, a plain path in front of the slug.
const PREFIX_SHAPE = /^(\/[A-Za-z0-9._~-]+)*$/;
// The backend's own HTTP routes. The default redirect of /a/<slug> lands here. A proxy can serve
// them under a path of its own (docs/SELF-HOSTING.md puts them under /http), so it is matched anywhere.
const BACKEND_PATH = /\/cli(\/|$)/;
// The web server's own route for a page, /a/<slug>, without the slug.
const WEB_ROUTE = "/a";

const SERVER_WORDS = {
  "no-https": "Pages from your own server need an https address.",
  "no-address": "This server does not say where its pages open from. Update it, or set ARTIFACT_EDGE_URL on it.",
  "codecast-edge": "This server sends its pages to codecast.sh. Set ARTIFACT_EDGE_URL on it to a host of its own.",
  "own-origin": "Your proxy needs access headers, so the pages must open from a host of their own. Set ARTIFACT_EDGE_URL to a host behind the same proxy.",
  proxy: "The access proxy refused the request. Check Access Headers.",
  unreachable: "Codecast could not reach your server.",
  "other-server": "A page with this name is installed from another server.",
  "headers-gone": "The access headers for this server are gone. Add them in Access Headers.",
  "no-cookie": "Your proxy sets no cookie when it lets the headers in, and an app on a Mac stays signed in to a proxy only through its cookie. Turn on the proxy's session cookie, or use Codecast on Windows.",
  "cookie-refused": "Your proxy refuses the page when it gets only its cookie, and asks for the access headers on every request. An app on a Mac cannot send them with its files, so turn that off in the proxy (Cloudflare calls it Strict service token authentication), or use Codecast on Windows.",
  "cookie-domain": "Your proxy's cookie works on more than the page host, so the app could open the rest of your server with it. In the proxy, leave the cookie's Domain setting empty (no parent domain), and give the page host an access application of its own.",
  "cookie-gone": "The proxy stopped accepting this app's cookie. Check Access Headers, then try again.",
  "own-origin-now": "This server now needs access headers, and this app opens from the server's own address. Set ARTIFACT_EDGE_URL to a host of its own, then install the app again.",
};

/** A refusal with a stable `code` and words fit for a dialog or a cover. */
class PageError extends Error {
  constructor(code, message) {
    super(message || SERVER_WORDS[code] || code);
    this.name = "PageError";
    this.code = code;
  }
}

/**
 * The page address (origin and any path before the slug, no trailing slash)
 * `location` names for `slug`, or null when it is not one: https only, no
 * credentials, no query or fragment (not even an empty one), and a path that
 * ends in /<slug>.
 */
function pageBaseOf(location, slug) {
  if (!URL.canParse(location)) return null;
  const url = new URL(location);
  if (url.protocol !== "https:" || url.username || url.password || originOf(url.origin) !== url.origin) return null;
  if (url.search || url.hash || /[?#]/.test(location)) return null;
  const tail = `/${slug}`;
  const path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith(tail)) return null;
  const prefix = path.slice(0, -tail.length);
  return PREFIX_SHAPE.test(prefix) ? `${url.origin}${prefix}` : null;
}

/** Where `location` points when it is not an https page address: http, or another scheme. */
const isInsecure = (location) => URL.canParse(location) && new URL(location).protocol !== "https:";

/** The host name of `u` as cookies see it: no port, and no dot at the end (codecast.sh. is codecast.sh). */
const hostOf = (u) => new URL(u).hostname.replace(/\.+$/, "");
const CODECAST_PAGE_HOST = hostOf(CODECAST_PAGE_ORIGIN);

/** The origins of the backend behind `server`: its web address, its Convex address when the person saved one, and that address's HTTP (site) twin. */
function backendOrigins({ server, convex }) {
  const out = new Set();
  for (const u of [server, convex]) if (u && URL.canParse(u)) out.add(new URL(u).origin);
  for (const origin of [...out]) if (hostOf(origin).endsWith(".convex.cloud")) out.add(`https://${hostOf(origin).replace(/\.convex\.cloud$/, ".convex.site")}`);
  return out;
}

/** The host names of those origins. */
const backendHosts = (of) => new Set([...backendOrigins(of)].map(hostOf));

/**
 * Whether `base` is on the backend: a host name of its own (on any port), any
 * address under its /cli/ routes (where the default redirect of /a/<slug> lands,
 * on a Convex site host the desktop app cannot otherwise name), or the web
 * server's /a route on another name of it (www).
 */
function isBackendOrigin(base, { server, convex }) {
  if (!URL.canParse(base)) return false;
  const { pathname } = new URL(base);
  return backendHosts({ server, convex }).has(hostOf(base)) || BACKEND_PATH.test(pathname) || pathname === WEB_ROUTE;
}

const headersOf = (pairs) => Object.fromEntries((pairs || []).map((p) => [p.name, p.value]));

/**
 * Asks `server` where its page for `slug` opens from. Returns the page address.
 * Throws a PageError: no-https, no-address (an older server, or a reply that is
 * no redirect, or one to the web server's own /a/<slug> on another name),
 * codecast-edge (a server pointing at codecast.sh's page host),
 * proxy (401, 403, or a redirect to a host that is no page address, which is
 * what a sign-in redirect looks like) or unreachable. The saved `pairs` go to
 * `server`'s own origin only: the request is built from it and a redirect is
 * read, never followed.
 */
async function discoverPageBase({ server, slug, pairs, fetchImpl = fetch, defaultOrigin = CODECAST_PAGE_ORIGIN }) {
  if (originOf(server) !== server || !server.startsWith("https://")) throw new PageError("no-https");
  let res;
  try {
    res = await fetchImpl(`${server}/a/${encodeURIComponent(slug)}`, {
      redirect: "manual",
      headers: headersOf(pairs),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new PageError("unreachable");
  }
  if (res.status === 401 || res.status === 403) throw new PageError("proxy");
  const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
  if (!location) throw new PageError("no-address");
  const target = URL.canParse(location, server) ? new URL(location, server).href : null;
  if (!target) throw new PageError("no-address");
  if (isInsecure(target)) throw new PageError("no-https");
  const base = pageBaseOf(target, slug);
  // A redirect that is no page address is the proxy sending the request to sign in
  // (to its own host, or to the same one under /oauth2/sign_in). A reply that is
  // no redirect at all is a server that does not say.
  if (!base) throw new PageError("proxy");
  if (new URL(base).origin === defaultOrigin || hostOf(base) === CODECAST_PAGE_HOST) throw new PageError("codecast-edge");
  // The web server sending the request to another name of itself (www) says nothing about its pages.
  if (new URL(base).pathname === WEB_ROUTE) throw new PageError("no-address");
  return base;
}

/**
 * What an install from `server` is: `{page}` for the record, or a PageError.
 * `access` is {pairs, convex} for that server (accessHeaders resolveAccessFor).
 */
async function planPage({ server, slug, access, fetchImpl, defaultOrigin }) {
  const base = await discoverPageBase({ server, slug, pairs: access.pairs, fetchImpl, defaultOrigin });
  const own = isBackendOrigin(base, { server, convex: access.convex });
  if (own && access.pairs) throw new PageError("own-origin");
  return { base, server, own, proxy: !!access.pairs };
}

/**
 * What an installed app from a server may do now, read fresh: {state:"ok",
 * pairs} (pairs null when none are saved and none were needed), or a state that
 * stops it: "headers-gone" (it was installed behind a proxy and its headers are
 * removed) or "own-origin" (its page is on the backend's own host and headers
 * are now saved, which would reach the rest of the backend).
 */
function accessOfPage(page, access) {
  // `own` was worked out at install. It is worked out again from today's addresses,
  // so a Convex address saved since then counts. No server's headers go to codecast.sh's page host.
  const own = page.own || isBackendOrigin(page.base, { server: page.server, convex: access.convex }) || (URL.canParse(page.base) && hostOf(page.base) === CODECAST_PAGE_HOST);
  if (access.pairs && own) return { state: "own-origin", pairs: null };
  if (!access.pairs && page.proxy) return { state: "headers-gone", pairs: null };
  return { state: "ok", pairs: access.pairs };
}

/**
 * Whether `res` is Codecast's own refusal of a locked page: a 403 whose body is
 * exactly the JSON {"error":"Locked"} (artifactsHttp.ts answers ?app=1 with it
 * for a gated page). Matched strictly, on the status, the content type and the
 * whole body, so a proxy's 403 page never passes for it.
 */
async function isCodecastLocked(res) {
  if (res.status !== 403) return false;
  const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return false;
  try {
    const text = await res.clone().text();
    if (text.length > 64) return false;
    const body = JSON.parse(text);
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
    return keys.length === 1 && keys[0] === "error" && body.error === "Locked";
  } catch {
    return false;
  }
}

/** Throws what an app whose page is stopped is told (accessOfPage's state); returns the access of one that may open. */
function openAccess(access) {
  if (access.state === "headers-gone") throw new PageError("headers-gone");
  if (access.state === "own-origin") throw new PageError("own-origin-now");
  return access;
}

/**
 * fetch for one installed app's page: only the page's exact origin, the pairs
 * added there, redirects followed within that origin and never to another (a
 * redirect elsewhere is the proxy asking to sign in), 401 and 403 refused,
 * except a 403 that is Codecast's own {"error":"Locked"}, which comes back as the
 * response it is (the page is locked, the proxy let the request through).
 * `getAccess()` is accessOfPage's answer, read at each call.
 */
function createPageFetch({ base, getAccess, fetchImpl = fetch }) {
  const origin = new URL(base).origin;
  return async function pageFetch(url, init = {}) {
    if (!URL.canParse(url) || new URL(url).origin !== origin) throw new PageError("proxy", "That address is not on the app's page host.");
    const access = openAccess(getAccess());
    let current = new URL(url);
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const headers = { ...(init.headers || {}), ...headersOf(access.pairs) };
      const res = await fetchImpl(current.href, { ...init, headers, redirect: "manual" });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        const next = URL.canParse(res.headers.get("location"), current) ? new URL(res.headers.get("location"), current) : null;
        if (!next || next.origin !== origin) throw new PageError("proxy");
        current = next;
        continue;
      }
      if (res.status === 403 && (await isCodecastLocked(res))) return res;
      if (res.status === 401 || res.status === 403) throw new PageError("proxy");
      return res;
    }
    throw new PageError("proxy", "Too many redirects.");
  };
}

/**
 * Whether `res` is the page host answering for `slug`, not the proxy's own
 * page: Codecast's locked answer (the proxy let the request through), or the
 * ?app=1 JSON naming this very slug.
 */
async function isPageAnswer(res, slug) {
  if (await isCodecastLocked(res)) return true;
  if (!res.ok) return false;
  try {
    const body = await res.clone().json();
    return !!body && typeof body === "object" && body.slug === slug;
  } catch {
    return false;
  }
}

const GATE_KEYS = ["k", "e", "m"];
const gateQs = (gate) => GATE_KEYS.filter((k) => gate && gate[k]).map((k) => `&${k}=${encodeURIComponent(gate[k])}`).join("");

/**
 * What an answer of a backend host shows of who was let in: its status, where it
 * redirects (the whole address on its own host, the host alone elsewhere, since a
 * sign-in address differs each time) and, for a page, its type and title. The body
 * is not compared: a nonce in it changes on every request.
 */
async function answerShape(res, origin) {
  const location = res.headers.get("location");
  const to = location && URL.canParse(location, origin) ? new URL(location, origin) : null;
  const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  const title = res.ok && type === "text/html" ? (/<title[^>]*>([^<]*)/i.exec(await res.text()) || [])[1] || "" : "";
  return [res.status, to ? (to.origin === origin ? to.origin + to.pathname : to.origin) : "", type, title.trim()].join("\n");
}

/**
 * Whether the proxy lets `cookies` in on a host of the backend. A host-only cookie can
 * do that when one session covers several hosts, and only a request shows it: each origin
 * is asked for its front page with the cookies and with nothing. An answer the cookies
 * change opens that host, unless it is a refusal itself (401, 403). The same answer both
 * times means the cookies add nothing: a session of the page host's own, or a host that is
 * open anyway. An origin that cannot be asked, or answers either request with a server error,
 * is no proof, so that throws unreachable. No header is sent, and the cookies go over https only.
 */
async function opensBackend({ origins, cookies, fetchImpl, signal }) {
  const ask = async (origin, headers) => {
    const res = await fetchImpl(`${origin}/`, { redirect: "manual", cache: "no-store", headers, signal });
    return { status: res.status, shape: await answerShape(res, origin) };
  };
  const opens = async (origin) => {
    const [held, bare] = await Promise.all([ask(origin, { Cookie: cookieHeaderOf(cookies) }), ask(origin, {})]);
    if (held.status >= 500 || bare.status >= 500) throw new PageError("unreachable");
    return held.shape !== bare.shape && held.status !== 401 && held.status !== 403;
  };
  try {
    return (await Promise.all([...origins].filter((o) => o.startsWith("https://")).map(opens))).includes(true);
  } catch {
    throw new PageError("unreachable");
  }
}

/**
 * The cookies an access proxy sets for an installed app on a Mac
 * (proxyCookies.js has the rules): the page host is asked once with the saved
 * headers, the cookies of that exchange are taken, and then it is asked again
 * with those cookies alone, which must get the page. Then the backend's own hosts are
 * asked, which those cookies must not open (opensBackend). Returns {cookies, host}.
 * Throws a PageError: headers-gone or own-origin-now (the app may not reach its
 * page now, or no longer when the exchange ends, however it ended: a server or its
 * headers removed meanwhile get no cookie out, and the stop is what is said), unreachable (no answer within FETCH_TIMEOUT_MS
 * included), proxy (the proxy refused the headers), no-cookie (it
 * set none), cookie-domain (a cookie that works beyond the page host) or
 * cookie-refused (it refuses the page without the headers, the strict setting).
 * The headers go to the page's exact origin through createPageFetch, never after
 * a redirect to another origin; every later request carries none.
 * `getAccess()` is accessOfPage's answer, `getConvex()` the Convex address saved for
 * the server (a host of the backend), both read fresh.
 */
async function exchangeProxyCookies(args) {
  const done = await exchange(args).then((got) => ({ got }), (err) => ({ err }));
  openAccess(args.getAccess());
  if (done.err) throw done.err;
  return done.got;
}

async function exchange({ page, slug, gate, getAccess, getConvex, fetchImpl = fetch, now = Date.now, timeoutMs = FETCH_TIMEOUT_MS }) {
  const url = new URL(`${page.base}/${slug}?app=1${gateQs(gate)}`);
  const pageHost = url.hostname;
  // One limit for the whole exchange: the shim, and everyone who asks meanwhile, waits for its answer.
  const signal = AbortSignal.timeout(timeoutMs);
  /** Whether `get` was answered with the page. */
  const getsPage = async (get, init) => {
    try {
      const got = await isPageAnswer(await get(url.href, { cache: "no-store", signal, ...init }), slug);
      if (!got && signal.aborted) throw new PageError("unreachable");
      return got;
    } catch (err) {
      throw err instanceof PageError ? err : new PageError("unreachable");
    }
  };
  const seen = [];
  const collecting = async (u, init) => {
    const res = await fetchImpl(u, init);
    seen.push(...setCookiesOf(res));
    return res;
  };
  const withHeaders = createPageFetch({ base: page.base, getAccess, fetchImpl: collecting });
  if (!(await getsPage(withHeaders))) throw new PageError("proxy");
  const backend = () => ({ server: page.server, convex: getConvex() });
  const handed = handOver(seen, { pageHost, backendHosts: backendHosts(backend()), requestPath: url.pathname, now: now() });
  if (handed.problem) throw new PageError(handed.problem);
  if (handed.cookies.length === 0) throw new PageError("no-cookie");
  // The cookie alone, with no headers at all, must be enough for the page.
  const alone = createPageFetch({ base: page.base, getAccess: () => ({ state: "ok", pairs: null }), fetchImpl });
  let opened;
  try {
    opened = await getsPage(alone, { headers: { Cookie: cookieHeaderFor(handed.cookies, url.pathname) } });
  } catch (err) {
    if (err.code === "proxy") throw new PageError("cookie-refused");
    throw err;
  }
  if (!opened) throw new PageError("cookie-refused");
  if (await opensBackend({ origins: backendOrigins(backend()), cookies: handed.cookies, fetchImpl, signal })) throw new PageError("cookie-domain");
  return { cookies: handed.cookies, host: pageHost };
}

/** The host and path a consent sheet shows for a page: where it opens from, with the slug. */
function pageAddressOf(base, slug) {
  const url = new URL(base);
  return `${url.host}${url.pathname.replace(/\/+$/, "")}/${slug}`;
}

/**
 * The host's view of servers: main.js builds one with the chosen server, the
 * settings file and the vault. `server` is the origin the person confirmed in
 * the menu (null: codecast.sh).
 */
function createServerPages({ server, settings, vault, defaultOrigin = CODECAST_PAGE_ORIGIN, fetchImpl = fetch }) {
  const accessFor = (origin) => resolveAccessFor({ settings: settings.load(), server: origin, vault });
  return {
    server,
    /** null for codecast.sh, else the `page` a new record holds. Throws a PageError. */
    plan: (slug) => (server ? planPage({ server, slug, access: accessFor(server), fetchImpl, defaultOrigin }) : Promise.resolve(null)),
    /** accessOfPage for a record's page, from the headers saved for the page's own server. */
    accessOf: (page) => accessOfPage(page, accessFor(page.server)),
    /**
     * The proxy's cookies for `slug` on `page` (exchangeProxyCookies), asked with the headers
     * saved for the page's own server now. A new install passes its plan before it is recorded.
     */
    cookies: ({ page, slug, gate }) =>
      exchangeProxyCookies({
        page,
        slug,
        gate,
        getAccess: () => accessOfPage(page, accessFor(page.server)),
        getConvex: () => accessFor(page.server).convex,
        fetchImpl,
      }),
    /** fetch for a record's page, or null for a codecast.sh record. */
    fetchFor: (record) => {
      const page = record && record.page;
      if (!page) return null;
      return createPageFetch({ base: page.base, getAccess: () => accessOfPage(page, accessFor(page.server)), fetchImpl });
    },
  };
}

module.exports = {
  PageError,
  SERVER_WORDS,
  CODECAST_PAGE_ORIGIN,
  pageBaseOf,
  backendHosts,
  isBackendOrigin,
  discoverPageBase,
  planPage,
  accessOfPage,
  createPageFetch,
  exchangeProxyCookies,
  isPageAnswer,
  isCodecastLocked,
  pageAddressOf,
  createServerPages,
};
