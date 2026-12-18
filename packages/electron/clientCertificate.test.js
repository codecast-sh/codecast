// Run: node --test packages/electron/clientCertificate.test.js
//
// Which certificate the app answers a server's request with, and what it
// remembers. The shapes of the certificates are Electron's Certificate object.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  certKey, certRequestOrigin, certScope, createClientCertSelector, decide, describeCert, isClientCertError, rememberIdentity, rememberedIdentities,
} = require("./clientCertificate");

const SERVER = "https://codecast.example.com";
const CONVEX = "https://convex.example.com";
// What Electron 44's `select-client-certificate` gives as `url`: the server's host:port (measured: "localhost:33013"), not a URL.
const hostPort = (origin) => {
  const u = new URL(origin);
  return `${u.host}${u.port ? "" : ":443"}`;
};
const SERVER_HP = hostPort(SERVER);
const CONVEX_HP = hostPort(CONVEX);
const cert = (name, extra = {}) => ({ data: "-----BEGIN CERTIFICATE-----", fingerprint: `sha256/${name}`, subjectName: `CN=${name}`, issuerName: "CN=Example CA", serialNumber: name, validStart: 1, validExpiry: 4_000_000_000, ...extra });
const ALICE = cert("alice");
const BOB = cert("bob");
const scopeOf = (...origins) => new Set(origins);

test("a request for another origin is not answered, whatever the store holds", () => {
  const verdict = decide({ url: "elsewhere.example.com:443", list: [ALICE, BOB], scope: scopeOf(SERVER), remembered: new Map() });
  assert.deepEqual(verdict, { action: "default" });
  assert.equal(decide({ url: "not a url", list: [ALICE], scope: scopeOf(SERVER), remembered: new Map() }).action, "default");
  // Same host, another port or scheme is another origin.
  for (const url of ["codecast.example.com:8443", "http://codecast.example.com/x", "sub.codecast.example.com:443", "https://sub.codecast.example.com/x"]) {
    assert.equal(decide({ url, list: [ALICE], scope: scopeOf(SERVER), remembered: new Map() }).action, "default", url);
  }
});

test("Electron's host:port is read as an https origin, a full URL still is, and a bare host gets the default port", () => {
  assert.equal(certRequestOrigin("localhost:33013"), "https://localhost:33013");
  assert.equal(certRequestOrigin("codecast.example.com:443"), "https://codecast.example.com");
  assert.equal(certRequestOrigin("Codecast.Example.com"), "https://codecast.example.com");
  assert.equal(certRequestOrigin("[::1]:8443"), "https://[::1]:8443");
  assert.equal(certRequestOrigin("[2001:db8::1]:443"), "https://[2001:db8::1]");
  assert.equal(certRequestOrigin("https://codecast.example.com:8443/x"), "https://codecast.example.com:8443");
  for (const bad of ["", "   ", "host:port:extra/x", "user@host:443", "host name:443", "http://", undefined, null]) assert.equal(certRequestOrigin(bad), null, String(bad));
});

test("the server's own host:port, IPv6 and :443 included, is ours", () => {
  const ours = (url, scope) => decide({ url, list: [ALICE], scope: scopeOf(scope), remembered: new Map() }).action;
  assert.equal(ours("codecast.example.com:443", SERVER), "ask");
  assert.equal(ours("localhost:33013", "https://localhost:33013"), "ask");
  assert.equal(ours("[::1]:8443", "https://[::1]:8443"), "ask");
  assert.equal(ours("[::1]:443", "https://[::1]"), "ask");
  assert.equal(ours("codecast.example.com:8443", SERVER), "default");
});

test("with no custom server nothing is in scope", () => {
  assert.equal(certScope({ settings: {}, customServer: null }).size, 0);
});

