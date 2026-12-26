// Run: node --test packages/electron/installedApps/serverPages.test.js
//
// Where an installed app's page opens from when a self-hosted server is
// chosen, who may ask for it, and where the access headers go.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  PageError,
  pageBaseOf,
  isBackendOrigin,
  discoverPageBase,
  planPage,
  accessOfPage,
  createPageFetch,
  isCodecastLocked,
  pageAddressOf,
  createServerPages,
} = require("./serverPages");
const { sealAccess } = require("../accessHeaders");

const SERVER = "https://codecast.example.com";
const CONVEX_CLOUD = "https://backend.example.com";
const CONVEX_SITE = "https://site.example.com";
const SLUG = "k3j2h4ab";
// Fake values, built at run time: no real token shape lives in the source.
const SECRET = ["secret", Buffer.from("proxy-token-0123456789").toString("hex")].join("-");
const PAIRS = [{ name: "X-Proxy-Id", value: "abc.access" }, { name: "X-Proxy-Secret", value: SECRET }];
const vault = { available: () => true, seal: (t) => `S:${t}`, open: (s) => s.slice(2) };

/** A fetch that answers from a script and records every call. */
function scripted(answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    if (answer.body !== undefined) return new Response(answer.body, { status: answer.status ?? 200, headers: answer.headers ?? {} });
    return { status: answer.status ?? 200, headers: new Headers(answer.headers ?? {}), ok: (answer.status ?? 200) < 400 };
  };
  return { fetchImpl, calls };
}
const redirect = (location, status = 302) => ({ status, headers: { location } });
const codeOf = async (promise) => {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof PageError, `a PageError, got ${err}`);
    return err.code;
  }
  return "none";
};

test("a page address is an https origin and a plain path before the slug, nothing else", () => {
  assert.equal(pageBaseOf(`https://pages.example.com/${SLUG}`, SLUG), "https://pages.example.com");
  assert.equal(pageBaseOf(`https://pages.example.com:8443/cli/a/${SLUG}/`, SLUG), "https://pages.example.com:8443/cli/a");
  for (const bad of [
    `http://pages.example.com/${SLUG}`,
    `https://user@pages.example.com/${SLUG}`,
    `https://pages.example.com/other`,
    `https://pages.example.com/${SLUG}x`,
    `https://pages.example.com/a b/${SLUG}`,
    `https://pages.example.com/${SLUG}?v=2`,
    `https://pages.example.com/${SLUG}?`,
    `https://pages.example.com/${SLUG}#top`,
    `https://pages.example.com/${SLUG}#`,
    "not a url",
  ]) assert.equal(pageBaseOf(bad, SLUG), null, bad);
});

test("the server names the page address by where /a/<slug> redirects, asked of that server alone with its headers", async () => {
  const edge = scripted([redirect(`https://pages.example.com/${SLUG}`)]);
  assert.equal(await discoverPageBase({ server: SERVER, slug: SLUG, pairs: PAIRS, fetchImpl: edge.fetchImpl }), "https://pages.example.com");
  assert.equal(edge.calls.length, 1, "the redirect is read, never followed");
  assert.equal(edge.calls[0].url, `${SERVER}/a/${SLUG}`);
  assert.equal(edge.calls[0].init.redirect, "manual");
  assert.deepEqual(edge.calls[0].init.headers, { "X-Proxy-Id": "abc.access", "X-Proxy-Secret": SECRET });
  // The default of a server without an edge: its backend's own /cli/a/<slug>, on a host the app cannot name by itself.
  const own = scripted([redirect(`${CONVEX_SITE}/cli/a/${SLUG}`)]);
  assert.equal(await discoverPageBase({ server: SERVER, slug: SLUG, pairs: null, fetchImpl: own.fetchImpl }), `${CONVEX_SITE}/cli/a`);
  assert.deepEqual(own.calls[0].init.headers, {}, "no headers saved, none sent");
});

