// Run: node --test packages/electron/appshim/proxyLogs.test.js
//
// The shim has no Swift compiler here, so this reads its sources: the cookie of an
// app behind an access proxy may reach no log line, no print and no debug dump.
// Debug.swift (the SIGUSR handlers) and every other file are held to it.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SOURCES = path.join(__dirname, "Sources");
const files = fs.readdirSync(SOURCES).filter((f) => f.endsWith(".swift"));
const LOG = /\b(shimLog|print|NSLog|debugPrint|os_log|Logger|log)\s*\(/;

test("no log, print or debug line in the shim names a cookie, but the count", () => {
  assert.ok(files.includes("Debug.swift") && files.includes("ProxyPage.swift"));
  const offenders = [];
  for (const file of files) {
    fs.readFileSync(path.join(SOURCES, file), "utf8").split("\n").forEach((line, i) => {
      if (!LOG.test(line) || /^\s*(\/\/|\/\/\/)/.test(line)) return;
      if (/cookie/i.test(line) && !line.includes("ProxyCookies.summary(cookies)")) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test("the only cookie a log line may carry is the count, which holds no value", () => {
  const swift = fs.readFileSync(path.join(SOURCES, "ProxyCookies.swift"), "utf8");
  const summary = swift.match(/static func summary\([^)]*\) -> String \{([^}]*)\}/);
  assert.ok(summary, "summary exists");
  assert.match(summary[1], /count/);
  assert.doesNotMatch(summary[1], /\.value|\.name|\.domain/);
});

test("the debug dump writes pictures of the shim's own windows and never the cookie store", () => {
  const debug = fs.readFileSync(path.join(SOURCES, "Debug.swift"), "utf8");
  assert.doesNotMatch(debug, /httpCookieStore|HTTPCookie|websiteDataStore|document\.cookie/);
});

test("nothing that writes to disk in the shim touches the cookie or its store", () => {
  for (const file of files) {
    const text = fs.readFileSync(path.join(SOURCES, file), "utf8");
    if (!/\.write\(|\.write\(to|UserDefaults|FileManager|Data\(contentsOf|\.writeToFile|NSKeyedArchiver/.test(text)) continue;
    for (const line of text.split("\n")) {
      if (/^\s*\/\//.test(line)) continue;
      if (/(write|UserDefaults|archive)/i.test(line) && /(cookie|proxy\.held|proxyDataStore)/i.test(line)) assert.fail(`${file}: ${line.trim()}`);
    }
  }
});

test("without the cookie the tray loads nothing, and a stop empties the store", () => {
  const main = fs.readFileSync(path.join(SOURCES, "main.swift"), "utf8");
  const tray = main.slice(main.indexOf("func toggleTray"), main.indexOf("// MARK: Menu"));
  const guard = tray.indexOf("if config.proxyCookie && !proxy.ready { showWindow(); return }");
  assert.ok(guard > 0 && guard < tray.indexOf('config.url(surface: "tray")'), "the guard comes before the load");
  const page = fs.readFileSync(path.join(SOURCES, "ProxyPage.swift"), "utf8");
  const drop = page.slice(page.indexOf("func proxyDrop"), page.indexOf("func proxyStop"));
  assert.match(drop, /proxySweep\(all: true\)/);
  assert.match(page, /if self\.proxy\.stored\(turn\) \{ self\.proxyLoadPage\(\) \} else/, "a stop before the cookies are in the store wins");
});

test("a new cookie goes in only after every earlier change of the store has ended", () => {
  const page = fs.readFileSync(path.join(SOURCES, "ProxyPage.swift"), "utf8");
  const part = (from, to) => page.slice(page.indexOf(from), page.indexOf(to));
  const install = part("func proxyInstall", "private func proxyStore");
  assert.match(install, /proxyWrites\.notify\(queue: \.main\)[\s\S]*self\.proxy\.installing, self\.proxy\.turn == turn[\s\S]*self\.proxyStore\(cookies, turn: turn\)/);
  assert.equal(page.match(/\.setCookie\(/g).length, 1, "one place stores a cookie");
  assert.match(part("private func proxyStore", "private func proxyDelete"), /writes\.enter\(\)[\s\S]*\.setCookie\(cookie\)/);
  assert.equal(page.match(/httpCookieStore\.delete\(|store\.delete\(/g).length, 1, "one place deletes a cookie, and an install waits for it");
  assert.match(part("private func proxyDelete", "func proxySweep"), /writes\.enter\(\)[\s\S]*\.delete\(cookie\) \{ writes\.leave\(\) \}/);
  assert.match(part("func proxySweep", "func proxyLoadPage"), /writes\.enter\(\)[\s\S]*getAllCookies[\s\S]*defer \{ writes\.leave\(\) \}/);
});

test("the shim's web views use the store that writes nothing, and only apps behind a proxy do", () => {
  const page = fs.readFileSync(path.join(SOURCES, "ProxyPage.swift"), "utf8");
  assert.match(page, /static let proxyDataStore = WKWebsiteDataStore\.nonPersistent\(\)/);
  assert.match(page, /conf\.websiteDataStore = Self\.proxyDataStore/);
  const main = fs.readFileSync(path.join(SOURCES, "main.swift"), "utf8");
  // Apps from codecast.sh keep the store they have: the only way main.swift reaches the in-memory store is the proxy flag.
  assert.match(main, /if config\.proxyCookie \{ configureProxy\(conf\) \}/);
  assert.doesNotMatch(main, /websiteDataStore|nonPersistent/);
  assert.match(main, /proxyCookie: \(info\["CodecastProxyCookie"\] as\? NSNumber\)\?\.boolValue \?\? false/, "no key in the plist, no proxy mode");
});
