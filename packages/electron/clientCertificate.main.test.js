// Run: node --test packages/electron/clientCertificate.main.test.js
//
// How main.js wires the client certificate, read off its source (the stand-in
// Electron never resolves app.whenReady(), as accessHeaders.main.test.js says),
// and what the wiring module registers on a real-shaped `app`.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { EventEmitter } = require("node:events");
const { installClientCertificates } = require("./clientCertificateMain");

const MAIN = readFileSync(join(__dirname, "main.js"), "utf8");

test("the editor is given the custom server of this run, so it can never answer for another's", () => {
  assert.match(MAIN, /installClientCertificates\(\{[\s\S]*?settings: settingsFile,[\s\S]*?customServer: CUSTOM_SERVER,?\s*\}\)/);
});

test("the menu entry exists only while a self-hosted server is chosen", () => {
  assert.match(MAIN, /\.\.\.\(CUSTOM_SERVER \? \[\{ label: "Client Certificate…", click: \(\) => certEditor\.edit\(\) \}\] : \[\]\)/);
});

test("the files ship in the app", () => {
  const files = JSON.parse(readFileSync(join(__dirname, "package.json"), "utf8")).build.files;
  for (const f of ["clientCertificate.js", "clientCertificateWindow.js", "clientCertificateMain.js"]) assert.ok(files.includes(f), f);
});

const SERVER = "https://codecast.example.com";
const cert = (name) => ({ fingerprint: `sha256/${name}`, subjectName: `CN=${name}`, issuerName: "CN=CA", serialNumber: name, validExpiry: 4_000_000_000 });

// The app's windows are in the default session, a browser pane's contents are not.
const defaultSession = { name: "default" };
const appWindow = (page = `${SERVER}/inbox`) => ({ session: defaultSession, getURL: () => page });
const paneWindow = (page = "https://evil.example/") => ({ session: { name: "persist:browser-pane" }, getURL: () => page });

function wire(customServer) {
  const app = new EventEmitter();
  const shown = [];
  const store = {};
  installClientCertificates({
    app,
    BrowserWindow: class { constructor() { throw new Error("no window expected"); } },
    session: { defaultSession },
    dialog: { showMessageBox: async (o) => (shown.push(o), { response: 0 }) },
    settings: { load: () => store, update: (p) => Object.assign(store, p) },
    relaunch() {},
    customServer,
  });
  return { app, shown, store };
}

test("a codecast.sh run registers nothing: Electron's behaviour stays as it was", () => {
  const { app } = wire(null);
  assert.equal(app.listenerCount("select-client-certificate"), 0);
  assert.equal(app.listenerCount("web-contents-created"), 0);
});

test("a self-hosted run answers the app's own windows for the server's origin, and everything else with no certificate", async () => {
  const { app, store, shown } = wire(SERVER);
  const ask = (contents, url, list) => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    let answered = "none";
    app.emit("select-client-certificate", event, contents, url, list, (...c) => { answered = c; });
    return { event, answered: () => answered };
  };
  // Another origin, even from the app's own window.
  const other = ask(appWindow(), "elsewhere.example.com:443", [cert("a"), cert("b")]);
  assert.equal(other.event.prevented, true);
  assert.deepEqual(other.answered(), []);
  // A browser pane aimed at the server: nothing, and no picker over the main window (the stand-in BrowserWindow throws if one is made).
  const pane = ask(paneWindow(), "codecast.example.com:443", [cert("a"), cert("b")]);
  assert.equal(pane.event.prevented, true);
  assert.deepEqual(pane.answered(), []);
  assert.equal(store.customServerCert, undefined);
  assert.equal(shown.length, 0);
  // The app's window at the server, with an identity remembered.
  store.customServerCert = { origin: SERVER, identities: { [SERVER]: { fingerprint: "sha256/a", subject: "", issuer: "" } } };
  const ours = ask(appWindow(), "codecast.example.com:443", [cert("a"), cert("b")]);
  assert.equal(ours.event.prevented, true);
  assert.equal(ours.answered()[0].fingerprint, "sha256/a");
  // The app's window loading the server for the first time: the handshake comes before the navigation commits, so its URL is still blank.
  assert.equal(ask(appWindow(""), "codecast.example.com:443", [cert("a"), cert("b")]).answered()[0].fingerprint, "sha256/a");
  assert.deepEqual(ask(paneWindow(), "codecast.example.com:443", [cert("a"), cert("b")]).answered(), []);
});

test("a main frame that fails over a client certificate is explained once, naming the server; other failures and frames are not", async () => {
  const { app, shown } = wire(SERVER);
  const contents = new EventEmitter();
  app.emit("web-contents-created", {}, contents);
  contents.emit("did-fail-load", {}, -117, "", `${SERVER}/inbox`, false);
  contents.emit("did-fail-load", {}, -105, "", `${SERVER}/inbox`, true);
  contents.emit("did-fail-load", {}, -117, "", "https://elsewhere.example.com/", true);
  assert.equal(shown.length, 0);
  contents.emit("did-fail-load", {}, -117, "", `${SERVER}/inbox`, true);
  contents.emit("did-fail-load", {}, -110, "", `${SERVER}/other`, true);
  assert.equal(shown.length, 1);
  assert.match(shown[0].message, /^https:\/\/codecast\.example\.com did not accept the client certificate/);
});