test("an address that is not https is refused, whether the server or its answer names it", async () => {
  assert.equal(await codeOf(discoverPageBase({ server: "http://codecast.example.com", slug: SLUG, pairs: null, fetchImpl: scripted([]).fetchImpl })), "no-https");
  assert.equal(await codeOf(discoverPageBase({ server: `${SERVER}/path`, slug: SLUG, pairs: null, fetchImpl: scripted([]).fetchImpl })), "no-https");
  const plain = scripted([redirect(`http://pages.example.com/${SLUG}`)]);
  assert.equal(await codeOf(discoverPageBase({ server: SERVER, slug: SLUG, pairs: null, fetchImpl: plain.fetchImpl })), "no-https");
  const scheme = scripted([redirect(`ftp://pages.example.com/${SLUG}`)]);
  assert.equal(await codeOf(discoverPageBase({ server: SERVER, slug: SLUG, pairs: null, fetchImpl: scheme.fetchImpl })), "no-https");
});

test("a server that cannot name its pages fails in words, and never falls back to codecast.sh", async () => {
  for (const [label, answer] of [["no route", { status: 200 }], ["not found", { status: 404 }], ["a redirect with no place", { status: 302 }]]) {
    assert.equal(await codeOf(discoverPageBase({ server: SERVER, slug: SLUG, pairs: null, fetchImpl: scripted([answer]).fetchImpl })), "no-address", label);
  }
  assert.equal(await codeOf(discoverPageBase({ server: SERVER, slug: SLUG, pairs: null, fetchImpl: scripted([new Error("ECONNREFUSED")]).fetchImpl })), "unreachable");
  // An older server sends every page to codecast.sh's edge: that is not this server's page host.
  const old = scripted([redirect(`https://a.codecast.sh/${SLUG}`)]);
  assert.equal(await codeOf(discoverPageBase({ server: SERVER, slug: SLUG, pairs: null, fetchImpl: old.fetchImpl })), "codecast-edge");
  const other = scripted([redirect(`http://127.0.0.1:4318/${SLUG}`)]);
  assert.equal(await codeOf(discoverPageBase({ server: SERVER, slug: SLUG, pairs: null, fetchImpl: other.fetchImpl })), "no-https");
  const spoof = scripted([redirect(`https://a.codecast.sh.evil.example/${SLUG}`)]);
  assert.equal(await discoverPageBase({ server: SERVER, slug: SLUG, pairs: null, fetchImpl: spoof.fetchImpl }), "https://a.codecast.sh.evil.example", "only the exact codecast.sh page origin is refused");
});

test("the proxy's refusal is told as such: 401, 403, or a redirect that is no page address, on another host or the same one", async () => {
  for (const answer of [
    { status: 401 },
    { status: 403 },
    redirect("https://team.proxy.example/login?next=%2Fa%2Fk3j2h4ab"),
    redirect(`${SERVER}/oauth2/sign_in?rd=%2Fa%2F${SLUG}`),
    redirect(`${SERVER}/elsewhere`),
    redirect(`${SERVER}/a/${SLUG}?next=1`),
  ]) {
    assert.equal(await codeOf(discoverPageBase({ server: SERVER, slug: SLUG, pairs: PAIRS, fetchImpl: scripted([answer]).fetchImpl })), "proxy");
  }
});

test("the backend's own origin is its web host, its Convex cloud host, its Convex site host, and anything under /cli/", () => {
  const where = { server: SERVER, convex: CONVEX_CLOUD };
  assert.equal(isBackendOrigin(`${SERVER}/cli/a`, where), true, "web host");
  assert.equal(isBackendOrigin(SERVER, where), true, "web host, bare");
  assert.equal(isBackendOrigin(CONVEX_CLOUD, where), true, "Convex cloud host");
  assert.equal(isBackendOrigin("https://backend.convex.cloud", { server: SERVER, convex: "https://backend.convex.cloud" }), true, "Convex cloud host by its own name");
  assert.equal(isBackendOrigin("https://backend.convex.site", { server: SERVER, convex: "https://backend.convex.cloud" }), true, "Convex site host, its twin");
  assert.equal(isBackendOrigin(`${CONVEX_SITE}/cli/a`, { server: SERVER, convex: null }), true, "a site host the app cannot name, by the backend route");
  assert.equal(isBackendOrigin("https://pages.example.com", where), false, "a host of its own");
  assert.equal(isBackendOrigin("https://pages.example.com/pages", where), false);
  assert.equal(isBackendOrigin("https://codecast.example.com.evil.net", where), false);
  assert.equal(isBackendOrigin("https://pages.example.com/cli-tools", where), false, "a path that only starts with the same letters");
  assert.equal(isBackendOrigin("https://www.codecast.example.com/pages/a", where), false, "only the web server's exact route");
});

