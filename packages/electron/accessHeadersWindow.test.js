// Run: node --test packages/electron/accessHeadersWindow.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { headersPromptUrl, headersAnswer, createHeadersEditor, ANSWER_SCHEME } = require("./accessHeadersWindow");
const { createVault, resolveAccess } = require("./accessHeaders");

// Fake values, built at run time: no real token shape lives in the source.
const SECRET = ["secret", Buffer.from("proxy-token-0123456789").toString("hex")].join("-");
const SERVER = "https://codecast.example.com";
const CONVEX = "https://convex.example.com";

const fakeSafeStorage = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (text) => Buffer.from([...Buffer.from(text)].map((b) => b ^ 0x5a)),
  decryptString: (buf) => Buffer.from([...buf].map((b) => b ^ 0x5a)).toString(),
});
const answerFor = (form) => `headers:${encodeURIComponent(JSON.stringify(form))}`;

/** A BrowserWindow that answers as the page would: `reply` is what follows "codecast-answer:", or "close". */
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
        this.emit("page-title-updated", { preventDefault: () => {} }, "Access Headers");
        if (reply === "close") return this.close();
        this.webContents.emit("will-navigate", { preventDefault: () => {} }, `${ANSWER_SCHEME}${reply}`);
      });
    }
    show() {}
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; this.emit("closed"); }
  }
  return { Win, made };
}

function rig({ reply, confirm = 1, stored = {}, available = true, customServer = SERVER }) {
  const { Win, made } = promptWindow(reply);
  const boxes = [];
  const writes = [];
  let relaunches = 0;
  const vault = createVault(fakeSafeStorage(available));
  const settings = { load: () => stored, update: (patch) => writes.push(patch) };
  const editor = createHeadersEditor({
    BrowserWindow: Win,
    dialog: { showMessageBox: async (opts) => { boxes.push(opts); return { response: opts.buttons.length > 1 ? confirm : 0 }; } },
    settings,
    relaunch: () => { relaunches++; },
    vault,
    customServer,
  });
  return { editor, made, boxes, writes, vault, relaunches: () => relaunches };
}

test("the answer is read off the window's navigation, and nothing else is an answer", () => {
  assert.equal(headersAnswer("Access Headers"), undefined, "the page's own title is no answer");
  assert.equal(headersAnswer("https://evil.test/"), undefined, "a navigation to a site is no answer");
  assert.equal(headersAnswer("answer:cancel"), undefined, "the old title form is no answer");
  assert.equal(headersAnswer(`${ANSWER_SCHEME}cancel`), null);
  assert.deepEqual(headersAnswer(`${ANSWER_SCHEME}${answerFor({ rows: [{ name: "A", value: "v", keep: true }], convex: "c" })}`), { convex: "c", rows: [{ name: "A", value: "v", keep: true }] });
  assert.equal(headersAnswer(`${ANSWER_SCHEME}headers:%E0%A4%A`), undefined);
  assert.equal(headersAnswer(`${ANSWER_SCHEME}headers:${encodeURIComponent("[]")}`), undefined);
  assert.equal(headersAnswer(`${ANSWER_SCHEME}set:x`), undefined);
  assert.equal(headersAnswer(undefined), undefined);
});

