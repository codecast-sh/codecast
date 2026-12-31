// Run: node --test packages/electron/appshim/proxyWatch.test.js
//
// The script the shim runs in a content world of its own to learn that a file of
// the page was refused (ProxyCookies.swift ProxyWatch.script). It is Swift's
// string, read from the source and run here against a stand-in page.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const swift = fs.readFileSync(path.join(__dirname, "Sources", "ProxyCookies.swift"), "utf8");
const SCRIPT = /static let script = #"""\n([\s\S]*?)\n\s*"""#/.exec(swift)[1];

/** Runs the script in a page at `origin` that then reports `entries`; returns what it posted. */
function run(entries, { origin = "https://pages.example.com", top = true } = {}) {
  const posted = [];
  let observer = null;
  const win = {
    webkit: { messageHandlers: { castProxy: { postMessage: (m) => posted.push(m) } } },
    PerformanceObserver: class {
      constructor(cb) { this.cb = cb; observer = this; }
      observe() {}
    },
    location: { origin },
    URL,
  };
  win.window = win;
  win.top = top ? win : {};
  vm.runInNewContext(SCRIPT, { ...win, PerformanceObserver: win.PerformanceObserver, URL, location: win.location, window: win });
  observer.cb({ getEntries: () => entries });
  return posted;
}
const entry = (name, responseStatus) => ({ name, responseStatus });

test("a same-origin file the proxy refused is posted, with its status and nothing else", () => {
  assert.deepEqual(run([entry("https://pages.example.com/app.js", 403)]), [403]);
  assert.deepEqual(run([entry("https://pages.example.com/a.png", 401)]), [401]);
});

test("files that loaded, other failures, other origins and unreadable names post nothing", () => {
  assert.deepEqual(run([entry("https://pages.example.com/a.js", 200), entry("https://pages.example.com/b", 404), entry("https://pages.example.com/c", 500), entry("https://pages.example.com/d", 0)]), []);
  assert.deepEqual(run([entry("https://cdn.example.net/x.js", 403)]), [], "another origin's refusal is not the proxy's");
  assert.deepEqual(run([entry("https://pages.example.com:8443/x.js", 403)]), [], "another port is another origin");
  assert.deepEqual(run([entry("not a url", 403)]), []);
});

test("one list of entries posts once, and a frame that is not the top posts nothing", () => {
  assert.deepEqual(run([entry("https://pages.example.com/a.js", 403), entry("https://pages.example.com/b.js", 403)]), [403]);
  assert.throws(() => run([entry("https://pages.example.com/a.js", 403)], { top: false }), "no observer was made in a frame");
});

test("the script reads no cookie, storage or URL beyond the entries' names and posts one number", () => {
  assert.doesNotMatch(SCRIPT, /document\.|localStorage|sessionStorage|fetch\(|XMLHttpRequest|\.href|\.cookie/);
  assert.match(SCRIPT, /postMessage\(status\)/);
});
