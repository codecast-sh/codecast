// Run: node --test packages/electron/customServer.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { normalizeServerUrl, storedServer, resolveServer, serverPromptUrl, promptAnswer, createServerSwitch } = require("./customServer");
const { shellOrigins } = require("./shellAuthority");

test("an address normalizes to its https origin", () => {
  assert.equal(normalizeServerUrl("https://codecast.example.com"), "https://codecast.example.com");
  assert.equal(normalizeServerUrl("  https://Codecast.Example.com/inbox?x=1#y  "), "https://codecast.example.com");
  assert.equal(normalizeServerUrl("https://codecast.example.com:8443/"), "https://codecast.example.com:8443");
  assert.equal(normalizeServerUrl("https://codecast.example.com:443"), "https://codecast.example.com");
  assert.equal(normalizeServerUrl("https://codecast.sh"), "https://codecast.sh");
});

test("only https without credentials is accepted, and never the local dev site", () => {
  for (const bad of [
    "http://codecast.example.com",
    "ws://codecast.example.com",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,x",
    "https://user:pass@codecast.example.com",
    "https://user@codecast.example.com",
    "https://local.codecast.sh",
    "https://",
    "codecast.example.com",
    "not a url",
    "",
    "   ",
    `https://${"a".repeat(2050)}.com`,
    null,
    undefined,
    42,
    { href: "https://codecast.example.com" },
  ]) {
    assert.equal(normalizeServerUrl(bad), null, String(bad));
  }
});

test("a typed bare host means https, and a typed http address is still refused", () => {
  assert.equal(normalizeServerUrl("codecast.example.com", { bareHost: true }), "https://codecast.example.com");
  assert.equal(normalizeServerUrl("codecast.example.com:8443/inbox", { bareHost: true }), "https://codecast.example.com:8443");
  assert.equal(normalizeServerUrl("http://codecast.example.com", { bareHost: true }), null);
  assert.equal(normalizeServerUrl("ftp://codecast.example.com", { bareHost: true }), null);
  assert.equal(normalizeServerUrl("local.codecast.sh", { bareHost: true }), null);
});

test("a stored value that is missing, malformed, codecast.sh or not https means no custom server", () => {
  for (const bad of [undefined, null, "", "garbage", "http://codecast.example.com", "https://codecast.sh", "https://codecast.sh/", ["https://codecast.example.com"], true]) {
    assert.equal(storedServer(bad), null, String(bad));
  }
  assert.equal(storedServer("https://codecast.example.com"), "https://codecast.example.com");
});

test("CODECAST_URL wins, then the allowed local site, then the custom server, then codecast.sh", () => {
  const settings = { customServer: "https://codecast.example.com", env: "local" };
  assert.deepEqual(resolveServer({ envUrl: "https://dev.example.com", localDev: true, settings }), { baseUrl: "https://dev.example.com", customServer: null });
  assert.deepEqual(resolveServer({ envUrl: undefined, localDev: true, settings }), { baseUrl: "https://local.codecast.sh", customServer: null });
  assert.deepEqual(resolveServer({ envUrl: undefined, localDev: false, settings }), { baseUrl: "https://codecast.example.com", customServer: "https://codecast.example.com" });
  assert.deepEqual(resolveServer({ envUrl: "", localDev: false, settings: { customServer: "http://codecast.example.com" } }), { baseUrl: "https://codecast.sh", customServer: null });
  assert.deepEqual(resolveServer({ envUrl: undefined, localDev: false, settings: {} }), { baseUrl: "https://codecast.sh", customServer: null });
  assert.deepEqual(resolveServer({ envUrl: undefined, localDev: false, settings: undefined }), { baseUrl: "https://codecast.sh", customServer: null });
});

