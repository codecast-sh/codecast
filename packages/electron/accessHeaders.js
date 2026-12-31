// Access headers for a self-hosted server that sits behind an access proxy
// (Cloudflare Access service tokens, Pangolin access tokens).
//
// The person enters them in Codecast > Access Headers (accessHeadersWindow.js),
// only while a self-hosted server is chosen. They are stored in settings.json
// as `customServerAccess`, each value sealed by the OS (Electron safeStorage:
// the keychain on macOS, DPAPI on Windows, the secret service on Linux). Where
// the OS offers no store, a value is not saved at all: a plain-text copy of a
// service token in settings.json is what this exists to avoid.
//
// They go to two origins and no other: the server's web address, and the
// Convex address when the person gave one (a self-hosted web app and its Convex
// backend are usually two hosts). The match is exact, scheme + host + port,
// with ws and wss counting as http and https. They are applied to every
// request in the default session, which is every window's and the main
// process's own net requests, the Convex WebSocket handshake included, through
// webRequest.onBeforeSendHeaders. Chromium runs that hook for each leg of a
// redirect, and the pairs are added only to a leg whose origin is exact, so a
// redirect to another origin carries none. They are added only to a request a
// page at one of those origins sent (or a window navigating, or no page at all:
// the main process, a service worker), so a window or an iframe showing
// another origin cannot make the server see them. Browser panes (browserPanes.js)
// have a session of their own that any website can be open in, so there a request
// no page made gets none either: it could be that site's service worker.
// The main process makes no request
// to the server outside the session (the updater reads dl.codecast.sh).
// The values live only in this process's memory, never in a log line, an error
// or an IPC message: the window gets names, never values.
//
// The rules below mirror packages/shared/contracts/accessHeaders.ts (which the
// phone app and the CLI use): this shell cannot import TypeScript, and
// packages/shared/contracts/accessHeaders.parity.test.ts holds the two to the
// same answers. Kept free of electron so it is unit-testable
// (accessHeaders.test.js); main.js supplies the session and safeStorage.

const MAX_ACCESS_HEADERS = 8;
const MAX_NAME_LENGTH = 128;
const MAX_VALUE_LENGTH = 4096;
const NAME_SHAPE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const VALUE_SHAPE = /^[\t\x20-\x7e]+$/;
const REFUSED_NAMES = new Set(["authorization", "cookie", "host", "origin", "connection", "upgrade", "content-type", "content-length", "transfer-encoding"]);

/** Why `name` cannot be an access header, or null when it can. */
function headerNameError(name) {
  const n = String(name ?? "").trim();
  if (!n) return "Enter a header name";
  if (n.length > MAX_NAME_LENGTH || !NAME_SHAPE.test(n)) return `${n.slice(0, 40)} is not a header name`;
  const lower = n.toLowerCase();
  if (REFUSED_NAMES.has(lower) || lower.startsWith("sec-websocket-")) return `${n} can't be an access header`;
  return null;
}

/** Why `value` cannot be a header value, or null when it can. */
function headerValueError(name, value) {
  const v = String(value ?? "").trim();
  if (!v) return `Enter a value for ${String(name).trim()}`;
  if (v.length > MAX_VALUE_LENGTH || !VALUE_SHAPE.test(v)) return `The value of ${String(name).trim()} has characters a header can't carry`;
  return null;
}

/** Pairs typed or stored, trimmed and checked. Fully empty rows are dropped. */
function validateAccessHeaders(input) {
  const rows = (input ?? []).filter((h) => String(h?.name ?? "").trim() || String(h?.value ?? "").trim());
  if (rows.length > MAX_ACCESS_HEADERS) return { ok: false, error: `At most ${MAX_ACCESS_HEADERS} headers` };
  const seen = new Set();
  const headers = [];
  for (const row of rows) {
    const name = String(row.name ?? "");
    const value = String(row.value ?? "");
    const error = headerNameError(name) ?? headerValueError(name, value);
    if (error) return { ok: false, error };
    if (seen.has(name.trim().toLowerCase())) return { ok: false, error: `${name.trim()} is there twice` };
    seen.add(name.trim().toLowerCase());
    headers.push({ name: name.trim(), value: value.trim() });
  }
  return { ok: true, headers };
}

