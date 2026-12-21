// Run: node --test packages/electron/clientCertificateWindow.test.js
//
// The picker's page and answer, and the menu's action, without a real window
// (clientCertificateWindow.electron.test.js runs the page in a real Electron).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ANSWER_SCHEME, askCertificate, certAnswer, certPromptUrl, createCertEditor, orderCandidates } = require("./clientCertificateWindow");

const SERVER = "https://codecast.example.com";
const cert = (name, extra = {}) => ({ fingerprint: `sha256/${name}`, subjectName: `CN=${name}`, issuerName: "CN=Example CA", serialNumber: name, validStart: 1, validExpiry: 4_000_000_000, ...extra });
const pageOf = (url) => decodeURIComponent(url.slice("data:text/html;charset=utf-8,".length));

test("an answer is a position inside the list, Cancel, or nothing at all", () => {
  assert.equal(certAnswer(`${ANSWER_SCHEME}cert:0`, 2), 0);
  assert.equal(certAnswer(`${ANSWER_SCHEME}cert:1`, 2), 1);
  assert.equal(certAnswer(`${ANSWER_SCHEME}cancel`, 2), null);
  for (const url of [`${ANSWER_SCHEME}cert:2`, `${ANSWER_SCHEME}cert:-1`, `${ANSWER_SCHEME}cert:1x`, `${ANSWER_SCHEME}cert:`, `${ANSWER_SCHEME}headers:{}`, "https://evil.example.com/", "", undefined]) {
    assert.equal(certAnswer(url, 2), undefined, String(url));
  }
});

test("the page shows each certificate's subject, issuer and expiry, and a hostile name cannot close the script", () => {
  const hostile = cert("</script><script>alert(1)</script>", { issuerName: "CN=<img src=x onerror=alert(2)>" });
  const page = pageOf(certPromptUrl({ origin: SERVER, rows: [hostile].map((c) => ({ subject: c.subjectName, issuer: c.issuerName, expires: "2096-01-01", expired: false })) }));
  assert.match(page, /default-src 'none'/);
  const scripts = page.match(/<script>/g) ?? [];
  assert.equal(scripts.length, 1, "the subject cannot open a second script");
  assert.ok(!page.includes("</script><script>alert"));
  assert.ok(!/BEGIN|PRIVATE|sha256/.test(page), "no certificate bytes, key or fingerprint reach the page");
});

test("valid certificates come first, the longest-lived of them first", () => {
  const soon = cert("soon", { validExpiry: 4_100_000_000 });
  const later = cert("later", { validExpiry: 4_200_000_000 });
  const old = cert("old", { validExpiry: 1_000_000 });
  assert.deepEqual(orderCandidates([old, soon, later]).map((c) => c.subjectName), ["CN=later", "CN=soon", "CN=old"]);
});

function editorRig({ settings = {}, response = 0, customServer = SERVER } = {}) {
  const store = { ...settings };
  const shown = [];
  const log = { relaunched: 0 };
  const editor = createCertEditor({
    customServer,
    dialog: { showMessageBox: async (opts) => (shown.push(opts), { response }) },
    settings: { load: () => store, update: (patch) => Object.assign(store, patch) },
    relaunch: () => void log.relaunched++,
  });
  return { editor, store, shown, log };
}

const REMEMBERED = { customServerCert: { origin: SERVER, identities: { [SERVER]: { fingerprint: "sha256/alice", subject: "CN=alice", issuer: "CN=Example CA" } } } };

test("the menu names the remembered identity for the server and offers to choose again", async () => {
  const r = editorRig({ settings: REMEMBERED });
  await r.editor.edit();
  assert.equal(r.shown.length, 1);
  assert.match(r.shown[0].detail, /https:\/\/codecast\.example\.com\n  CN=alice, from CN=Example CA/);
  assert.deepEqual(r.shown[0].buttons, ["Close", "Choose Again"]);
  assert.equal(r.log.relaunched, 0);
  assert.ok(r.store.customServerCert);
});

test("Choose Again forgets the choice and restarts", async () => {
  const r = editorRig({ settings: REMEMBERED, response: 1 });
  await r.editor.edit();
  assert.equal(r.store.customServerCert, undefined);
  assert.equal(r.log.relaunched, 1);
});

test("with nothing remembered the menu says so and offers only Close", async () => {
  const r = editorRig({ response: 1 });
  await r.editor.edit();
  assert.match(r.shown[0].detail, /none chosen yet/);
  assert.deepEqual(r.shown[0].buttons, ["Close"]);
  assert.equal(r.log.relaunched, 0);
});

test("without a custom server the menu action does nothing", async () => {
  const r = editorRig({ customServer: null });
  await r.editor.edit();
  assert.equal(r.shown.length, 0);
});

function pickerParent({ focused = null, all = [] }) {
  const made = [];
  class Windows {
    static getFocusedWindow() { return focused; }
    static getAllWindows() { return all; }
    constructor(options) {
      made.push(options);
      this.webContents = { setWindowOpenHandler() {}, on() {} };
    }
    removeMenu() {}
    once() {}
    on() {}
    loadURL() {}
  }
  askCertificate(Windows, { origin: SERVER, candidates: [cert("a")] });
  return made[0];
}
const win = ({ destroyed = false, visible = true } = {}) => ({ isDestroyed: () => destroyed, isVisible: () => visible });

test("the picker is modal over the focused window, else over a visible open one, so it cannot open behind the main window", () => {
  const focused = win();
  const main = win();
  let options = pickerParent({ focused, all: [main] });
  assert.equal(options.parent, focused);
  assert.equal(options.modal, true);
  options = pickerParent({ all: [win({ destroyed: true }), main] });
  assert.equal(options.parent, main);
  assert.equal(options.modal, true);
  options = pickerParent({});
  assert.equal(options.parent, undefined, "with no window open there is nothing to be modal over");
  assert.equal(options.modal, undefined);
});

test("a hidden window is never the picker's parent: at cold launch the main window is hidden until its first load, which waits on the picker", () => {
  const hiddenMain = win({ visible: false });
  const hiddenSpare = win({ visible: false });
  let options = pickerParent({ all: [hiddenMain, hiddenSpare] });
  assert.equal(options.parent, undefined);
  assert.equal(options.modal, undefined, "a sheet on a hidden window is invisible on macOS");
  const shown = win();
  options = pickerParent({ focused: hiddenMain, all: [hiddenMain, hiddenSpare, shown] });
  assert.equal(options.parent, shown, "a focused but hidden window is skipped for the first visible one");
  assert.equal(options.modal, true);
});