test("the scope is the server and the Convex address saved with its access headers, exact origins only", () => {
  const settings = { customServerAccess: { origin: SERVER, convex: `${CONVEX}/path`, headers: [{ name: "X", sealed: "s" }] } };
  assert.deepEqual([...certScope({ settings, customServer: SERVER })].sort(), [SERVER, CONVEX]);
  // Access headers saved for another server do not widen this one's scope.
  const other = { customServerAccess: { origin: "https://other.example.com", convex: CONVEX, headers: [] } };
  assert.deepEqual([...certScope({ settings: other, customServer: SERVER })], [SERVER]);
  // A cleartext Convex address cannot carry a certificate.
  const plain = { customServerAccess: { origin: SERVER, convex: "http://convex.example.com", headers: [] } };
  assert.deepEqual([...certScope({ settings: plain, customServer: SERVER })], [SERVER]);
});

test("a remembered identity among the candidates is used, however many there are", () => {
  const remembered = new Map([[SERVER, { fingerprint: certKey(BOB), subject: "", issuer: "" }]]);
  const verdict = decide({ url: SERVER_HP, list: [ALICE, BOB], scope: scopeOf(SERVER), remembered });
  assert.equal(verdict.action, "use");
  assert.equal(verdict.cert, BOB);
});

test("the memory is per origin: one origin's choice is not another's", () => {
  const remembered = new Map([[SERVER, { fingerprint: certKey(ALICE), subject: "", issuer: "" }]]);
  const verdict = decide({ url: CONVEX_HP, list: [ALICE, BOB], scope: scopeOf(SERVER, CONVEX), remembered });
  assert.equal(verdict.action, "ask");
});

test("one candidate and nothing remembered: the person is asked once, an unrelated identity is never sent unasked", () => {
  const verdict = decide({ url: SERVER_HP, list: [ALICE], scope: scopeOf(SERVER), remembered: new Map() });
  assert.equal(verdict.action, "ask");
  assert.deepEqual(verdict.candidates, [ALICE]);
});

test("several candidates and nothing remembered: the person picks", () => {
  const verdict = decide({ url: SERVER_HP, list: [ALICE, BOB], scope: scopeOf(SERVER), remembered: new Map() });
  assert.equal(verdict.action, "ask");
  assert.deepEqual(verdict.candidates, [ALICE, BOB]);
});

test("a remembered identity the store no longer offers is asked about again, however many are left", () => {
  const remembered = new Map([[SERVER, { fingerprint: "sha256/gone", subject: "", issuer: "" }]]);
  assert.equal(decide({ url: SERVER_HP, list: [ALICE, BOB], scope: scopeOf(SERVER), remembered }).action, "ask");
  assert.equal(decide({ url: SERVER_HP, list: [ALICE], scope: scopeOf(SERVER), remembered }).action, "ask");
});

test("no candidate at all is left to Electron, and an object that is no certificate is not a candidate", () => {
  for (const list of [[], [{}, null, "x"], undefined]) {
    assert.deepEqual(decide({ url: SERVER_HP, list, scope: scopeOf(SERVER), remembered: new Map() }), { action: "default" });
  }
});

test("a certificate is identified by its fingerprint, else its serial and issuer", () => {
  assert.equal(certKey(ALICE), "sha256/alice");
  assert.equal(certKey({ serialNumber: "07", issuerName: "CN=CA" }), "CN=CA#07");
  assert.equal(certKey({}), null);
  assert.equal(certKey(null), null);
});

test("describing a certificate shows who and until when, never the certificate itself", () => {
  const d = describeCert(ALICE);
  assert.deepEqual(Object.keys(d).sort(), ["expired", "expires", "issuer", "subject"]);
  assert.equal(d.subject, "CN=alice");
  assert.equal(d.expired, false);
  assert.equal(describeCert(cert("old", { validExpiry: 1_000_000 })).expired, true);
});

