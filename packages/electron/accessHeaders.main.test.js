// Run: node --test packages/electron/accessHeaders.main.test.js
//
// How main.js wires accessHeaders.js, read off its source: the stand-in
// Electron (mainTestRig.js) never resolves app.whenReady(), so the shell's
// startup block cannot run under it. accessHeaders.electron.test.js runs the
// hook in a real window, and accessHeaders.test.js and
// accessHeadersWindow.test.js hold the module's rules.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const MAIN = readFileSync(join(__dirname, "main.js"), "utf8");
const READY = MAIN.indexOf("serverStorageReady.then(() => {");

test("the hook is installed in the startup block before any window is created", () => {
  assert.ok(READY > 0);
  const install = MAIN.indexOf("accessHeaders.installInjection(session.defaultSession", READY);
  const firstWindow = MAIN.indexOf("createWindow()", READY);
  assert.ok(install > READY, "installed in the startup block");
  assert.ok(firstWindow > install, "before the first window is made");
});

test("the hook is read for the custom server this run loads, on the default session only", () => {
  assert.match(MAIN, /accessHeaders\.installInjection\(session\.defaultSession, accessHeaders\.resolveAccess\(\{ settings: loadFullSettings\(\), customServer: CUSTOM_SERVER, vault: headerVault \}\)\)/);
  assert.equal((MAIN.match(/installInjection\(/g) ?? []).length, 1, "one session gets it: browser panes and apps keep their own");
});

test("the menu entry exists only while a self-hosted server is chosen", () => {
  assert.match(MAIN, /\.\.\.\(CUSTOM_SERVER \? \[\{ label: "Access Headers…", click: \(\) => headersEditor\.edit\(\) \}\] : \[\]\)/);
});

test("the editor is given the custom server of this run, so it can never edit another's", () => {
  assert.match(MAIN, /createHeadersEditor\(\{[\s\S]*?vault: headerVault,\s*customServer: CUSTOM_SERVER,?\s*\}\)/);
});