// Addresses a server's redirect could name that reach the backend, though their origin string is another one.
const AROUND = {
  "the web host on another port": { location: `https://codecast.example.com:8443/${SLUG}`, code: "own-origin" },
  "the Convex host on another port": { location: `https://backend.example.com:3210/${SLUG}`, code: "own-origin" },
  "the Convex site twin on another port": { location: `https://backend.convex.site:8443/${SLUG}`, code: "own-origin", convex: "https://backend.convex.cloud" },
  "the web host with a dot at the end": { location: `https://codecast.example.com./${SLUG}`, code: "own-origin" },
  "the Convex host with a dot at the end, on another port": { location: `https://backend.example.com.:3210/${SLUG}`, code: "own-origin" },
  "codecast.sh's page host with a dot at the end": { location: `https://a.codecast.sh./${SLUG}`, code: "codecast-edge" },
  "codecast.sh's page host on another port": { location: `https://a.codecast.sh:8443/${SLUG}`, code: "codecast-edge" },
  "the backend's routes under /http, on a host not saved": { location: `${CONVEX_SITE}/http/cli/a/${SLUG}`, code: "own-origin", convex: null },
  "the web server's own route on its www name": { location: `https://www.codecast.example.com/a/${SLUG}`, code: "no-address" },
};

test("with headers saved, no address that reaches the backend installs, however it is written", async () => {
  for (const [label, { location, code, convex = CONVEX_CLOUD }] of Object.entries(AROUND)) {
    const asked = scripted([redirect(location)]);
    assert.equal(await codeOf(planPage({ server: SERVER, slug: SLUG, access: { pairs: PAIRS, convex }, fetchImpl: asked.fetchImpl })), code, label);
    assert.equal(asked.calls.length, 1, `${label}: nothing was sent there`);
  }
});

test("a record that names such an address stops as well, and gets no headers", () => {
  for (const [label, { location, convex = CONVEX_CLOUD }] of Object.entries(AROUND)) {
    const page = { base: location.slice(0, -`/${SLUG}`.length), server: SERVER, own: false, proxy: true };
    assert.deepEqual(accessOfPage(page, { pairs: PAIRS, convex }), { state: "own-origin", pairs: null }, label);
  }
});

test("the server and Convex addresses are compared by host name too when they carry a port or a dot themselves", () => {
  assert.equal(isBackendOrigin("https://codecast.example.com", { server: "https://codecast.example.com:8443", convex: null }), true);
  assert.equal(isBackendOrigin("https://backend.convex.site", { server: SERVER, convex: "https://backend.convex.cloud.:3210" }), true);
});

test("without headers, the web server's own route on another name is still no page address", async () => {
  assert.equal(await codeOf(planPage({ server: SERVER, slug: SLUG, access: { pairs: null, convex: null }, fetchImpl: scripted([redirect(`https://www.codecast.example.com/a/${SLUG}`)]).fetchImpl })), "no-address");
});

test("with headers saved, a page on the backend's own origin is refused for each of its three hosts, and with none it installs", async () => {
  const withConvex = { pairs: PAIRS, convex: "https://backend.convex.cloud" };
  const hosts = {
    "web host": `${SERVER}/cli/a/${SLUG}`,
    "Convex cloud host": `https://backend.convex.cloud/${SLUG}`,
    "Convex site host": `https://backend.convex.site/${SLUG}`,
  };
  for (const [label, location] of Object.entries(hosts)) {
    assert.equal(await codeOf(planPage({ server: SERVER, slug: SLUG, access: withConvex, fetchImpl: scripted([redirect(location)]).fetchImpl })), "own-origin", label);
    const open = await planPage({ server: SERVER, slug: SLUG, access: { pairs: null, convex: "https://backend.convex.cloud" }, fetchImpl: scripted([redirect(location)]).fetchImpl });
    assert.equal(open.own, true, label);
    assert.equal(open.proxy, false, label);
  }
  const apart = await planPage({ server: SERVER, slug: SLUG, access: withConvex, fetchImpl: scripted([redirect(`https://pages.example.com/${SLUG}`)]).fetchImpl });
  assert.deepEqual(apart, { base: "https://pages.example.com", server: SERVER, own: false, proxy: true });
});

