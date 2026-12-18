// Run: node --test packages/electron/accessHeadersWindow.electron.test.js
//
// The form's answer has to reach main whole in the real renderer, so this
// starts a real Electron (as accessHeaders.electron.test.js does; it needs a
// display and the sandbox set up, which CI does). A probe opens the real
// Access Headers window, fills the form the way a person would and presses
// Save. A window title, which this answer once rode on, is cut at 4096
// characters by Chromium, so the form here is far past that.
//
// ELECTRON_TEST_NO_SANDBOX=1 adds --no-sandbox for a machine whose chrome-sandbox
// is not set up; CI does not set it.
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
const { askHeaders } = require(${JSON.stringify(join(__dirname, "accessHeadersWindow.js"))});
const form = JSON.parse(process.argv[process.argv.length - 1]);
app.whenReady().then(async () => {
  const asked = askHeaders(BrowserWindow, { saved: [], convex: "" });
  const win = BrowserWindow.getAllWindows()[0];
  await new Promise((resolve) => win.webContents.once("did-finish-load", resolve));
  // Saving navigates, and main closes the window on that, which can come before
  // this call reports back. So it is not awaited: the answer is the signal.
  win.webContents.executeJavaScript(\`(() => {
    const form = \${JSON.stringify(form)};
    while (document.getElementById("rows").children.length < form.rows.length) document.getElementById("add").click();
    const rows = document.getElementById("rows").children;
    form.rows.forEach((r, i) => { rows[i].children[0].value = r.name; rows[i].children[1].value = r.value; });
    document.getElementById("convex").value = form.convex;
    document.getElementById("form").requestSubmit();
  })()\`).catch((e) => report({ error: String(e) }, 1));
  const answer = await Promise.race([asked, new Promise((resolve) => setTimeout(() => resolve("no answer"), 20000))]);
  report(answer, 0);
}).catch((e) => report({ error: String(e) }, 1));
`;

function runProbe(form) {
  const dir = mkdtempSync(join(os.tmpdir(), "codecast-headers-window-"));
  const file = join(dir, "probe.js");
  writeFileSync(file, PROBE());
  const electron = require("electron");
  const flags = process.env.ELECTRON_TEST_NO_SANDBOX ? ["--no-sandbox"] : [];
  return new Promise((resolve, reject) => {
    execFile(electron, [...flags, file, `--user-data-dir=${join(dir, "profile")}`, JSON.stringify(form)], { timeout: 90_000, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
      rmSync(dir, { recursive: true, force: true });
      const line = String(stdout).split("\n").find((l) => l.startsWith("PROBE "));
      if (!line) return reject(new Error(`no probe report\n${stderr}\n${err ?? ""}`));
      resolve(JSON.parse(line.slice("PROBE ".length)));
    });
  });
}

test("the real window hands main a form of the longest values the rules allow, whole", async () => {
  const { MAX_ACCESS_HEADERS, MAX_VALUE_LENGTH } = require("./accessHeaders");
  // Characters the answer's encoding triples, the worst case for its length.
  const value = (i) => `${i}"\\ %&<>`.padEnd(MAX_VALUE_LENGTH, "x");
  const rows = Array.from({ length: MAX_ACCESS_HEADERS }, (_, i) => ({ name: `X-Proxy-${i}`, value: value(i) }));
  const answer = await runProbe({ rows, convex: "https://convex.example.com" });
  assert.notEqual(answer, "no answer", "Save reached main");
  assert.equal(answer.error, undefined, answer.error);
  assert.equal(answer.convex, "https://convex.example.com");
  assert.deepEqual(answer.rows.map((r) => ({ name: r.name, value: r.value })), rows);
});

test("a short form still arrives", async () => {
  const answer = await runProbe({ rows: [{ name: "X-Proxy-Id", value: "abc.access" }], convex: "" });
  assert.deepEqual(answer.rows.map((r) => ({ name: r.name, value: r.value })), [{ name: "X-Proxy-Id", value: "abc.access" }]);
});
