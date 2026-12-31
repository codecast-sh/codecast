// The cookies an access proxy sets for an installed app from a self-hosted
// server, on a Mac (docs/architecture/installed-apps.md, "Apps from your own
// server > macOS").
//
// A Mac app is a WKWebView, which cannot add headers to the files its page loads.
// Codecast therefore sends the saved access headers itself, once, to the page
// host, and hands the app only the cookie the proxy answers with. The token never
// leaves this process; the cookie is a pass for the page host that expires.
//
// Which cookies are the proxy's. Only the cookies of that one exchange (the
// answers of the page host to the request that carried the headers, each redirect
// within the host included) are ever taken, and all of them are taken as the
// proxy's, because nothing that answers for a page sets a cookie of its own: the
// backend's page route (convex/artifactsHttp.ts, the /cli/a/ handler in http.ts)
// and the artifact edge (infra/artifact-edge) send no Set-Cookie. A guard in
// packages/web (pageAnswersSetNoCookie.guard.test.ts) goes red the day one of them does, so that day somebody has
// to decide how the page's cookie is told from the proxy's. Until then a cookie
// the page itself sets in the app is the page's and never leaves the app.
//
// A cookie that works beyond the page host would open the rest of the backend, on
// which an installed page (allow-same-origin) could use it with no headers at all.
// So only a cookie of the page host itself is handed over: one with no Domain, or
// with exactly the page host as its Domain. A parent domain is refused whether or
// not a host of the backend is known under it, since Codecast may not know them all
// (no Convex address saved, or saved later). So is a host-only cookie on a page host
// that is the backend's host. Refused means the install is, and a cookie renewed
// later is dropped. Whether the proxy accepts the cookie's session on another host
// is nothing a cookie says: serverPages.js asks the backend's hosts.
//
// Kept free of electron, and of anything else, so it is unit-testable
// (proxyCookies.test.js).

/** Name and value as RFC 6265 allows them: no control characters, spaces or separators. */
const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*$/;
const MAX_COOKIES = 8;
const MAX_VALUE = 4096;

/**
 * A host as cookies compare it: lower case, no leading dots (a Domain attribute
 * may start with one) and no trailing dot, in its ASCII (punycode) form.
 */
