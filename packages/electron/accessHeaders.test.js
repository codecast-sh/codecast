// Run: node --test packages/electron/accessHeaders.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  headerNameError, validateAccessHeaders, originOf, pairsFor, senderMayCarry, createVault, resolveAccess, resolveAccessFor, savedNames, sealAccess, urlPatterns, installInjection,
} = require("./accessHeaders");

// Fake values, built at run time: no real token shape lives in the source.
const SECRET = ["secret", Buffer.from("proxy-token-0123456789").toString("hex")].join("-");
const SERVER = "https://codecast.example.com";
const CONVEX = "https://convex.example.com";
const PAIRS = [{ name: "CF-Access-Client-Id", value: "abc.access" }, { name: "CF-Access-Client-Secret", value: SECRET }];

/** A safeStorage stand-in: reversible, not plain, so a test can see a value was not kept as written. */
function fakeSafeStorage({ available = true, backend } = {}) {
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: backend ? () => backend : undefined,
    encryptString: (text) => Buffer.from([...Buffer.from(text)].map((b) => b ^ 0x5a)),
    decryptString: (buf) => Buffer.from([...buf].map((b) => b ^ 0x5a)).toString(),
  };
}

test("names the proxies use are fine, the ones Convex, cookies and the handshake own are refused", () => {
  for (const name of ["CF-Access-Client-Id", "P-Access-Token", "X-Custom_1"]) assert.equal(headerNameError(name), null);
  for (const name of ["Authorization", "COOKIE", "Host", "Sec-WebSocket-Key", "Content-Length", ""]) assert.notEqual(headerNameError(name), null, name);
});

test("validation trims, drops empty rows, and refuses duplicates, control characters and too many", () => {
  assert.deepEqual(validateAccessHeaders([{ name: " A ", value: " v " }, { name: "", value: "" }]), { ok: true, headers: [{ name: "A", value: "v" }] });
  assert.equal(validateAccessHeaders([{ name: "A", value: "1" }, { name: "a", value: "2" }]).ok, false);
  assert.equal(validateAccessHeaders([{ name: "A", value: "x\r\nInjected: 1" }]).ok, false);
  assert.equal(validateAccessHeaders(Array.from({ length: 9 }, (_, i) => ({ name: `H${i}`, value: "v" }))).ok, false);
  for (const check of [validateAccessHeaders([{ name: "A", value: `${SECRET}\u0007` }]), validateAccessHeaders([{ name: "Authorization", value: SECRET }])]) {
    assert.equal(check.ok, false);
    assert.equal(check.error.includes(SECRET), false, "an error never repeats a value");
  }
});

test("the origin is scheme, host and port, with ws as http and default ports dropped", () => {
  assert.equal(originOf("wss://Convex.Example.com:443/api/1.30.0/sync"), "https://convex.example.com");
  assert.equal(originOf("http://host:8080/x"), "http://host:8080");
  assert.equal(originOf("https://user:pw@host/"), null);
  assert.equal(originOf("ftp://host/"), null);
});

test("pairs are returned for the exact origin only", () => {
  const origins = new Map([[SERVER, PAIRS]]);
  assert.equal(pairsFor(`${SERVER}/inbox`, origins), PAIRS);
  assert.equal(pairsFor("wss://codecast.example.com/sync", origins), PAIRS);
  for (const other of ["http://codecast.example.com/", "https://codecast.example.com:8443/", "https://evil.example.com/", "https://codecast.example.com.evil.net/", "https://sub.codecast.example.com/", "https://codecast.sh/"]) {
    assert.equal(pairsFor(other, origins), null, other);
  }
});

test("the vault refuses where the OS has no real store, and a stored value is not the one typed", () => {
  assert.equal(createVault(fakeSafeStorage()).available(), true);
  assert.equal(createVault(fakeSafeStorage({ available: false })).available(), false);
  assert.equal(createVault(fakeSafeStorage({ backend: "basic_text" })).available(), false, "Linux without a keyring protects nothing");
  assert.equal(createVault(fakeSafeStorage({ backend: "gnome_libsecret" })).available(), true);
  assert.throws(() => sealAccess({ origin: SERVER, headers: PAIRS, vault: createVault(fakeSafeStorage({ available: false })) }), /no secure store/);

  const vault = createVault(fakeSafeStorage());
  const entry = sealAccess({ origin: SERVER, convex: CONVEX, headers: PAIRS, vault });
  assert.equal(JSON.stringify(entry).includes(SECRET), false);
  assert.equal(JSON.stringify(entry).includes("abc.access"), false);
  assert.deepEqual(entry.headers.map((h) => h.name), ["CF-Access-Client-Id", "CF-Access-Client-Secret"]);
});

