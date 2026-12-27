// Run: node --test packages/electron/installedApps/macHost.proxy.test.js
//
// The Mac host's side of an app from a self-hosted server behind an access
// proxy: what a shim is told when it asks for the cookie, the one retry after a
// refusal, what running shims hear when the headers go, and that no cookie
// ever reaches a log. Fake shims speak the socket's wire; the proxy's answers
// are the exchange's (serverPages exchangeProxyCookies has its own tests).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { createMacHost, pageUrlFor } = require("./macHost");
const { readInfo } = require("../appshim/install");
const { writeSolidPng } = require("../appshim/fixtures");

const mac = process.platform === "darwin";
const { PageError, SERVER_WORDS, createServerPages } = require("./serverPages");
const { sealAccess } = require("../accessHeaders");

const SLUG = "vitals";
const PAGES = "https://pages.example.com";
// Fake value, built at run time: no token-shaped literal lives in the source.
const COOKIE = ["cookie", Buffer.from("session-0123456789").toString("hex")].join("-");
const GOOD = { cookies: [{ name: "CAS", value: COOKIE, path: "/", secure: true, httpOnly: true, sameSite: null, expires: null }], host: "pages.example.com" };

function fakeShim(socketPath, app) {
  const socket = net.createConnection(socketPath);
  const events = [];
  const waiting = new Map();
  const eventWaiters = [];
  let nextId = 1;
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = JSON.parse(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      if (line.event) {
        events.push(line);
        eventWaiters.splice(0).forEach((w) => w());
      } else waiting.get(line.id)?.(line);
    }
  });
  const send = (envelope) => new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    socket.write(`${JSON.stringify({ ...envelope, msg: { ...envelope.msg, id } })}\n`);
  });
  return {
    ready: new Promise((r) => socket.once("connect", r)),
    events,
    host: (action, data = {}) => send({ app, host: action, data, msg: {} }),
    async nextEvent(name) {
      for (;;) {
        const found = events.find((e) => e.event === name && !e.seen);
        if (found) { found.seen = true; return found.data; }
        await new Promise((r) => eventWaiters.push(r));
      }
    },
    close: () => new Promise((r) => { socket.once("close", r); socket.end(); }),
  };
}

function rig({ record = { slug: SLUG, name: "Vitals", page: { base: PAGES, server: "https://codecast.example.com", own: false, proxy: true } }, answer = async () => GOOD } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "machost-proxy-"));
  const socketPath = path.join(dir, "apps.sock");
  const logs = [];
  const state = { access: "ok", clock: 1_000_000, asks: 0, headersOpened: [], answer, locked: false };
  const records = { [SLUG]: record, plain: { slug: "plain", name: "Plain" } };
  const host = createMacHost({
    socketPath, hostVersion: "1.2.3", shimBinaryPath: "/usr/bin/true", root: path.join(dir, "Apps"),
    call: async () => ({ ok: true }),
    registry: { get: (slug) => records[slug] || null },
    proxyCookies: async (slug) => { state.asks += 1; return state.answer(slug); },
    pageAccess: () => ({ state: state.access, pairs: null }),
    pageLocked: async () => state.locked,
    openAccessHeaders: (slug) => state.headersOpened.push(slug),
    now: () => state.clock,
    log: (...a) => logs.push(a.join(" ")),
    register: false, home: path.join(dir, "home"),
  });
  return { dir, socketPath, host, state, logs };
}