const DEFAULT_PORT = { https: "443", http: "80" };

/** scheme://host[:port] of an http(s) or ws(s) URL, lowercased, ws mapped to http, the default port dropped. Null for anything else, a URL with credentials included. */
function originOf(url) {
  const m = /^(https?|wss?):\/\/([^/?#\\]+)(?:[/?#]|$)/i.exec(String(url ?? "").trim());
  if (!m || m[2].includes("@")) return null;
  const scheme = m[1].toLowerCase().replace(/^ws/, "http");
  const hp = /^([a-z0-9.-]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/i.exec(m[2]);
  if (!hp) return null;
  const port = hp[2] && hp[2] !== DEFAULT_PORT[scheme] ? `:${hp[2]}` : "";
  return `${scheme}://${hp[1].toLowerCase()}${port}`;
}

/** The pairs for `url`'s exact origin, or null. `origins` is a Map of origin to pairs. */
function pairsFor(url, origins) {
  const origin = originOf(url);
  const rows = origin ? origins.get(origin) : undefined;
  return rows && rows.length > 0 ? rows : null;
}

/**
 * Whether the page that sent a request may have the pairs added to it. The
 * destination alone is not enough: any window in this session, or an iframe
 * inside the server's own page, can ask the server for something with no-cors,
 * and the access proxy would see the person's pairs on a request a stranger
 * made. So the pairs go on a navigation of a window, on a request no page made
 * (the main process, a service worker), and on a request whose frame is itself
 * at one of the origins (for an iframe's own load, the page embedding it). A request from a page whose frame is already gone
 * counts as a stranger's. `pagesOnly` is for a session any website runs in (a
 * browser pane's): a request no page made may come from a stranger's service
 * worker, so it carries nothing.
 */
function senderMayCarry(details, origins, { pagesOnly = false } = {}) {
  // On purpose, whoever sent it: sign-in needs the pairs on a navigation, and the navigating page cannot read the response.
  if (details.resourceType === "mainFrame") return true;
  if (!details.frame) return !pagesOnly && !details.webContents;
  // A frame loading its own document has no url yet: its parent is the sender.
  let url = null;
  try {
    url = (details.resourceType === "subFrame" ? details.frame.parent : details.frame)?.url;
  } catch {
    return false;
  }
  // A page's first requests can arrive before this process hears that its frame loaded it: the frame is there with an
  // empty url. Chromium still names the origin that sent the request, so that decides, and nothing goes when it is absent.
  if (url === "" && details.resourceType !== "subFrame") url = details.initiatorOrigin;
  const origin = originOf(url);
  return origin !== null && origins.has(origin);
}

/** A sealer over Electron's safeStorage that refuses where no real store exists. */
function createVault(safeStorage) {
  const available = () => {
    try {
      if (!safeStorage.isEncryptionAvailable()) return false;
      // Linux without a keyring falls back to a fixed key, which protects nothing.
      return safeStorage.getSelectedStorageBackend?.() !== "basic_text";
    } catch {
      return false;
    }
  };
  return {
    available,
    seal: (text) => safeStorage.encryptString(text).toString("base64"),
    open: (sealed) => safeStorage.decryptString(Buffer.from(sealed, "base64")),
  };
}

/**
 * What settings.json holds, as the pairs in force for this run: nothing unless
 * the stored entry is for the custom server this run loads (a pair stored for
 * one server never follows a switch to another) and every value opens.
 * Returns { origins: Map<origin, pairs>, names, convex } and never throws.
 */
function resolveAccess({ settings, customServer, vault }) {
  const none = { origins: new Map(), names: [], convex: null };
  const stored = settings?.customServerAccess;
  if (!customServer || !stored || stored.origin !== customServer || !Array.isArray(stored.headers)) return none;
  try {
    const check = validateAccessHeaders(stored.headers.map((h) => ({ name: h?.name, value: vault.open(String(h?.sealed ?? "")) })));
    if (!check.ok || check.headers.length === 0) return none;
    const convex = typeof stored.convex === "string" ? originOf(stored.convex) : null;
    const origins = new Map([[customServer, check.headers]]);
    if (convex && convex !== customServer) origins.set(convex, check.headers);
    return { origins, names: check.headers.map((h) => h.name), convex };
  } catch {
    return none;
  }
}

/**
 * The pairs saved for `server`, which need not be the one this run loads: the
 * chosen server's record, or the one parked for it in the book when the person
 * switched away (customServer.js switchPatch keeps it, sealed, under
 * settings.servers[origin].access). Read fresh on every call, so a removal
 * takes effect at once. Returns { pairs, convex } with pairs null when there
 * are none or a value no longer opens.
 */
function resolveAccessFor({ settings, server, vault }) {
  const stored = settings?.customServer === server ? settings.customServerAccess : settings?.servers?.[server]?.access;
  const access = resolveAccess({ settings: { customServerAccess: stored }, customServer: server, vault });
  return { pairs: access.origins.get(server) ?? null, convex: access.convex };
}

/** The names saved for the server this run loads, for the form (never a value). */
function savedNames({ settings, customServer }) {
  const stored = settings?.customServerAccess;
  if (!customServer || !stored || stored.origin !== customServer || !Array.isArray(stored.headers)) return { names: [], convex: null };
  return { names: stored.headers.map((h) => String(h?.name ?? "")).filter(Boolean), convex: typeof stored.convex === "string" ? stored.convex : null };
}

/** The settings.json entry for `headers` on `origin`, each value sealed. Throws when nothing can seal. */
function sealAccess({ origin, convex, headers, vault }) {
  if (!vault.available()) throw new Error("This computer has no secure store for the values, so Codecast will not save them.");
  return { origin, ...(convex ? { convex } : {}), headers: headers.map((h) => ({ name: h.name, sealed: vault.seal(h.value) })) };
}

/** Chromium match patterns that cover the origins, for the webRequest filter. The exact origin is checked again in the hook. */
function urlPatterns(origins) {
  const out = new Set();
  for (const origin of origins.keys()) {
    const m = /^(https?):\/\/(.+)$/.exec(origin);
    if (!m) continue;
    const hostPort = m[2];
    const ws = m[1] === "https" ? "wss" : "ws";
    out.add(`${m[1]}://${hostPort}/*`);
    out.add(`${ws}://${hostPort}/*`);
  }
  return [...out];
}

/**
 * Adds the pairs to every request in `ses` that goes to one of the origins.
 * With none, installs nothing, so a setup without headers is untouched.
 * `rule` goes to senderMayCarry. Returns whether it installed.
 */
function installInjection(ses, access, rule) {
  if (!access || access.origins.size === 0) return false;
  ses.webRequest.onBeforeSendHeaders({ urls: urlPatterns(access.origins) }, (details, callback) => {
    const pairs = senderMayCarry(details, access.origins, rule) ? pairsFor(details.url, access.origins) : null;
    if (!pairs) return callback({});
    const requestHeaders = { ...details.requestHeaders };
    const present = new Set(Object.keys(requestHeaders).map((k) => k.toLowerCase()));
    for (const { name, value } of pairs) if (!present.has(name.toLowerCase())) requestHeaders[name] = value;
    callback({ requestHeaders });
  });
  return true;
}

module.exports = {
  MAX_ACCESS_HEADERS,
  MAX_NAME_LENGTH,
  MAX_VALUE_LENGTH,
  NAME_SHAPE,
  VALUE_SHAPE,
  REFUSED_NAMES,
  headerNameError,
  headerValueError,
  validateAccessHeaders,
  originOf,
  pairsFor,
  senderMayCarry,
  createVault,
  resolveAccess,
  resolveAccessFor,
  savedNames,
  sealAccess,
  urlPatterns,
  installInjection,
};