test("stored headers apply to the server and the Convex address they were saved for, and to no other server", () => {
  const vault = createVault(fakeSafeStorage());
  const settings = { customServer: SERVER, customServerAccess: sealAccess({ origin: SERVER, convex: CONVEX, headers: PAIRS, vault }) };
  const access = resolveAccess({ settings, customServer: SERVER, vault });
  assert.deepEqual([...access.origins.keys()], [SERVER, CONVEX]);
  assert.deepEqual(access.origins.get(CONVEX), PAIRS);
  assert.deepEqual(access.names, ["CF-Access-Client-Id", "CF-Access-Client-Secret"]);

  // Another server this run, none, or an entry that no longer opens: nothing.
  assert.equal(resolveAccess({ settings, customServer: "https://other.example.com", vault }).origins.size, 0);
  assert.equal(resolveAccess({ settings, customServer: null, vault }).origins.size, 0);
  assert.equal(resolveAccess({ settings: {}, customServer: SERVER, vault }).origins.size, 0);
  assert.equal(resolveAccess({ settings, customServer: SERVER, vault: { open: () => { throw new Error("key changed"); } } }).origins.size, 0);
  assert.equal(resolveAccess({ settings: { customServerAccess: { origin: SERVER, headers: [{ name: "Authorization", sealed: vault.seal("x") }] } }, customServer: SERVER, vault }).origins.size, 0);
});

test("the form is handed names, never a value", () => {
  const vault = createVault(fakeSafeStorage());
  const settings = { customServerAccess: sealAccess({ origin: SERVER, convex: CONVEX, headers: PAIRS, vault }) };
  const saved = savedNames({ settings, customServer: SERVER });
  assert.deepEqual(saved, { names: ["CF-Access-Client-Id", "CF-Access-Client-Secret"], convex: CONVEX });
  assert.equal(JSON.stringify(saved).includes(SECRET), false);
  assert.deepEqual(savedNames({ settings, customServer: "https://other.example.com" }), { names: [], convex: null });
});

/** A session whose webRequest records the one hook the shell installs. */
function fakeSession() {
  const s = { installs: [] };
  s.webRequest = { onBeforeSendHeaders: (filter, listener) => s.installs.push({ filter, listener }) };
  return s;
}
const send = (listener, url, requestHeaders = {}) => new Promise((resolve) => listener({ url, requestHeaders }, resolve));

test("the session hook adds the pairs to the two origins' requests, sockets included, and to nothing else", async () => {
  const ses = fakeSession();
  const origins = new Map([[SERVER, PAIRS], [CONVEX, PAIRS]]);
  assert.equal(installInjection(ses, { origins }), true);
  assert.equal(ses.installs.length, 1);
  assert.deepEqual(ses.installs[0].filter.urls.sort(), [`${CONVEX}/*`, `${SERVER}/*`, "wss://codecast.example.com/*", "wss://convex.example.com/*"].sort());

  const { listener } = ses.installs[0];
  const page = await send(listener, `${SERVER}/inbox`, { Accept: "text/html" });
  assert.deepEqual(page.requestHeaders, { Accept: "text/html", "CF-Access-Client-Id": "abc.access", "CF-Access-Client-Secret": SECRET });
  const socket = await send(listener, "wss://convex.example.com/api/1.30.0/sync");
  assert.equal(socket.requestHeaders["CF-Access-Client-Secret"], SECRET);
  // The request's own header of the same name wins, whatever its case.
  const own = await send(listener, `${SERVER}/x`, { "cf-access-client-id": "page-own" });
  assert.equal(own.requestHeaders["cf-access-client-id"], "page-own");
  assert.equal(own.requestHeaders["CF-Access-Client-Id"], undefined);

  // Anything else, even a request the filter let through, is left as it was.
  for (const url of ["https://codecast.sh/inbox", "https://codecast.example.com.evil.net/", "http://codecast.example.com/", "https://codecast.example.com:8443/", "https://evil.example.com/redirected-from-the-server"]) {
    assert.deepEqual(await send(listener, url, { Accept: "x" }), {}, url);
  }
});

test("with no pairs nothing is installed on the session", () => {
  const ses = fakeSession();
  assert.equal(installInjection(ses, { origins: new Map() }), false);
  assert.equal(installInjection(ses, undefined), false);
  assert.equal(ses.installs.length, 0);
});

test("match patterns name each origin once, with a socket twin", () => {
  assert.deepEqual(urlPatterns(new Map([["http://127.0.0.1:8080", PAIRS]])).sort(), ["http://127.0.0.1:8080/*", "ws://127.0.0.1:8080/*"]);
});

