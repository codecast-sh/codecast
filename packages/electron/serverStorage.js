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
      if (sent.some((other) => !owns(other))) continue;
      await ses.cookies.remove(url, cookie.name);
    }
  }
}

module.exports = { NON_COOKIE_STORAGES, clearServerStorage };
