// Run: node --test packages/electron/clientCertificateWindow.electron.test.js
//
// The picker's page in a real renderer: it lists the certificates it is handed
// and the one the person selects comes back to main as that certificate, not as
// a position the page could have invented. Starts a real Electron as
// accessHeadersWindow.electron.test.js does (a display and the sandbox set up,
// which CI does; ELECTRON_TEST_NO_SANDBOX=1 adds --no-sandbox elsewhere).
//
// Electron's `select-client-certificate` itself cannot be driven here: the
// candidates come from the operating system's own certificate store, which a
// test must not write to. clientCertificate.test.js holds the choice logic.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const os = require("node:os");

const PROBE = () => `
const { app, BrowserWindow } = require("electron");
// The page closes its window when it answers. With no listener Electron quits
// then, which can beat the report below out of the process.
app.on("window-all-closed", () => {});
const report = (out, code) => process.stdout.write("PROBE " + JSON.stringify(out) + "\\n", () => app.exit(code));
const { askCertificate } = require(${JSON.stringify(join(__dirname, "clientCertificateWindow.js"))});
const input = JSON.parse(process.argv[process.argv.length - 1]);
app.whenReady().then(async () => {
  const asked = askCertificate(BrowserWindow, { origin: input.origin, candidates: input.candidates });
  const win = BrowserWindow.getAllWindows()[0];
  await new Promise((resolve) => win.webContents.once("did-finish-load", resolve));
  const rows = await win.webContents.executeJavaScript(\`[...document.querySelectorAll("label.item")].map((l) => l.textContent)\`);
  const title = await win.webContents.executeJavaScript(\`document.getElementById("title").textContent\`);
  // Either button closes the window, which can come before this call reports
  // back. So it is not awaited: the answer is the signal.
  win.webContents.executeJavaScript(\`(() => {
    \${input.press === "cancel" ? 'document.getElementById("cancel").click();' : 'document.querySelectorAll("input[name=cert]")[' + input.pick + '].click(); document.getElementById("form").requestSubmit();'}
  })()\`).catch((e) => report({ error: String(e) }, 1));
  const answer = await Promise.race([asked, new Promise((resolve) => setTimeout(() => resolve("no answer"), 20000))]);
  report({ rows, title, answer }, 0);
}).catch((e) => report({ error: String(e) }, 1));
`;

function runProbe(input) {
  const dir = mkdtempSync(join(os.tmpdir(), "codecast-cert-window-"));
  const file = join(dir, "probe.js");
  writeFileSync(file, PROBE());
  const electron = require("electron");
  const flags = process.env.ELECTRON_TEST_NO_SANDBOX ? ["--no-sandbox"] : [];
  return new Promise((resolve, reject) => {
    execFile(electron, [...flags, file, `--user-data-dir=${join(dir, "profile")}`, JSON.stringify(input)], { timeout: 90_000, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
      rmSync(dir, { recursive: true, force: true });
      const line = String(stdout).split("\n").find((l) => l.startsWith("PROBE "));
      if (!line) return reject(new Error(`no probe report\n${stderr}\n${err ?? ""}`));
      resolve(JSON.parse(line.slice("PROBE ".length)));
    });
  });
}

const cert = (name, validExpiry) => ({ fingerprint: `sha256/${name}`, subjectName: `CN=${name}`, issuerName: "CN=Example CA", serialNumber: name, validStart: 1, validExpiry });
const CANDIDATES = [cert("old", 1_000_000), cert("short", 4_100_000_000), cert("long", 4_200_000_000)];

test("the real picker lists the valid certificates first and returns the one that was selected", async () => {
  const r = await runProbe({ origin: "https://codecast.example.com", candidates: CANDIDATES, pick: 1, press: "submit" });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.title, "https://codecast.example.com asks for a client certificate");
  assert.deepEqual(r.rows.map((t) => t.split("from")[0].trim()), ["CN=long", "CN=short", "CN=old"]);
  assert.match(r.rows[2], /expired 1970-01-12/);
  assert.equal(r.answer.fingerprint, "sha256/short");
});

test("Cancel answers with nothing", async () => {
  const r = await runProbe({ origin: "https://codecast.example.com", candidates: CANDIDATES, press: "cancel" });
  assert.equal(r.answer, null);
});