test("the window has no preload, no node and a sandbox, and cannot navigate or open another", async () => {
  const r = rig({ reply: "cancel" });
  await r.editor.edit();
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

test("a saved header comes back as a name with an empty value field, and the page cannot be broken out of", () => {
  const html = decodeURIComponent(headersPromptUrl({ saved: ["CF-Access-Client-Id"], convex: CONVEX }).slice("data:text/html;charset=utf-8,".length));
  assert.match(html, /"saved":\["CF-Access-Client-Id"\]/);
  assert.equal(html.includes(SECRET), false);
  const hostile = decodeURIComponent(headersPromptUrl({ saved: ["</script><script>x()</script>"], convex: " " }).slice("data:text/html;charset=utf-8,".length));
  assert.equal(hostile.includes("</script><script>x()"), false);
});

test("a confirmed header is sealed in settings, the values never written as typed, and the app relaunches", async () => {
  const r = rig({ reply: answerFor({ convex: "convex.example.com", rows: [{ name: "CF-Access-Client-Id", value: "abc.access" }, { name: "CF-Access-Client-Secret", value: SECRET }] }) });
  await r.editor.edit();
  const confirm = r.boxes.at(-1);
  assert.match(confirm.message, new RegExp(`${SERVER.replace(/\./g, "\\.")} and ${CONVEX.replace(/\./g, "\\.")}`));
  assert.match(confirm.detail, /CF-Access-Client-Id, CF-Access-Client-Secret/);
  assert.equal(confirm.buttons[confirm.defaultId], "Cancel", "Cancel is the default");
  assert.equal(confirm.cancelId, confirm.defaultId);
  assert.equal(JSON.stringify(r.boxes).includes(SECRET), false, "no dialog shows a value");

  assert.equal(r.writes.length, 1);
  assert.equal(JSON.stringify(r.writes).includes(SECRET), false);
  assert.equal(JSON.stringify(r.writes).includes("abc.access"), false);
  assert.equal(r.relaunches(), 1);
  const access = resolveAccess({ settings: r.writes[0], customServer: SERVER, vault: r.vault });
  assert.deepEqual(access.origins.get(CONVEX).map((h) => h.value), ["abc.access", SECRET]);
});

test("declining the confirm, cancelling or closing the window saves nothing", async () => {
  for (const [reply, confirm] of [[answerFor({ rows: [{ name: "X-Token", value: SECRET }], convex: "" }), 0], ["cancel", 1], ["close", 1]]) {
    const r = rig({ reply, confirm });
    await r.editor.edit();
    assert.deepEqual(r.writes, [], reply);
    assert.equal(r.relaunches(), 0, reply);
  }
});

test("a refused name, a value with control characters or a bad Convex address is refused before any confirm", async () => {
  for (const form of [
    { rows: [{ name: "Authorization", value: SECRET }], convex: "" },
    { rows: [{ name: "X-Token", value: `${SECRET}\u0007` }], convex: "" },
    { rows: [{ name: "X-Token", value: SECRET }], convex: "http://convex.example.com" },
    { rows: [{ name: "X-Token", value: SECRET }], convex: "https://user:pw@convex.example.com" },
  ]) {
    const r = rig({ reply: answerFor(form) });
    await r.editor.edit();
    assert.equal(r.boxes.length, 1);
    assert.equal(r.boxes[0].type, "warning");
    assert.equal(r.boxes[0].buttons.length, 1, "a notice, not a confirm");
    assert.equal(JSON.stringify(r.boxes).includes(SECRET), false);
    assert.deepEqual(r.writes, []);
  }
});

test("where the OS has no secure store nothing is saved, and the person is told", async () => {
  const r = rig({ reply: answerFor({ rows: [{ name: "X-Token", value: SECRET }], convex: "" }), available: false });
  await r.editor.edit();
  assert.equal(r.boxes.length, 1);
  assert.match(r.boxes[0].detail, /no secure store/);
  assert.deepEqual(r.writes, []);
  assert.equal(r.relaunches(), 0);
});

test("an empty field of a saved header keeps its saved value, and a typed one replaces it", async () => {
  const vault = createVault(fakeSafeStorage());
  const { sealAccess } = require("./accessHeaders");
  const stored = { customServerAccess: sealAccess({ origin: SERVER, headers: [{ name: "X-Token", value: "old-value" }, { name: "X-Other", value: "other-old" }], vault }) };
  const r = rig({
    stored,
    reply: answerFor({ convex: "", rows: [{ name: "X-Token", value: "", keep: true }, { name: "X-Other", value: "other-new", keep: true }] }),
  });
  await r.editor.edit();
  const access = resolveAccess({ settings: r.writes[0], customServer: SERVER, vault });
  assert.deepEqual(access.origins.get(SERVER), [{ name: "X-Token", value: "old-value" }, { name: "X-Other", value: "other-new" }]);
  assert.equal(r.made[0].url.includes("old-value"), false, "the page never saw a saved value");
});

test("removing every header clears them after a confirm that defaults to Cancel", async () => {
  const vault = createVault(fakeSafeStorage());
  const { sealAccess } = require("./accessHeaders");
  const stored = { customServerAccess: sealAccess({ origin: SERVER, headers: [{ name: "X-Token", value: "v" }], vault }) };
  const r = rig({ stored, reply: answerFor({ rows: [], convex: "" }) });
  await r.editor.edit();
  const box = r.boxes[0];
  assert.equal(box.buttons[box.defaultId], "Cancel");
  assert.deepEqual(r.writes, [{ customServerAccess: undefined }]);
  assert.equal(r.relaunches(), 1);

  const none = rig({ reply: answerFor({ rows: [], convex: "" }) });
  await none.editor.edit();
  assert.deepEqual(none.boxes, []);
  assert.deepEqual(none.writes, []);
});

test("with no self-hosted server there is nothing to edit, and a second press opens no second window", async () => {
  const none = rig({ reply: "cancel", customServer: null });
  await none.editor.edit();
  assert.equal(none.made.length, 0);

  const r = rig({ reply: "cancel" });
  await Promise.all([r.editor.edit(), r.editor.edit()]);
  assert.equal(r.made.length, 1);
});

test("a Convex address with no headers is saved alone, so a client certificate reaches a Convex host that is not the web host", async () => {
  const { certScope } = require("./clientCertificate");
  const r = rig({ reply: answerFor({ rows: [], convex: "convex.example.com" }) });
  await r.editor.edit();
  assert.equal(r.boxes.length, 0, "nothing is removed, so nothing is confirmed");
  assert.deepEqual(r.writes, [{ customServerAccess: { origin: SERVER, convex: CONVEX, headers: [] } }]);
  assert.equal(r.relaunches(), 1);
  assert.equal(resolveAccess({ settings: r.writes[0], customServer: SERVER, vault: r.vault }).origins.size, 0, "no header is sent anywhere");
  assert.deepEqual([...certScope({ settings: r.writes[0], customServer: SERVER })].sort(), [SERVER, CONVEX]);

  // Unchanged, or nothing to save: no restart.
  for (const [stored, form] of [[r.writes[0], { rows: [], convex: CONVEX }], [{}, { rows: [], convex: "" }]]) {
    const again = rig({ reply: answerFor(form), stored });
    await again.editor.edit();
    assert.deepEqual(again.writes, []);
    assert.equal(again.relaunches(), 0);
  }
});

test("removing the headers keeps the Convex address that is still filled in", async () => {
  const vault = createVault(fakeSafeStorage());
  const stored = { customServerAccess: { origin: SERVER, convex: CONVEX, headers: [{ name: "X-Token", sealed: vault.seal(SECRET) }] } };
  const r = rig({ reply: answerFor({ rows: [], convex: CONVEX }), stored });
  await r.editor.edit();
  assert.equal(r.boxes.at(-1).message, "Remove the access headers?");
  assert.deepEqual(r.writes, [{ customServerAccess: { origin: SERVER, convex: CONVEX, headers: [] } }]);
  const gone = rig({ reply: answerFor({ rows: [], convex: "" }), stored });
  await gone.editor.edit();
  assert.deepEqual(gone.writes, [{ customServerAccess: undefined }]);
});

test("a saved Convex-only address can be changed or cleared: no headers are saved, so no confirmation, and the app restarts", async () => {
  const stored = { customServerAccess: { origin: SERVER, convex: CONVEX, headers: [] } };
  const cleared = rig({ reply: answerFor({ rows: [], convex: "" }), stored });
  await cleared.editor.edit();
  assert.equal(cleared.boxes.length, 0);
  assert.deepEqual(cleared.writes, [{ customServerAccess: undefined }]);
  assert.equal(cleared.relaunches(), 1);

  const changed = rig({ reply: answerFor({ rows: [], convex: "other.example.com" }), stored });
  await changed.editor.edit();
  assert.deepEqual(changed.writes, [{ customServerAccess: { origin: SERVER, convex: "https://other.example.com", headers: [] } }]);
  assert.equal(changed.relaunches(), 1);

  const same = rig({ reply: answerFor({ rows: [], convex: CONVEX }), stored });
  await same.editor.edit();
  assert.deepEqual(same.writes, []);
  assert.equal(same.relaunches(), 0);
});