test("an installed app stops when its headers are removed, and when headers arrive for a page that shares the backend's origin", () => {
  assert.deepEqual(accessOfPage({ own: false, proxy: true }, { pairs: PAIRS }), { state: "ok", pairs: PAIRS });
  assert.equal(accessOfPage({ own: false, proxy: true }, { pairs: null }).state, "headers-gone");
  assert.deepEqual(accessOfPage({ own: false, proxy: false }, { pairs: null }), { state: "ok", pairs: null });
  assert.equal(accessOfPage({ own: true, proxy: false }, { pairs: PAIRS }).state, "own-origin");
  assert.equal(accessOfPage({ own: true, proxy: false }, { pairs: PAIRS }).pairs, null, "the pairs never leave with the stop");
});

test("own is worked out again from today's addresses, so a Convex address saved after the install counts", () => {
  const page = { base: "https://backend.convex.site", server: SERVER, own: false, proxy: false };
  assert.equal(accessOfPage(page, { pairs: PAIRS, convex: null }).state, "ok", "nothing names the backend's site host yet");
  assert.equal(accessOfPage(page, { pairs: PAIRS, convex: "https://backend.convex.cloud" }).state, "own-origin");
  assert.equal(accessOfPage({ ...page, base: "https://backend.example.com" }, { pairs: PAIRS, convex: CONVEX_CLOUD }).state, "own-origin", "the Convex cloud host");
  assert.equal(accessOfPage({ ...page, base: "https://pages.example.com" }, { pairs: PAIRS, convex: CONVEX_CLOUD }).state, "ok", "a host of its own stays ok");
  assert.equal(accessOfPage({ ...page, base: SERVER }, { pairs: null, convex: null }).state, "ok", "no headers, own origin installs and runs");
});

test("page requests carry the headers to the page's exact origin only", async () => {
  const base = "https://pages.example.com/cli/a";
  const ok = scripted([{ status: 200 }]);
  const get = createPageFetch({ base, getAccess: () => ({ state: "ok", pairs: PAIRS }), fetchImpl: ok.fetchImpl });
  await get(`${base}/${SLUG}?app=1`, { cache: "no-store", redirect: "follow" });
  assert.equal(ok.calls[0].init.redirect, "manual", "a caller's follow never reaches the network");
  assert.deepEqual(ok.calls[0].init.headers, { "X-Proxy-Id": "abc.access", "X-Proxy-Secret": SECRET });
  assert.equal(ok.calls[0].init.cache, "no-store");
  for (const other of [
    "https://pages.example.com.evil.net/x",
    "https://other.example.com/x",
    "http://pages.example.com/x",
    "https://pages.example.com:8443/x",
    `${SERVER}/a/${SLUG}`,
    "not a url",
  ]) {
    assert.equal(await codeOf(get(other)), "proxy", other);
  }
  assert.equal(ok.calls.length, 1, "nothing else was sent");
});

test("a redirect to another origin is not followed, and carries nothing; one within the origin does, with the headers", async () => {
  const base = "https://pages.example.com";
  const away = scripted([redirect("https://signin.proxy.example/login"), { status: 200 }]);
  const get = createPageFetch({ base, getAccess: () => ({ state: "ok", pairs: PAIRS }), fetchImpl: away.fetchImpl });
  assert.equal(await codeOf(get(`${base}/${SLUG}`)), "proxy");
  assert.equal(away.calls.length, 1, "the other origin was never asked");
  for (const target of ["http://pages.example.com/x", "https://pages.example.com:8443/x", "//other.example.com/x"]) {
    const bad = scripted([redirect(target), { status: 200 }]);
    assert.equal(await codeOf(createPageFetch({ base, getAccess: () => ({ state: "ok", pairs: PAIRS }), fetchImpl: bad.fetchImpl })(`${base}/${SLUG}`)), "proxy", target);
    assert.equal(bad.calls.length, 1, target);
  }
  const within = scripted([redirect(`${base}/${SLUG}/`), { status: 200 }]);
  const res = await createPageFetch({ base, getAccess: () => ({ state: "ok", pairs: PAIRS }), fetchImpl: within.fetchImpl })(`${base}/${SLUG}`);
  assert.equal(res.status, 200);
  assert.deepEqual(within.calls.map((c) => c.url), [`${base}/${SLUG}`, `${base}/${SLUG}/`]);
  for (const call of within.calls) assert.equal(call.init.headers["X-Proxy-Secret"], SECRET);
  const loop = scripted(Array.from({ length: 9 }, () => redirect(`${base}/${SLUG}`)));
  assert.equal(await codeOf(createPageFetch({ base, getAccess: () => ({ state: "ok", pairs: null }), fetchImpl: loop.fetchImpl })(`${base}/${SLUG}`)), "proxy");
});