function normalizeHost(host) {
  const bare = String(host ?? "").trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
  if (!bare || /[\s/@:?#\\]/.test(bare.replace(/^\[.*\]$/, ""))) return null;
  try {
    return new URL(`https://${bare}/`).hostname;
  } catch {
    return null;
  }
}

/** Whether `host` is `domain` or a host under it. A bare IP only ever matches itself. */
function domainCovers(domain, host) {
  const d = normalizeHost(domain);
  const h = normalizeHost(host);
  if (!d || !h) return false;
  if (h === d) return true;
  if (/^[\d.]+$/.test(h) || h.startsWith("[")) return false;
  return h.endsWith(`.${d}`);
}

/** The path a cookie without a Path takes: the request path up to its last slash (RFC 6265 5.1.4). */
function defaultPath(requestPath) {
  const p = String(requestPath || "/");
  if (!p.startsWith("/")) return "/";
  const last = p.lastIndexOf("/");
  return last <= 0 ? "/" : p.slice(0, last);
}

/**
 * One Set-Cookie line, or null when it is no cookie this host would keep. `now`
 * (ms) turns Max-Age into a date; a cookie whose date has passed is a deletion
 * (`gone`), which is never handed over.
 */
function parseSetCookie(line, { now = Date.now(), requestPath = "/" } = {}) {
  if (typeof line !== "string") return null;
  const parts = line.split(";");
  const eq = parts[0].indexOf("=");
  if (eq <= 0) return null;
  const name = parts[0].slice(0, eq).trim();
  let value = parts[0].slice(eq + 1).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (!NAME.test(name) || !VALUE.test(value) || value.length > MAX_VALUE) return null;
  const cookie = { name, value, domain: null, path: defaultPath(requestPath), secure: false, httpOnly: false, sameSite: null, expires: null, gone: false };
  let maxAge = null;
  for (const raw of parts.slice(1)) {
    const at = raw.indexOf("=");
    const key = (at < 0 ? raw : raw.slice(0, at)).trim().toLowerCase();
    const val = at < 0 ? "" : raw.slice(at + 1).trim();
    if (key === "domain") cookie.domain = val ? normalizeHost(val) : null;
    else if (key === "path") cookie.path = val.startsWith("/") ? val : defaultPath(requestPath);
    else if (key === "secure") cookie.secure = true;
    else if (key === "httponly") cookie.httpOnly = true;
    else if (key === "samesite") cookie.sameSite = ["lax", "strict", "none"].includes(val.toLowerCase()) ? val.toLowerCase() : null;
    else if (key === "max-age" && /^-?\d+$/.test(val)) maxAge = Number(val);
    else if (key === "expires") {
      const t = Date.parse(val);
      if (Number.isFinite(t)) cookie.expires = t;
    }
  }
  // Max-Age wins over Expires.
  if (maxAge !== null) cookie.expires = maxAge <= 0 ? 0 : now + maxAge * 1000;
  if (cookie.expires !== null && cookie.expires <= now) cookie.gone = true;
  return cookie;
}

/**
 * What a cookie of the page host's answer may do:
 *   "ok"        no Domain, or exactly the page host, with no known host of the backend under it
 *   "wide"      it works beyond the page host, or on a host of the backend: nothing may be handed over
 *   "foreign"   its Domain does not even take in the page host: a browser refuses it, so does this
 * A host-only cookie (no Domain) works on the page host alone, which is the
 * backend's host too when the two are one host (another port, say).
 */
function reachOf(cookie, { pageHost, backendHosts }) {
  const page = normalizeHost(pageHost);
  const backends = [...backendHosts].map(normalizeHost).filter(Boolean);
  if (cookie.domain) {
    if (!domainCovers(cookie.domain, page)) return "foreign";
    return normalizeHost(cookie.domain) !== page || backends.some((b) => domainCovers(page, b)) ? "wide" : "ok";
  }
  return backends.includes(page) ? "wide" : "ok";
}

/**
 * The cookies of one exchange, ready to hand to a shim: `{cookies}` with each as
 * `{name, value, path, secure: true, httpOnly, sameSite, expires}` (expires in ms
 * or null for the session), or `{problem: "cookie-domain"}` when any live cookie
 * works beyond the page host (nothing at all is handed over then). A deletion, a
 * foreign Domain and a cookie that is not valid are dropped. At most the last
 * cookie of each name and path is kept, and at most MAX_COOKIES in all.
 */
function handOver(setCookieLines, { pageHost, backendHosts, requestPath = "/", now = Date.now() }) {
  const kept = new Map();
  for (const line of setCookieLines) {
    const cookie = parseSetCookie(line, { now, requestPath });
    if (!cookie) continue;
    const reach = reachOf(cookie, { pageHost, backendHosts });
    if (reach === "foreign") continue;
    // A deletion hands nothing over, wherever it reaches.
    if (cookie.gone) {
      kept.delete(`${cookie.name}\n${cookie.path}`);
      continue;
    }
    if (reach === "wide") return { problem: "cookie-domain" };
    kept.set(`${cookie.name}\n${cookie.path}`, {
      name: cookie.name,
      value: cookie.value,
      path: cookie.path,
      // The page host is https only, so the cookie is too, whatever the proxy wrote.
      secure: true,
      httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite === "lax" || cookie.sameSite === "strict" ? cookie.sameSite : null,
      expires: cookie.expires,
    });
  }
  return { cookies: [...kept.values()].slice(0, MAX_COOKIES) };
}

/** Every handed-over cookie as a Cookie header, whatever its path: what somebody who holds them can send anywhere. */
const cookieHeaderOf = (cookies) => cookies.map((c) => `${c.name}=${c.value}`).join("; ");

/** A Cookie request header for `path` from handed-over cookies (what a browser would send), or "". */
function cookieHeaderFor(cookies, path) {
  const target = String(path || "/");
  const matches = (cp) => target === cp || (target.startsWith(cp) && (cp.endsWith("/") || target[cp.length] === "/"));
  return cookieHeaderOf(cookies.filter((c) => matches(c.path)));
}

/** The Set-Cookie lines of a fetch response (none for a response that cannot say). */
function setCookiesOf(res) {
  const h = res && res.headers;
  if (!h) return [];
  if (typeof h.getSetCookie === "function") return h.getSetCookie();
  const one = typeof h.get === "function" ? h.get("set-cookie") : null;
  return one ? [one] : [];
}

module.exports = { normalizeHost, domainCovers, defaultPath, parseSetCookie, reachOf, handOver, cookieHeaderFor, cookieHeaderOf, setCookiesOf, MAX_COOKIES };
