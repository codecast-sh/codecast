// Run: node --test packages/electron/serverStorage.electron.test.js
//
// What clearServerStorage leaves in a real cookie jar. mainTestRig.js models
// Chromium's cookie rules from a reading of them; this runs the same function
// against Electron's own session, so the model is checked against the thing it
// stands in for: which cookies a host owns (host-only, or set with Domain=<the
// host>), which belong to a parent domain, a subdomain or another host, and
// that a port changes nothing. Starts a real Electron as
// clientCertificateWindow.electron.test.js does (a display and the sandbox set
// up, which CI does; ELECTRON_TEST_NO_SANDBOX=1 adds --no-sandbox elsewhere).
// No page loads and nothing touches the network: the cookies are set by hand.
//
// Only cookies are covered here. The origin filter of clearStorageData for the
// other storage types is Chromium's own and takes a page to fill.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const os = require("node:os");

const PROBE = () => `
const { app, session } = require("electron");
// No window ever opens, and with none Electron would quit before it reports.
app.on("window-all-closed", () => {});
const report = (out, code) => process.stdout.write("PROBE " + JSON.stringify(out) + "\\n", () => app.exit(code));
const { clearServerStorage } = require(${JSON.stringify(join(__dirname, "serverStorage.js"))});
const scenarios = JSON.parse(process.argv[process.argv.length - 1]);
app.whenReady().then(async () => {
  const ses = session.defaultSession;
  const jar = async () => (await ses.cookies.get({})).map((c) => c.name + "@" + c.domain + (c.hostOnly ? " host-only" : "") + (c.path === "/" ? "" : " " + c.path)).sort();
  const results = [];
  for (const scenario of scenarios) {
    await ses.clearStorageData({ storages: ["cookies"] });
    for (const c of scenario.cookies) await ses.cookies.set({ value: "v", ...c });
    const before = await jar();
    await clearServerStorage(ses, [scenario.remove], new Set(scenario.keep));
    results.push({ name: scenario.name, before, after: await jar() });
  }
  report({ results }, 0);
}).catch((e) => report({ error: String(e && e.stack || e) }, 1));
`;

function runProbe(scenarios) {
  const dir = mkdtempSync(join(os.tmpdir(), "codecast-server-storage-"));
  const file = join(dir, "probe.js");
  writeFileSync(file, PROBE());
  const electron = require("electron");
  const flags = process.env.ELECTRON_TEST_NO_SANDBOX ? ["--no-sandbox"] : [];
  return new Promise((resolve, reject) => {
    execFile(electron, [...flags, file, `--user-data-dir=${join(dir, "profile")}`, JSON.stringify(scenarios)], { timeout: 90_000, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
      rmSync(dir, { recursive: true, force: true });
      const line = String(stdout).split("\n").find((l) => l.startsWith("PROBE "));
      if (!line) return reject(new Error(`no probe report\n${stderr}\n${err ?? ""}`));
      resolve(JSON.parse(line.slice("PROBE ".length)));
    });
  });
}

const APP = "https://app.example.com";
const hostOnly = (name, host = "app.example.com", path = "/") => ({ name, url: `https://${host}${path}`, path });
const domain = (name, domainName, path = "/") => ({ name, url: "https://app.example.com/", domain: domainName, path });

// Each scenario starts from an empty jar. `after` lists name@domain, with
// "host-only" for a cookie that has no Domain= and a path when it is not "/".
const SCENARIOS = [
  {
    name: "host-only, Domain=host, a parent domain, a subdomain's own and another host",
    cookies: [
      hostOnly("session"),
      hostOnly("api-only", "app.example.com", "/api"),
      domain("proxy", "app.example.com"),
      domain("sso", "example.com"),
      { name: "sub", url: "https://api.app.example.com/", domain: "api.app.example.com", value: "v" },
      hostOnly("other", "other.example.com"),
    ],
    remove: APP,
    keep: [],
    after: ["other@other.example.com host-only", "sso@.example.com", "sub@.api.app.example.com"],
  },
  {
    name: "a host to keep keeps every cookie of its own",
    cookies: [hostOnly("session"), domain("proxy", "app.example.com")],
    remove: APP,
    keep: ["app.example.com"],
    after: ["proxy@.app.example.com", "session@app.example.com host-only"],
  },
  {
    name: "two ports of one host share their cookies, so removing the other port with the host kept removes none",
    cookies: [hostOnly("session"), domain("proxy", "app.example.com")],
    remove: "https://app.example.com:8443",
    keep: ["app.example.com"],
    after: ["proxy@.app.example.com", "session@app.example.com host-only"],
  },
  {
    name: "two ports of one host with nothing else on it: the port does not spare the cookies",
    cookies: [hostOnly("session"), domain("proxy", "app.example.com")],
    remove: "https://app.example.com:8443",
    keep: [],
    after: [],
  },
  {
    name: "a subdomain that stays keeps the Domain= cookie it is sent, and the host-only one still goes",
    cookies: [hostOnly("session"), domain("proxy", "app.example.com")],
    remove: APP,
    keep: ["api.app.example.com"],
    after: ["proxy@.app.example.com"],
  },
  {
    name: "a cookie that shares its name with a parent domain's is left",
    cookies: [hostOnly("sid"), domain("sid", "example.com"), hostOnly("gone", "app.example.com", "/api")],
    remove: APP,
    keep: [],
    after: ["sid@.example.com", "sid@app.example.com host-only"],
  },
  {
    name: "a Domain=host cookie that shares its name with a parent domain's is left",
    cookies: [domain("sid", "app.example.com"), domain("sid", "example.com"), hostOnly("gone", "app.example.com", "/api")],
    remove: APP,
    keep: [],
    after: ["sid@.app.example.com", "sid@.example.com"],
  },
  {
    name: "a host-only cookie that shares its name with the Domain=host one is left while a subdomain stays",
    cookies: [hostOnly("sid"), domain("sid", "app.example.com"), hostOnly("gone", "app.example.com", "/api")],
    remove: APP,
    keep: ["api.app.example.com"],
    after: ["sid@.app.example.com", "sid@app.example.com host-only"],
  },
];

test("clearServerStorage against Electron's own cookie jar", async () => {
  const out = await runProbe(SCENARIOS);
  assert.equal(out.error, undefined, out.error);
  assert.equal(out.results.length, SCENARIOS.length);
  for (const [i, scenario] of SCENARIOS.entries()) {
    const got = out.results[i];
    assert.equal(got.name, scenario.name);
    assert.ok(got.before.length >= scenario.cookies.length, `${scenario.name}: the cookies were set (${got.before})`);
    assert.deepEqual(got.after, scenario.after.slice().sort(), scenario.name);
  }
});