test("Codecast's own locked answer comes back as a response, and any other 403 is the proxy's", async () => {
  const base = "https://pages.example.com";
  const getFor = (answer) => createPageFetch({ base, getAccess: () => ({ state: "ok", pairs: PAIRS }), fetchImpl: scripted([answer]).fetchImpl });
  const json = { "Content-Type": "application/json" };
  const locked = await getFor({ status: 403, headers: json, body: JSON.stringify({ error: "Locked" }) })(`${base}/${SLUG}?app=1`);
  assert.equal(locked.status, 403);
  assert.deepEqual(await locked.json(), { error: "Locked" }, "the body is still readable");
  assert.equal((await getFor({ status: 403, headers: { "Content-Type": "application/json; charset=utf-8" }, body: '{"error":"Locked"}' })(`${base}/${SLUG}?app=1`)).status, 403);
  for (const [label, answer] of [
    ["html", { status: 403, headers: { "Content-Type": "text/html" }, body: '{"error":"Locked"}' }],
    ["no type", { status: 403, body: '{"error":"Locked"}' }],
    ["another error", { status: 403, headers: json, body: '{"error":"Forbidden"}' }],
    ["more keys", { status: 403, headers: json, body: '{"error":"Locked","by":"proxy"}' }],
    ["not json", { status: 403, headers: json, body: "Locked" }],
    ["an array", { status: 403, headers: json, body: '["Locked"]' }],
    ["too long", { status: 403, headers: json, body: `{"error":"Locked","pad":"${"x".repeat(100)}"}` }],
    ["a 401", { status: 401, headers: json, body: '{"error":"Locked"}' }],
    ["a 200 is no refusal", null],
  ]) {
    if (!answer) continue;
    assert.equal(await codeOf(getFor(answer)(`${base}/${SLUG}?app=1`)), "proxy", label);
  }
});

test("only a 403 with that exact body is Codecast's own, however it is padded", async () => {
  const json = { "Content-Type": "application/json" };
  const answer = (status, body) => new Response(body, { status, headers: json });
  assert.equal(await isCodecastLocked(answer(403, '{"error":"Locked"}')), true);
  assert.equal(await isCodecastLocked(answer(200, '{"error":"Locked"}')), false, "a 200 is no refusal");
  assert.equal(await isCodecastLocked(answer(403, `{"error":"Locked"}${" ".repeat(200)}`)), false, "a long body is never read through");
});

test("a refusal by the proxy and a stopped app are told, and nothing is sent when stopped", async () => {
  const base = "https://pages.example.com";
  for (const status of [401, 403]) {
    const refused = scripted([{ status }]);
    assert.equal(await codeOf(createPageFetch({ base, getAccess: () => ({ state: "ok", pairs: PAIRS }), fetchImpl: refused.fetchImpl })(`${base}/${SLUG}`)), "proxy");
  }
  for (const [state, code] of [["headers-gone", "headers-gone"], ["own-origin", "own-origin-now"]]) {
    const stopped = scripted([{ status: 200 }]);
    assert.equal(await codeOf(createPageFetch({ base, getAccess: () => ({ state, pairs: null }), fetchImpl: stopped.fetchImpl })(`${base}/${SLUG}`)), code);
    assert.equal(stopped.calls.length, 0, state);
  }
});

test("the confirmation address is the host the page opens from, with its path and slug", () => {
  assert.equal(pageAddressOf("https://pages.example.com", SLUG), `pages.example.com/${SLUG}`);
  assert.equal(pageAddressOf(`${CONVEX_SITE}/cli/a`, SLUG), `site.example.com/cli/a/${SLUG}`);
  assert.equal(pageAddressOf("https://pages.example.com:8443", SLUG), `pages.example.com:8443/${SLUG}`);
});

/** A settings.json holding SERVER's access chosen, or parked in the book when another server is. */
function settingsOf({ chosen, access = {} }) {
  const stored = (origin, pairs) => sealAccess({ origin, convex: null, headers: pairs, vault });
  const file = { customServer: chosen };
  const book = {};
  for (const [origin, pairs] of Object.entries(access)) {
    if (origin === chosen) file.customServerAccess = stored(origin, pairs);
    else book[origin] = { access: stored(origin, pairs) };
  }
  return { load: () => ({ ...file, servers: book }) };
}

