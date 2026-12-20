// What removing a server takes out of Chromium's storage (customServer.js picks
// the origins and the hosts to spare). Kept free of electron: main.js passes the
// session.
//
// clearStorageData({ origin }) is not a per-origin delete for cookies: Chromium
// deletes every cookie that would be sent to that URL, which ignores the port
// and includes the parent domain's. So the cookies go by hand: the ones the host
// owns, host-only or set with Domain=<the host> (an access proxy's, sent to the
// host and its subdomains), and not a parent domain's or anything of a host
// something else still uses.
//
// The clear of the server a run loads cannot happen in that run: its page keeps
// writing (a token refresh, a Dexie write, a service worker, a Set-Cookie) until
// the process is gone. So Remove records it in settings.json as `pendingClear`
// and relaunches, and main.js settles the records in whenReady before any window
// loads. A record is dropped only after its clear went through, so one that
// fails, or a crash before it runs, is tried again at the next start.

// Every storage type clearStorageData knows except cookies.
const NON_COOKIE_STORAGES = ["filesystem", "indexdb", "localstorage", "shadercache", "serviceworkers", "cachestorage"];

const bare = (domain) => domain.replace(/^\./, "");
const under = (name, host) => name === host || name.endsWith(`.${host}`);

async function clearServerStorage(ses, origins, keepHosts = new Set()) {
  for (const origin of origins) {
    await ses.clearStorageData({ origin, storages: NON_COOKIE_STORAGES });
    const host = new URL(origin).hostname;
    if (keepHosts.has(host)) continue;
    // A Domain=<host> cookie also goes to the host's subdomains, so one that stays on its own still needs it.
    const keepsDomain = [...keepHosts].some((kept) => under(kept, host));
    const owns = (cookie) => (cookie.hostOnly ? cookie.domain === host : bare(cookie.domain) === host);
    // By domain and not by URL: a URL only finds the cookies whose path covers it.
    for (const cookie of await ses.cookies.get({ domain: host })) {
      if (!owns(cookie) || (!cookie.hostOnly && keepsDomain)) continue;
      const url = `${origin}${cookie.path || "/"}`;
      // remove(url, name) takes every cookie of that name the URL would send, a parent domain's included: a name both share stays.
      const sent = await ses.cookies.get({ url, name: cookie.name });
      // Nor when it also takes a Domain= cookie a kept subdomain is sent (the check above skipped that one by itself).
      if (sent.some((other) => !owns(other) || (!other.hostOnly && keepsDomain))) continue;
      await ses.cookies.remove(url, cookie.name);
    }
  }
}

const isOrigin = (value) => typeof value === "string" && URL.canParse(value) && new URL(value).protocol === "https:" && new URL(value).origin === value;
const keyOf = (record) => JSON.stringify([record.origins, record.keepHosts]);

/** The clears waiting in settings.json, well formed ones only: https origins to clear and host names whose cookies stay. */
function pendingClears(settings) {
  const list = Array.isArray(settings?.pendingClear) ? settings.pendingClear : [];
  const out = [];
  for (const record of list) {
    if (!record || typeof record !== "object") continue;
    const origins = Array.isArray(record.origins) ? record.origins.filter(isOrigin) : [];
    if (!origins.length) continue;
    const keepHosts = Array.isArray(record.keepHosts) ? record.keepHosts.filter((host) => typeof host === "string" && host) : [];
    out.push({ origins, keepHosts });
  }
  return out;
}

/** The settings.json patch that adds `record` to the waiting clears: merged with them, never replacing them. */
function pendingClearPatch(settings, record) {
  const waiting = pendingClears(settings);
  return { pendingClear: waiting.some((other) => keyOf(other) === keyOf(record)) ? waiting : [...waiting, record] };
}

/**
 * Runs the waiting clears one at a time (all of them, just `only`, or those
 * `where` accepts) and drops each record once its clear went through. A record
 * was frozen when Remove ran, so `inUse(settings)` (`{ origins, hosts }` of
 * what codecast.sh, the listed servers and this run's own server use now, and
 * `held`, the ones in use only because this run loads them) brings it up to
 * date first: an origin in use again is left alone, and a host in use keeps its
 * cookies. A record with nothing left to clear is just dropped. One naming a
 * `held` origin stays after the rest of it is cleared. Settings are read again
 * for every drop, so a record added meanwhile stays. Never throws: a clear or a
 * write that fails leaves its record for the next start. Resolves to how many
 * failed.
 */
async function settlePendingClears({ settings, clearStorage, only, where, inUse, log = console.error }) {
  if (!clearStorage) return 0;
  let failed = 0;
  for (const record of pendingClears(settings.load())) {
    if (only && keyOf(only) !== keyOf(record)) continue;
    if (where && !where(record)) continue;
    try {
      const use = inUse?.(settings.load());
      const origins = use ? record.origins.filter((origin) => !use.origins.has(origin)) : record.origins;
      if (origins.length) await clearStorage(origins, new Set([...record.keepHosts, ...(use?.hosts ?? [])]));
      // This run only loads one of them because CODECAST_URL names it, and no switch can end that: the record waits for a start without it.
      if (use?.held && record.origins.some((origin) => use.held.has(origin))) continue;
      const left = pendingClears(settings.load()).filter((other) => keyOf(other) !== keyOf(record));
      settings.update({ pendingClear: left.length ? left : undefined });
    } catch (err) {
      failed++;
      log(`could not clear the storage of ${record.origins.join(", ")}; trying again at the next start:`, err);
    }
  }
  return failed;
}

module.exports = { NON_COOKIE_STORAGES, clearServerStorage, pendingClears, pendingClearPatch, settlePendingClears };
