// Run: node --test packages/electron/installedApps/accessChanged.main.test.js
//
// How main.js tells the apps host that saved headers or servers changed, read
// off its source (the stand-in Electron never finishes start-up, so main.js
// cannot run here). electronHost.test.js and host.server.test.js hold what the
// host does with the call.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const MAIN = readFileSync(join(__dirname, "..", "main.js"), "utf8");

test("saving or removing Access Headers reaches the apps host before the restart that applies them", () => {
  assert.match(MAIN, /createHeadersEditor\(\{[\s\S]*?relaunch: \(\) => \{\s*appsHost\.accessChanged\(\);\s*return relaunchApp\(\);\s*\},[\s\S]*?customServer: CUSTOM_SERVER,?\s*\}\)/);
});

test("a server removed without a restart reaches the apps host when the list is rebuilt", () => {
  assert.match(MAIN, /createServerSwitch\(\{[\s\S]*?refresh: \(\) => \{\s*buildAppMenu\(\);\s*appsHost\.accessChanged\(\);\s*\},/);
});