test("only the stored identities for this server are read back", () => {
  const settings = rememberIdentity({ settings: {}, customServer: SERVER, origin: SERVER, cert: ALICE });
  assert.deepEqual(settings, { origin: SERVER, identities: { [SERVER]: { fingerprint: "sha256/alice", subject: "CN=alice", issuer: "CN=Example CA" } } });
  assert.ok(!JSON.stringify(settings).includes("BEGIN CERTIFICATE"), "the certificate's bytes are not stored");
  assert.equal(rememberedIdentities({ settings: { customServerCert: settings }, customServer: SERVER }).get(SERVER).fingerprint, "sha256/alice");
  assert.equal(rememberedIdentities({ settings: { customServerCert: settings }, customServer: "https://other.example.com" }).size, 0);
  assert.equal(rememberedIdentities({ settings: { customServerCert: { origin: SERVER, identities: "x" } }, customServer: SERVER }).size, 0);
  assert.equal(rememberedIdentities({ settings: {}, customServer: SERVER }).size, 0);
  // A second origin joins the first.
  const both = rememberIdentity({ settings: { customServerCert: settings }, customServer: SERVER, origin: CONVEX, cert: BOB });
  assert.deepEqual(Object.keys(both.identities).sort(), [SERVER, CONVEX]);
});

test("the net errors a refused certificate ends a load with are recognised, others are not", () => {
  for (const code of [-110, -117, -135, -136, -141]) assert.equal(isClientCertError(code), true, String(code));
  for (const code of [-3, -105, -200, -202, 0]) assert.equal(isClientCertError(code), false, String(code));
});

// The handler, with a settings file held in memory and a picker the test answers.
// A fake web contents: `app` says whether it is in the app's own session (what isAppSession reads), `page` is its own URL.
const appContents = (page = `${SERVER}/inbox`) => ({ app: true, getURL: () => page });
const paneContents = (page = "https://evil.example/") => ({ app: false, getURL: () => page });
function rig({ customServer = SERVER, settings = {}, pickWith, updateThrows = false, askThrows = false, isAppSession = (contents) => contents?.app === true } = {}) {
  const store = { ...settings };
  const told = [];
  const asked = [];
  const selector = createClientCertSelector({
    customServer,
    settings: { load: () => store, update: (patch) => { if (updateThrows) throw new Error("EACCES"); return Object.assign(store, patch); } },
    ask: (origin, candidates) => {
      asked.push({ origin, candidates });
      if (askThrows) throw new Error("no window");
      return Promise.resolve(pickWith ? pickWith(candidates) : null);
    },
    tell: (say) => told.push(say),
    isAppSession,
  });
  const fire = (url, list, contents = appContents()) => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    let answered;
    const done = new Promise((resolve) => { answered = (...args) => resolve(args); });
    const verdict = selector.handle(event, url, list, answered, contents);
    return { event, verdict, done };
  };
  return { store, told, asked, selector, fire };
}

// Electron's own answer to an event nobody handles is the store's first certificate, so every request the app does not answer is
// refused outright: the event is prevented and the callback gets no certificate.
const refused = async (r, fired) => {
  assert.equal(fired.event.prevented, true, "Electron must not take the store's first certificate itself");
  assert.deepEqual(await fired.done, []);
  assert.equal(fired.verdict.action, "default");
  assert.deepEqual(r.asked, [], "no picker opens");
  assert.equal(r.store.customServerCert, undefined, "nothing is remembered");
  assert.deepEqual(r.told, []);
};

test("another origin gets no certificate: prevented, answered with nothing, no picker, nothing remembered", async () => {
  const r = rig();
  await refused(r, r.fire("elsewhere.example.com:443", [ALICE, BOB]));
});