async function withShim(r, fn, app = SLUG) {
  await r.host.serve();
  const shim = fakeShim(r.socketPath, app);
  await shim.ready;
  try {
    await fn(shim);
  } finally {
    await shim.close();
    await r.host.stop();
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
}

test("a shim that asks gets the proxy's cookie, once for asks that come together", async () => {
  const r = rig();
  let release;
  r.state.answer = () => new Promise((resolve) => { release = () => resolve(GOOD); });
  await withShim(r, async (shim) => {
    const a = shim.host("proxy-cookies");
    const b = shim.host("proxy-cookies");
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const [x, y] = await Promise.all([a, b]);
    assert.deepEqual(x.value, { state: "ok", cookies: GOOD.cookies, host: "pages.example.com" });
    assert.deepEqual(y.value, x.value);
    assert.equal(r.state.asks, 1, "one exchange with the proxy for both");
    r.state.answer = async () => GOOD;
    await shim.host("proxy-cookies");
    assert.equal(r.state.asks, 2, "a later ask is a new exchange");
  });
});

test("a refusal comes back as words and a control, never as an error the shim has to read", async () => {
  for (const [code, headers] of [["proxy", true], ["headers-gone", true], ["no-cookie", false], ["cookie-refused", false], ["cookie-domain", false], ["unreachable", false]]) {
    const r = rig({ answer: async () => { throw new PageError(code); } });
    await withShim(r, async (shim) => {
      const reply = await shim.host("proxy-cookies");
      assert.equal(reply.ok, true, code);
      assert.equal(reply.value.state, code);
      assert.equal(reply.value.headers, headers, `${code}: Access Headers offered or not`);
      assert.ok(reply.value.title && reply.value.detail, code);
      assert.equal("cookies" in reply.value, false);
      if (SERVER_WORDS[code] && !["proxy", "headers-gone"].includes(code)) assert.equal(reply.value.detail, SERVER_WORDS[code], code);
    });
  }
});

test("one retry after a refusal gets a fresh exchange, a second within ten minutes gets the message and no exchange: no loop", async () => {
  const r = rig();
  await withShim(r, async (shim) => {
    assert.equal((await shim.host("proxy-cookies")).value.state, "ok");
    assert.equal(r.state.asks, 1);
    // The cookie expired: the page was refused, the shim asks once more.
    const first = await shim.host("proxy-retry");
    assert.equal(first.value.state, "ok");
    assert.equal(r.state.asks, 2);
    // It was refused again at once: the message, and the proxy is not asked again.
    for (let i = 0; i < 5; i += 1) {
      r.state.clock += 1000;
      const again = await shim.host("proxy-retry");
      assert.equal(again.value.state, "proxy", "the message");
      assert.equal(again.value.headers, true);
    }
    assert.equal(r.state.asks, 2, "no exchange for any of them");
    // Hours later the cookie really expired once more: one more retry is allowed.
    r.state.clock += 11 * 60 * 1000;
    assert.equal((await shim.host("proxy-retry")).value.state, "ok");
    assert.equal(r.state.asks, 3);
    assert.equal((await shim.host("proxy-retry")).value.state, "proxy");
    assert.equal(r.state.asks, 3);
  });
});

test("a 403 that is Codecast's own team gate is no refusal of the proxy: no exchange, no retry spent", async () => {
  const r = rig();
  await withShim(r, async (shim) => {
    r.state.locked = true;
    assert.deepEqual((await shim.host("proxy-retry", { kind: "page", status: 403 })).value, { state: "locked" });
    assert.equal(r.state.asks, 0);
    // A file's 403 is never the gate, and a 401 is never Codecast's.
    r.state.locked = false;
    assert.equal((await shim.host("proxy-retry", { kind: "file", status: 403 })).value.state, "ok");
    r.state.locked = true;
    assert.equal((await shim.host("proxy-retry", { kind: "page", status: 401 })).value.state, "proxy", "the retry was spent on the file");
  });
});

test("a shim hears how its access stands each time it connects, whether or not anything is remembered", async () => {
  const r = rig();
  r.state.access = "headers-gone";
  r.state.answer = async () => { throw new PageError("headers-gone"); };
  await r.host.serve();
  const first = fakeShim(r.socketPath, SLUG);
  await first.ready;
  try {
    await first.host("report", {});
    const gone = await first.nextEvent("host-access");
    assert.equal(gone.state, "headers-gone");
    assert.equal(gone.headers, true);
    await first.close();
    // Back while the headers are still gone: told again, whatever it held.
    const second = fakeShim(r.socketPath, SLUG);
    await second.ready;
    await second.host("report", {});
    assert.equal((await second.nextEvent("host-access")).state, "headers-gone");
    await second.close();
    // Back with the headers saved again, after being told they were gone: told it may open.
    r.state.access = "ok";
    const third = fakeShim(r.socketPath, SLUG);
    await third.ready;
    await third.host("report", {});
    assert.deepEqual(await third.nextEvent("host-access"), { state: "ok" });
    await third.close();
  } finally {
    await r.host.stop();
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
  // Codecast restarted after the stop, with the headers back: it remembers no stop, and the shim still hears.
  await withShim(rig(), async (shim) => {
    await shim.host("report", {});
    assert.deepEqual(await shim.nextEvent("host-access"), { state: "ok" });
  });
});

test("the server removed while its proxy's answer is held back: the shim hears the stop, and the reply is the stop, not a cookie", async () => {
  const SERVER = "https://codecast.example.com";
  const vault = { available: () => true, seal: (t) => `S:${t}`, open: (s) => s.slice(2) };
  let file = { customServer: SERVER, customServerAccess: sealAccess({ origin: SERVER, convex: null, headers: [{ name: "X-Proxy-Id", value: "abc" }], vault }) };
  let arrived;
  let release;
  const waiting = new Promise((resolve) => { arrived = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  const fetchImpl = async (url, init = {}) => {
    const headers = new Headers(init.headers || {});
    if (!url.startsWith(`${PAGES}/`)) return new Response("", { status: 403 });
    if (headers.has("x-proxy-id")) return new Response(JSON.stringify({ slug: SLUG }), { headers: { "content-type": "application/json", "set-cookie": `CAS=${COOKIE}; Path=/; Secure` } });
    arrived();
    await held;
    return new Response(JSON.stringify({ slug: SLUG }), { headers: { "content-type": "application/json" } });
  };
  const pages = createServerPages({ server: SERVER, settings: { load: () => file }, vault, fetchImpl });
  const page = { base: PAGES, server: SERVER, own: false, proxy: true };
  const r = rig({ answer: () => pages.cookies({ page, slug: SLUG, gate: {} }) });
  await withShim(r, async (shim) => {
    await shim.host("report", {});
    assert.deepEqual(await shim.nextEvent("host-access"), { state: "ok" });
    const reply = shim.host("proxy-cookies");
    await waiting;
    file = {};
    r.state.access = pages.accessOf(page).state;
    r.host.accessChanged();
    assert.equal((await shim.nextEvent("host-access")).state, "headers-gone");
    release();
    const { value } = await reply;
    assert.equal(value.state, "headers-gone");
    assert.equal("cookies" in value, false);
    assert.equal(JSON.stringify([value, shim.events]).includes(COOKIE), false);
  });
});

test("editing the headers gives a refusal that was final another try", async () => {
  const r = rig();
  await withShim(r, async (shim) => {
    await shim.host("proxy-retry");
    assert.equal((await shim.host("proxy-retry")).value.state, "proxy");
    r.host.accessChanged();
    assert.equal((await shim.host("proxy-retry")).value.state, "ok");
  });
});

test("a retry whose exchange fails says why, and does not retry by itself", async () => {
  const r = rig({ answer: async () => { throw new PageError("cookie-refused"); } });
  await withShim(r, async (shim) => {
    const reply = await shim.host("proxy-retry");
    assert.equal(reply.value.state, "cookie-refused");
    assert.equal(r.state.asks, 1);
  });
});

test("the headers removed: the proxy is asked for no cookie, the running shim is told, and it is told again when they are back", async () => {
  const r = rig();
  await withShim(r, async (shim) => {
    await shim.host("proxy-cookies");
    assert.deepEqual(await shim.nextEvent("host-access"), { state: "ok" });
    // Nothing changed yet: no further event.
    r.host.accessChanged();
    assert.equal(shim.events.filter((e) => e.event === "host-access").length, 1);
    r.state.access = "headers-gone";
    r.state.answer = async () => { throw new PageError("headers-gone"); };
    r.host.accessChanged();
    const gone = await shim.nextEvent("host-access");
    assert.equal(gone.state, "headers-gone");
    assert.equal(gone.headers, true);
    assert.match(gone.title, /removed/);
    // Asking again gets the same answer, never a cookie.
    assert.equal((await shim.host("proxy-cookies")).value.state, "headers-gone");
    // Said once: a second change notice with the same state says nothing more.
    r.host.accessChanged();
    assert.equal(shim.events.filter((e) => e.event === "host-access").length, 2);
    r.state.access = "ok";
    r.state.answer = async () => GOOD;
    r.host.accessChanged();
    assert.deepEqual(await shim.nextEvent("host-access"), { state: "ok" });
  });
});

test("a shim that asked while the headers were already gone hears when they come back", async () => {
  const r = rig({ answer: async () => { throw new PageError("headers-gone"); } });
  await withShim(r, async (shim) => {
    assert.equal((await shim.host("proxy-cookies")).value.state, "headers-gone");
    assert.deepEqual(await shim.nextEvent("host-access"), { state: "ok" }, "how it stood when it connected");
    r.state.access = "ok";
    r.host.accessChanged();
    assert.deepEqual(await shim.nextEvent("host-access"), { state: "ok" });
  });
});

test("an exchange that fails while the shim is stopped does not forget the stop: the headers back, it hears", async () => {
  const r = rig();
  let fail;
  let arrived;
  const waiting = new Promise((resolve) => { arrived = resolve; });
  r.state.answer = () => new Promise((_, reject) => { fail = () => reject(new PageError("unreachable")); arrived(); });
  await withShim(r, async (shim) => {
    const reply = shim.host("proxy-cookies");
    await waiting;
    assert.deepEqual(await shim.nextEvent("host-access"), { state: "ok" });
    r.state.access = "headers-gone";
    r.host.accessChanged();
    assert.equal((await shim.nextEvent("host-access")).state, "headers-gone");
    fail();
    await reply;
    r.state.access = "ok";
    r.host.accessChanged();
    await shim.host("report", {});
    assert.deepEqual(shim.events.filter((e) => e.event === "host-access").map((e) => e.data.state), ["ok", "headers-gone", "ok"]);
  });
});

test("an app page that now shares the backend's origin is stopped the same way", async () => {
  const r = rig();
  await withShim(r, async (shim) => {
    await shim.host("proxy-cookies");
    assert.deepEqual(await shim.nextEvent("host-access"), { state: "ok" });
    r.state.access = "own-origin";
    r.host.accessChanged();
    const stop = await shim.nextEvent("host-access");
    assert.equal(stop.state, "own-origin");
    assert.equal(stop.headers, false);
  });
});

test("only the app whose headers went hears it, and an app not behind a proxy hears nothing", async () => {
  const r = rig();
  await r.host.serve();
  const mine = fakeShim(r.socketPath, SLUG);
  const plain = fakeShim(r.socketPath, "plain");
  await Promise.all([mine.ready, plain.ready]);
  try {
    await mine.host("proxy-cookies");
    assert.deepEqual(await mine.nextEvent("host-access"), { state: "ok" });
    await plain.host("report", {});
    r.state.access = "headers-gone";
    r.host.accessChanged();
    assert.equal((await mine.nextEvent("host-access")).state, "headers-gone");
    await plain.host("report", {});
    assert.equal(plain.events.filter((e) => e.event === "host-access").length, 0);
  } finally {
    await mine.close();
    await plain.close();
    await r.host.stop();
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("a shim can ask Codecast to open Access Headers for its own app only", async () => {
  const r = rig();
  await withShim(r, async (shim) => {
    assert.equal((await shim.host("access-headers")).ok, true);
    assert.deepEqual(r.state.headersOpened, [SLUG]);
  });
});

test("the cookie reaches no log: not on success, not on a failure, not on an unknown ask", async () => {
  const spy = [];
  const keep = {};
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    keep[level] = console[level];
    console[level] = (...a) => spy.push(a.map(String).join(" "));
  }
  const r = rig();
  try {
    await withShim(r, async (shim) => {
      await shim.host("proxy-cookies");
      await shim.host("proxy-retry");
      r.state.answer = async () => { throw Object.assign(new PageError("cookie-refused"), { message: `refused ${COOKIE}`, cause: COOKIE }); };
      await shim.host("proxy-cookies");
      r.state.answer = async () => { throw new Error(`boom ${COOKIE}`); };
      await shim.host("proxy-cookies");
      await shim.host(`proxy-${COOKIE}`);
    });
  } finally {
    for (const level of Object.keys(keep)) console[level] = keep[level];
  }
  const all = [...r.logs, ...spy].join("\n");
  assert.ok(r.logs.length > 0, "failures are logged, by their code");
  assert.equal(all.includes(COOKIE), false);
  assert.match(r.logs.join("\n"), /cookie-refused/);
});

test("an app that is not behind a proxy, and a host with no cookie source, get no cookies", async () => {
  const none = rig({ answer: async () => ({ cookies: [], host: null }) });
  await withShim(none, async (shim) => {
    assert.deepEqual((await shim.host("proxy-cookies")).value, { state: "ok", cookies: [], host: null });
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "machost-proxy-"));
  const bare = createMacHost({ socketPath: path.join(dir, "apps.sock"), hostVersion: "1", shimBinaryPath: "/usr/bin/true", call: async () => ({ ok: true }), register: false });
  await bare.serve();
  const shim = fakeShim(path.join(dir, "apps.sock"), SLUG);
  await shim.ready;
  try {
    assert.deepEqual((await shim.host("proxy-cookies")).value, { state: "ok", cookies: [] });
  } finally {
    await shim.close();
    await bare.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the page a bundle opens is the address its install recorded, under that address's path", () => {
  assert.equal(pageUrlFor("k3j2h4ab", { k: "key1" }, "https://pages.example.com/cli/a"), "https://pages.example.com/cli/a/k3j2h4ab?host=app&k=key1");
  assert.equal(pageUrlFor("k3j2h4ab", {}, "https://pages.example.com:8443"), "https://pages.example.com:8443/k3j2h4ab?host=app");
  assert.equal(pageUrlFor("k3j2h4ab", { k: "key1" }), "https://a.codecast.sh/k3j2h4ab?host=app&k=key1", "codecast.sh as before");
});

test("an install tells the bundle writer whether the app sits behind a proxy, and which address it opens", async () => {
  const installer = require("../appshim/install");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "machost-proxy-opts-"));
  const shim = path.join(dir, "shim");
  fs.writeFileSync(shim, "shim");
  const png = path.join(dir, "icon.png");
  fs.writeFileSync(png, "png");
  const real = installer.install;
  const seen = [];
  installer.install = (opts) => (seen.push(opts), { path: opts.appPath });
  try {
    const host = createMacHost({ socketPath: path.join(dir, "apps.sock"), hostVersion: "1.2.3", shimBinaryPath: shim, root: path.join(dir, "Apps"), register: false, home: path.join(dir, "home"), call: async () => ({ ok: true }) });
    const info = (slug, name) => ({ slug, title: name, version: 1, app: { name, window: {}, tray: {} }, gate: { k: "key1" } });
    await host.install({ record: { slug: "aaa", page: { base: `${PAGES}/cli/a`, server: "https://codecast.example.com", own: false, proxy: true } }, info: info("aaa", "Vitals"), icons: { png } });
    await host.install({ record: { slug: "bbb", page: { base: PAGES, server: "https://codecast.example.com", own: true, proxy: false } }, info: info("bbb", "Pulse"), icons: { png } });
    await host.install({ record: { slug: "ccc" }, info: info("ccc", "Echo"), icons: { png } });
    assert.deepEqual(seen.map((o) => o.proxyCookie), [true, false, false]);
    assert.equal(seen[0].pageUrl, `${PAGES}/cli/a/aaa?host=app&k=key1`);
    assert.equal(seen[2].pageUrl, "https://a.codecast.sh/ccc?host=app&k=key1");
  } finally {
    installer.install = real;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an install behind a proxy writes a bundle with that address and the flag, and one from codecast.sh has neither", { skip: !mac, timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "machost-proxy-"));
  const shim = path.join(dir, "shim");
  fs.copyFileSync("/usr/bin/true", shim);
  const png = writeSolidPng(path.join(dir, "icon.png"));
  const host = createMacHost({ socketPath: path.join(dir, "apps.sock"), hostVersion: "1.2.3", shimBinaryPath: shim, root: path.join(dir, "Apps"), register: false, home: path.join(dir, "home"), call: async () => ({ ok: true }) });
  const info = (slug, name) => ({ slug, title: name, version: 1, app: { name, window: {}, tray: {} }, gate: { k: "key1" } });
  const proxied = await host.install({ record: { slug: "aaa", page: { base: `${PAGES}/cli/a`, server: "https://codecast.example.com", own: false, proxy: true } }, info: info("aaa", "Vitals"), icons: { png } });
  const plain = await host.install({ record: { slug: "bbb" }, info: info("bbb", "Pulse"), icons: { png } });
  const a = readInfo(proxied.bundlePath);
  assert.equal(a.CodecastPageUrl, `${PAGES}/cli/a/aaa?host=app&k=key1`);
  assert.equal(a.CodecastProxyCookie, true);
  const b = readInfo(plain.bundlePath);
  assert.equal(b.CodecastPageUrl, "https://a.codecast.sh/bbb?host=app&k=key1");
  assert.equal("CodecastProxyCookie" in b, false);
  // Nothing of a header or a cookie is in either bundle.
  for (const bundle of [proxied.bundlePath, plain.bundlePath]) assert.equal(fs.readFileSync(path.join(bundle, "Contents", "Info.plist"), "utf8").toLowerCase().replace(/codecastproxycookie/g, "").includes("cookie"), false);
});