test("an installed app uses the headers saved for its own server: kept when another server is chosen, and never the chosen one's", () => {
  const other = [{ name: "X-Other", value: "other-value" }];
  const page = { base: "https://pages.example.com", server: SERVER, own: false, proxy: true };
  const now = createServerPages({ server: "https://second.example.com", settings: settingsOf({ chosen: "https://second.example.com", access: { [SERVER]: PAIRS, "https://second.example.com": other } }), vault });
  assert.deepEqual(now.accessOf(page), { state: "ok", pairs: PAIRS }, "the parked headers of its own server");
  const chosen = createServerPages({ server: SERVER, settings: settingsOf({ chosen: SERVER, access: { [SERVER]: PAIRS } }), vault });
  assert.deepEqual(chosen.accessOf(page), { state: "ok", pairs: PAIRS });
  // The chosen server's headers do not stand in for a server that has none.
  const none = createServerPages({ server: "https://second.example.com", settings: settingsOf({ chosen: "https://second.example.com", access: { "https://second.example.com": other } }), vault });
  assert.equal(none.accessOf(page).state, "headers-gone");
  assert.equal(none.accessOf(page).pairs, null);
  // codecast.sh chosen: the parked ones are still found.
  const prod = createServerPages({ server: null, settings: settingsOf({ chosen: undefined, access: { [SERVER]: PAIRS } }), vault });
  assert.deepEqual(prod.accessOf(page), { state: "ok", pairs: PAIRS });
});

test("headers removed or no longer opening stop the app at once, read fresh on every call", () => {
  const page = { base: "https://pages.example.com", server: SERVER, own: false, proxy: true };
  let file = settingsOf({ chosen: SERVER, access: { [SERVER]: PAIRS } }).load();
  const pages = createServerPages({ server: SERVER, settings: { load: () => file }, vault });
  assert.equal(pages.accessOf(page).state, "ok");
  file = { ...file, customServerAccess: undefined };
  assert.equal(pages.accessOf(page).state, "headers-gone");
  file = settingsOf({ chosen: SERVER, access: { [SERVER]: PAIRS } }).load();
  const sealedWithAnotherKey = { ...pages, ...createServerPages({ server: SERVER, settings: { load: () => file }, vault: { ...vault, open: () => { throw new Error("keystore changed"); } } }) };
  assert.equal(sealedWithAnotherKey.accessOf(page).state, "headers-gone", "a value that no longer opens is no header");
});

test("codecast.sh: nothing is asked, no page is kept, and a record without one gets the plain fetch", async () => {
  const prod = createServerPages({ server: null, settings: settingsOf({ chosen: undefined }), vault, fetchImpl: async () => assert.fail("no request") });
  assert.equal(await prod.plan(SLUG), null);
  assert.equal(prod.fetchFor({ slug: SLUG }), null);
});

test("the environment cannot name the address: with a server chosen the page address is the server's answer", async () => {
  const keep = { origin: process.env.CODECAST_APPS_PAGE_ORIGIN, url: process.env.CODECAST_URL };
  process.env.CODECAST_APPS_PAGE_ORIGIN = "https://env-page.example.com";
  process.env.CODECAST_URL = "https://env-server.example.com";
  try {
    const pages = createServerPages({ server: SERVER, settings: settingsOf({ chosen: SERVER, access: {} }), vault, fetchImpl: scripted([redirect(`https://pages.example.com/${SLUG}`)]).fetchImpl });
    assert.equal((await pages.plan(SLUG)).base, "https://pages.example.com");
    const asked = scripted([redirect(`https://pages.example.com/${SLUG}`)]);
    await createServerPages({ server: SERVER, settings: settingsOf({ chosen: SERVER, access: {} }), vault, fetchImpl: asked.fetchImpl }).plan(SLUG);
    assert.equal(asked.calls[0].url, `${SERVER}/a/${SLUG}`, "asked of the chosen server, not of an environment's");
  } finally {
    for (const [name, value] of [["CODECAST_APPS_PAGE_ORIGIN", keep.origin], ["CODECAST_URL", keep.url]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