test("the custom server joins the shell origins by exact origin, and nothing else does", () => {
  const { baseUrl } = resolveServer({ envUrl: undefined, localDev: false, settings: { customServer: "https://codecast.example.com/inbox" } });
  const origins = shellOrigins({ localDev: false, baseUrl });
  assert.deepEqual(origins, ["https://codecast.sh", "https://codecast.example.com"]);
  for (const other of ["https://evil.codecast.example.com", "https://codecast.example.com:8443", "http://codecast.example.com", "https://codecast.example.com.evil.test"]) {
    assert.equal(origins.includes(new URL(other).origin), false, other);
  }
  const malformed = resolveServer({ envUrl: undefined, localDev: false, settings: { customServer: "nope" } });
  assert.deepEqual(shellOrigins({ localDev: false, baseUrl: malformed.baseUrl }), ["https://codecast.sh"]);
});

test("the address window answers through its title", () => {
  assert.equal(promptAnswer("Use Another Server"), undefined, "the page's own title is no answer");
  assert.equal(promptAnswer("answer:cancel"), null);
  assert.equal(promptAnswer(`answer:set:${encodeURIComponent("https://a.test/#x")}`), "https://a.test/#x");
  assert.equal(promptAnswer("answer:set:"), "");
  assert.equal(promptAnswer("answer:set:%E0%A4%A"), undefined);
  assert.equal(promptAnswer("answer:other"), undefined);
  assert.equal(promptAnswer("set:https://a.test"), undefined);
  assert.equal(promptAnswer(undefined), undefined);
});

test("the address window prefills the current server without letting it break out of the field", () => {
  const html = decodeURIComponent(serverPromptUrl('"><script>x()</script>').slice("data:text/html;charset=utf-8,".length));
  assert.ok(!html.includes('"><script>x()'));
  assert.ok(html.includes("&#34;&#62;&#60;script&#62;"));
  assert.match(html, /Content-Security-Policy/);
});

// A stand-in BrowserWindow whose page answers with `reply` once it loads.
function promptWindow(reply) {
  const made = [];
  class Win extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: (h) => { this.openHandler = h; } });
      made.push(this);
    }
    loadURL(url) {
      this.url = url;
      setImmediate(() => {
        this.emit("ready-to-show");
        this.emit("page-title-updated", { preventDefault: () => {} }, "Use Another Server");
        if (reply === "close") return this.close();
        this.emit("page-title-updated", { preventDefault: () => {} }, `answer:${reply}`);
      });
    }
    show() {}
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; this.emit("closed"); }
  }
  return { Win, made };
}

function rig({ reply, confirm = 0, current = null, envUrl, stored = {} }) {
  const { Win, made } = promptWindow(reply);
  const boxes = [];
  const writes = [];
  let relaunches = 0;
  const sw = createServerSwitch({
    BrowserWindow: Win,
    dialog: { showMessageBox: async (opts) => { boxes.push(opts); return { response: opts.buttons.length > 1 ? confirm : 0 }; } },
    settings: { load: () => stored, update: (patch) => writes.push(patch) },
    relaunch: () => { relaunches++; },
    current,
    envUrl,
  });
  return { sw, made, boxes, writes, relaunches: () => relaunches };
}

test("the address window has no preload, no node and a sandbox", async () => {
  const r = rig({ reply: "cancel" });
  await r.sw.choose();
  const prefs = r.made[0].options.webPreferences;
  assert.equal(prefs.preload, undefined);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.contextIsolation, true);
  assert.deepEqual(r.made[0].openHandler(), { action: "deny" });
  const nav = { prevented: false, preventDefault() { this.prevented = true; } };
  r.made[0].webContents.emit("will-navigate", nav, "https://evil.test/");
  assert.equal(nav.prevented, true);
});

test("a confirmed server is stored as its origin and the app relaunches", async () => {
  const r = rig({ reply: `set:${encodeURIComponent("codecast.example.com/inbox")}`, confirm: 1 });
  await r.sw.choose();
  const confirm = r.boxes.at(-1);
  assert.match(confirm.message, /https:\/\/codecast\.example\.com/);
  assert.match(confirm.detail, /native access/);
  assert.equal(confirm.buttons[confirm.defaultId], "Cancel", "Cancel is the default");
  assert.equal(confirm.cancelId, confirm.defaultId);
  assert.deepEqual(r.writes, [{ customServer: "https://codecast.example.com", customServerAccess: undefined, customServerCert: undefined, servers: { "https://codecast.example.com": {} } }]);
  assert.equal(r.relaunches(), 1);
});