test("the sender counts: the pairs go on a navigation, on a request no page made, and on a request from a page at one of the origins", async () => {
  const origins = new Map([[SERVER, PAIRS], [CONVEX, PAIRS]]);
  const frame = (url, parent) => ({ url, parent });
  const may = (details) => senderMayCarry({ resourceType: "xhr", ...details }, origins);
  // No page: the main process or a service worker.
  assert.equal(may({}), true);
  assert.equal(may({ frame: null }), true);
  // A window navigating, wherever the link came from.
  assert.equal(may({ resourceType: "mainFrame", frame: frame("") }), true);
  // Pages at the server or the Convex address, ws counting as http.
  assert.equal(may({ webContents: {}, frame: frame(`${SERVER}/inbox`) }), true);
  assert.equal(may({ webContents: {}, frame: frame(`${CONVEX}/`) }), true);
  assert.equal(may({ resourceType: "webSocket", webContents: {}, frame: frame("wss://codecast.example.com/x") }), true);
  // A page at any other origin, a lookalike, a blank frame or a destroyed one.
  for (const url of ["https://evil.example.net/", "https://codecast.example.com.evil.net/", "http://codecast.example.com/", "about:blank", "", "file:///tmp/x.html"]) {
    assert.equal(may({ webContents: {}, frame: frame(url) }), false, url);
  }
  assert.equal(may({ webContents: {}, frame: null }), false);
  // An iframe loading its own document is judged by the page embedding it.
  assert.equal(may({ resourceType: "subFrame", webContents: {}, frame: frame("", frame(`${SERVER}/inbox`)) }), true);
  assert.equal(may({ resourceType: "subFrame", webContents: {}, frame: frame("", frame("https://evil.example.net/")) }), false);
  assert.equal(may({ resourceType: "subFrame", webContents: {}, frame: frame("") }), false);
  // A page's first request can come before its frame has a url: the origin that sent it decides, and only then.
  const early = (initiatorOrigin, details) => may({ webContents: {}, frame: frame("", frame(`${SERVER}/inbox`)), initiatorOrigin, ...details });
  assert.equal(early(SERVER), true);
  for (const origin of ["https://evil.example.net", "null", undefined]) assert.equal(early(origin), false, String(origin));
  for (const url of ["https://evil.example.net/", "about:blank"]) assert.equal(early(SERVER, { frame: frame(url) }), false, url);
  assert.equal(early(SERVER, { resourceType: "subFrame", frame: frame("", frame("")) }), false);
  // A frame whose url cannot be read is a stranger's.
  assert.equal(may({ webContents: {}, frame: { get url() { throw new Error("gone"); } } }), false);

  // And the hook applies it.
  const ses = fakeSession();
  installInjection(ses, { origins });
  const { listener } = ses.installs[0];
  const ask = (details) => new Promise((resolve) => listener({ url: `${SERVER}/csrf`, requestHeaders: {}, resourceType: "xhr", webContents: {}, ...details }, resolve));
  assert.deepEqual(await ask({ frame: frame("https://evil.example.net/") }), {});
  assert.equal((await ask({ frame: frame(`${SERVER}/`) })).requestHeaders["CF-Access-Client-Secret"], SECRET);
});

test("in a browser pane only a page at one of the origins, or a navigation to one, carries the pairs", async () => {
  const origins = new Map([[SERVER, PAIRS], [CONVEX, PAIRS]]);
  const ses = fakeSession();
  installInjection(ses, { origins }, { pagesOnly: true });
  const { listener } = ses.installs[0];
  const ask = async (details) => {
    const { requestHeaders } = await new Promise((resolve) => listener({ url: `${CONVEX}/cli/a/report/chart.png`, requestHeaders: {}, resourceType: "image", webContents: {}, ...details }, resolve));
    return requestHeaders?.["CF-Access-Client-Secret"] === SECRET;
  };
  // Opening a page of the server, and that page's own images and scripts.
  assert.equal(await ask({ resourceType: "mainFrame", frame: { url: "" } }), true);
  assert.equal(await ask({ frame: { url: `${CONVEX}/cli/a/report` } }), true);
  // Any website can be open in a pane, and can have a service worker, whose requests have no page.
  assert.equal(await ask({ frame: { url: "https://evil.example.net/" } }), false);
  assert.equal(await ask({ frame: null, webContents: undefined }), false);
  assert.equal(await ask({ frame: undefined, webContents: undefined, resourceType: "xhr" }), false);
  // Another site opened in the pane gets nothing, whoever asks.
  assert.equal(await ask({ url: "https://evil.example.net/x", resourceType: "mainFrame", frame: { url: "" } }), false);
});

test("the headers saved for a server are found whether it is chosen or parked in the book, and only for that server", () => {
  const vault = createVault(fakeSafeStorage());
  const other = [{ name: "X-Other", value: "other-value" }];
  const second = "https://second.example.com";
  const chosen = { customServer: second, customServerAccess: sealAccess({ origin: second, headers: other, vault }), servers: { [SERVER]: { access: sealAccess({ origin: SERVER, convex: CONVEX, headers: PAIRS, vault }) } } };
  assert.deepEqual(resolveAccessFor({ settings: chosen, server: SERVER, vault }), { pairs: PAIRS, convex: CONVEX }, "parked when another server is chosen");
  assert.deepEqual(resolveAccessFor({ settings: chosen, server: second, vault }).pairs, other, "the chosen server's own");
  assert.equal(resolveAccessFor({ settings: chosen, server: "https://third.example.com", vault }).pairs, null);
  // A record that names another origin is no record for this one.
  const mixed = { servers: { [SERVER]: { access: sealAccess({ origin: second, headers: other, vault }) } } };
  assert.equal(resolveAccessFor({ settings: mixed, server: SERVER, vault }).pairs, null);
  assert.equal(resolveAccessFor({ settings: {}, server: SERVER, vault }).pairs, null);
  assert.equal(resolveAccessFor({ settings: chosen, server: SERVER, vault: { open: () => { throw new Error("key changed"); } } }).pairs, null);
});