test("a browser pane's request to the server's origin gets no certificate, even with one remembered, and never opens the picker", async () => {
  const remembered = { customServerCert: { origin: SERVER, identities: { [SERVER]: { fingerprint: "sha256/bob", subject: "", issuer: "" } } } };
  const withMemory = rig({ settings: remembered });
  const answered = await withMemory.fire(SERVER_HP, [ALICE, BOB], paneContents(`${SERVER}/anything`)).done;
  assert.deepEqual(answered, []);
  // A third-party page in the pane (an image, a form post, a no-cors fetch aimed at the server), nothing remembered, several certificates.
  const r = rig();
  await refused(r, r.fire(SERVER_HP, [ALICE, BOB], paneContents()));
  const single = rig();
  await refused(single, single.fire(SERVER_HP, [ALICE], paneContents()));
});

test("the app's window loading the server is answered whatever its own URL still says: the handshake comes before the navigation commits", async () => {
  // Electron reports "" for a window's first load, and the page it is leaving for a later one (checked on Electron 44).
  const remembered = { customServerCert: { origin: SERVER, identities: { [SERVER]: { fingerprint: "sha256/alice", subject: "", issuer: "" } } } };
  for (const page of ["", "data:text/html,<p>loading</p>", "file:///app/offline.html"]) {
    const r = rig({ settings: remembered });
    assert.deepEqual(await r.fire(SERVER_HP, [ALICE, BOB], appContents(page)).done, [ALICE], page);
  }
  // With nothing remembered, the first load is what opens the picker.
  const fresh = rig({ pickWith: (c) => c[1] });
  assert.deepEqual(await fresh.fire(SERVER_HP, [ALICE, BOB], appContents("")).done, [BOB]);
  assert.equal(fresh.asked.length, 1);
});

test("a request with no web contents, or one whose session cannot be read, is refused", async () => {
  const a = rig();
  await refused(a, a.fire(SERVER_HP, [ALICE, BOB], null));
  const b = rig({ isAppSession: () => { throw new Error("destroyed"); } });
  await refused(b, b.fire(SERVER_HP, [ALICE, BOB]));
});

test("an app page at the Convex origin is answered for the server's origin, and the server's page for the Convex origin", async () => {
  const settings = { customServerAccess: { origin: SERVER, convex: CONVEX, headers: [] } };
  const r = rig({ settings, pickWith: (c) => c[0] });
  assert.deepEqual(await r.fire(SERVER_HP, [ALICE], appContents(`${CONVEX}/`)).done, [ALICE]);
  assert.deepEqual(await r.fire(CONVEX_HP, [BOB], appContents(`${SERVER}/inbox`)).done, [BOB]);
});

test("with no custom server nothing is in scope, so nothing is answered (main.js registers no handler then)", async () => {
  const r = rig({ customServer: null });
  await refused(r, r.fire(SERVER_HP, [ALICE, BOB]));
});

test("the one candidate is asked about once, and the pick is remembered for the server's origin", async () => {
  const r = rig({ pickWith: (c) => c[0] });
  const fired = r.fire(SERVER_HP, [ALICE]);
  assert.equal(fired.event.prevented, true, "Electron must not take the store's first certificate itself");
  assert.deepEqual(await fired.done, [ALICE]);
  assert.equal(r.asked.length, 1);
  assert.deepEqual(r.asked[0].candidates, [ALICE]);
  assert.equal(r.store.customServerCert.identities[SERVER].fingerprint, "sha256/alice");
  // Remembered: the next request does not ask.
  assert.deepEqual(await r.fire(SERVER_HP, [ALICE]).done, [ALICE]);
  assert.equal(r.asked.length, 1);
});

test("declining the picker for the one candidate sends nothing and remembers nothing", async () => {
  const r = rig({ pickWith: () => null });
  assert.deepEqual(await r.fire(SERVER_HP, [ALICE]).done, [undefined]);
  assert.equal(r.store.customServerCert, undefined);
});