test("adding a second server parks the first one's header and certificate instead of dropping them", async () => {
  const first = "https://codecast.example.com";
  const access = { origin: first, headers: [{ name: "X-Token", sealed: "c2VhbGVk" }] };
  const cert = { origin: first, identities: {} };
  const stored = { customServer: first, customServerAccess: access, customServerCert: cert };
  const r = rig({ reply: `set:${encodeURIComponent("https://second.example.com")}`, confirm: 1, current: first, stored });
  await r.sw.choose();
  assert.deepEqual(r.writes, [{
    customServer: "https://second.example.com",
    customServerAccess: undefined,
    customServerCert: undefined,
    servers: { [first]: { access, cert }, "https://second.example.com": {} },
  }]);
  assert.match(r.boxes.at(-1).detail, /stay signed in/);
});

test("declining the confirm, cancelling or closing the window changes nothing", async () => {
  for (const [reply, confirm] of [[`set:${encodeURIComponent("https://codecast.example.com")}`, 0], ["cancel", 1], ["close", 1]]) {
    const r = rig({ reply, confirm });
    await r.sw.choose();
    assert.deepEqual(r.writes, [], reply);
    assert.equal(r.relaunches(), 0, reply);
  }
});

test("an address that is not https is refused before any confirm", async () => {
  for (const typed of ["http://codecast.example.com", "javascript:alert(1)", "https://user:pw@codecast.example.com", ""]) {
    const r = rig({ reply: `set:${encodeURIComponent(typed)}`, confirm: 1 });
    await r.sw.choose();
    assert.equal(r.boxes.length, 1, typed);
    assert.equal(r.boxes[0].type, "warning");
    assert.deepEqual(r.writes, [], typed);
  }
});

test("with CODECAST_URL set, choosing a server only says the variable wins", async () => {
  const r = rig({ reply: "cancel", envUrl: "https://dev.example.com" });
  await r.sw.choose();
  assert.equal(r.made.length, 0);
  assert.match(r.boxes[0].detail, /CODECAST_URL/);
  assert.deepEqual(r.writes, []);
});

test("choosing the server this run already loads writes nothing, so its saved access headers stay", async () => {
  const r = rig({ reply: `set:${encodeURIComponent("https://codecast.example.com/inbox")}`, confirm: 1, current: "https://codecast.example.com" });
  await r.sw.choose();
  assert.deepEqual(r.writes, []);
  assert.equal(r.boxes.length, 0, "no confirm is shown");
  assert.equal(r.relaunches(), 0);
});

test("Use codecast.sh clears the stored server after a confirm that defaults to Cancel", async () => {
  const r = rig({ reply: "cancel", confirm: 1, current: "https://codecast.example.com", stored: { customServer: "https://codecast.example.com" } });
  await r.sw.use(null);
  const box = r.boxes[0];
  assert.equal(box.buttons[box.defaultId], "Cancel");
  assert.deepEqual(r.writes, [{ customServer: undefined, customServerAccess: undefined, customServerCert: undefined, servers: { "https://codecast.example.com": {} } }]);
  assert.equal(r.relaunches(), 1);

  const none = rig({ reply: "cancel", confirm: 1, current: null });
  await none.sw.use(null);
  assert.deepEqual(none.boxes, []);
  assert.deepEqual(none.writes, []);
});

test("typing codecast.sh on a custom server goes back to codecast.sh", async () => {
  const r = rig({ reply: `set:${encodeURIComponent("codecast.sh")}`, confirm: 1, current: "https://codecast.example.com", stored: { customServer: "https://codecast.example.com" } });
  await r.sw.choose();
  assert.deepEqual(r.writes, [{ customServer: undefined, customServerAccess: undefined, customServerCert: undefined, servers: { "https://codecast.example.com": {} } }]);
});

test("a second press while the window is open opens no second window", async () => {
  const r = rig({ reply: "cancel" });
  await Promise.all([r.sw.choose(), r.sw.choose()]);
  assert.equal(r.made.length, 1);
});