test("a settings file that cannot be written does not leave the handshake hanging: the certificate still answers", async () => {
  const one = rig({ updateThrows: true, pickWith: (c) => c[0] });
  const fired = one.fire(SERVER_HP, [ALICE]);
  assert.equal(fired.event.prevented, true);
  assert.deepEqual(await fired.done, [ALICE]);
  assert.equal(one.store.customServerCert, undefined, "nothing was remembered, so it is asked again next time");

  const picked = rig({ updateThrows: true, pickWith: (c) => c[1] });
  assert.deepEqual(await picked.fire(SERVER_HP, [ALICE, BOB]).done, [BOB]);
});

test("a picker that cannot open answers with no certificate, not a hang or an unhandled rejection", async () => {
  const r = rig({ askThrows: true });
  assert.deepEqual(await r.fire(SERVER_HP, [ALICE, BOB]).done, []);
  assert.equal(r.store.customServerCert, undefined);
});

test("a remembered identity answers every later request without asking, other candidates ignored", async () => {
  const r = rig({ settings: { customServerCert: { origin: SERVER, identities: { [SERVER]: { fingerprint: "sha256/bob", subject: "", issuer: "" } } } } });
  const fired = r.fire(SERVER_HP, [ALICE, BOB]);
  assert.deepEqual(await fired.done, [BOB]);
  assert.deepEqual(r.asked, []);
});

test("several candidates ask once for all the windows that ask together, and the pick is remembered", async () => {
  const r = rig({ pickWith: (candidates) => candidates[1] });
  const a = r.fire(SERVER_HP, [ALICE, BOB]);
  const b = r.fire(SERVER_HP, [ALICE, BOB]);
  assert.deepEqual(await a.done, [BOB]);
  assert.deepEqual(await b.done, [BOB]);
  assert.equal(r.asked.length, 1);
  assert.equal(r.store.customServerCert.identities[SERVER].fingerprint, "sha256/bob");
  // The next request does not ask.
  assert.deepEqual(await r.fire(SERVER_HP, [ALICE, BOB]).done, [BOB]);
  assert.equal(r.asked.length, 1);
});

test("cancelling the picker answers with no certificate and remembers nothing, so it asks again next time", async () => {
  const r = rig({ pickWith: () => null });
  assert.deepEqual(await r.fire(SERVER_HP, [ALICE, BOB]).done, [undefined]);
  assert.equal(r.store.customServerCert, undefined);
  await r.fire(SERVER_HP, [ALICE, BOB]).done;
  assert.equal(r.asked.length, 2);
});

test("a picker that answers with a certificate Electron did not offer is not believed", async () => {
  const r = rig({ pickWith: () => cert("mallory") });
  assert.deepEqual(await r.fire(SERVER_HP, [ALICE, BOB]).done, [undefined]);
  assert.equal(r.store.customServerCert, undefined);
});

test("the Convex address of the server is answered for too, and remembered under its own origin", async () => {
  const settings = { customServerAccess: { origin: SERVER, convex: CONVEX, headers: [] } };
  const r = rig({ settings, pickWith: (c) => c[0] });
  await r.fire(SERVER_HP, [ALICE]).done;
  await r.fire(CONVEX_HP, [BOB]).done;
  assert.deepEqual(Object.keys(r.store.customServerCert.identities).sort(), [SERVER, CONVEX]);
  assert.equal(r.store.customServerCert.identities[CONVEX].fingerprint, "sha256/bob");
});

test("a refused certificate is said once per server, for the server's origins only", () => {
  const r = rig();
  r.selector.failed(SERVER);
  r.selector.failed(SERVER);
  r.selector.failed("https://elsewhere.example.com");
  assert.equal(r.told.length, 1);
  assert.match(r.told[0].message, /^https:\/\/codecast\.example\.com did not accept the client certificate/);
  assert.match(r.told[0].detail, /Codecast > Client Certificate/);
});

test("nothing said holds a certificate's bytes, a key or a fingerprint", async () => {
  const r = rig();
  r.selector.failed(SERVER);
  const text = JSON.stringify(r.told);
  assert.ok(!/BEGIN|sha256|PRIVATE/.test(text));
});
