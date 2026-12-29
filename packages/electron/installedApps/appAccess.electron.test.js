// Run: node --test packages/electron/installedApps/appAccess.electron.test.js
//
// The header hook of an installed app from a self-hosted server has to hold in
// the real renderer, so this starts a real Electron (as
// accessHeaders.electron.test.js does; it needs a display, which CI gives it
// under Xvfb, and the sandbox set up). The app window has a partition of its
// own, like electronHost.js gives it. Two local servers stand in for the page
// host and for a stranger. What each server saw is the answer: the document,
// a script, an image (the icon), a fetch and a socket of the page carry the
// pairs. A redirect to the stranger, a navigation redirected there, the
// stranger's socket, a stranger's iframe asking the page host, and the page
// host once the pairs are removed carry none.
//
// ELECTRON_TEST_NO_SANDBOX=1 adds --no-sandbox for a machine whose chrome-sandbox
// is not set up; CI does not set it.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const http = require("node:http");
const { join } = require("node:path");
const os = require("node:os");

// Fake values, built at run time: no real token shape lives in the source.
const SECRET = ["secret", Buffer.from("proxy-token-0123456789").toString("hex")].join("-");
const PAIRS = [{ name: "X-Proxy-Id", value: "abc.access" }, { name: "X-Proxy-Secret", value: SECRET }];
const HEADER_NAMES = PAIRS.map((p) => p.name.toLowerCase());
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

/** A server that records what each request and each socket handshake carried. */
function listen(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ kind: "http", url: req.url, headers: req.headers });
    res.setHeader("access-control-allow-origin", "*");
    handler(req, res);
  });
  server.on("upgrade", (req, socket) => {
    seen.push({ kind: "ws", url: req.url, headers: req.headers });
    socket.destroy();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    resolve({ server, seen, origin, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) });
  }));
}

const PROBE = () => `
const { app, BrowserWindow, session } = require("electron");
const { installAppAccess } = require(${JSON.stringify(join(__dirname, "appAccess.js"))});
const [pageOrigin, strangerOrigin] = JSON.parse(process.argv[process.argv.length - 1]);
const pairs = ${JSON.stringify(PAIRS)};
app.whenReady().then(async () => {
  const partition = "persist:app-probe";
  let removed = false;
  installAppAccess(session.fromPartition(partition), { pageOrigin, pairs: () => (removed ? null : pairs) });
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, partition } });
  await win.loadURL(pageOrigin + "/page");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const out = await win.webContents.executeJavaScript(\`(async () => {
    const stranger = ${"${JSON.stringify(strangerOrigin)}"};
    const plain = (await fetch("/plain")).status;
    const redirected = (await fetch("/away")).status;
    const socket = (origin) => new Promise((resolve) => { const ws = new WebSocket(origin.replace("http", "ws") + "/socket"); ws.onerror = ws.onclose = () => resolve(true); });
    await socket(location.origin);
    await socket(stranger);
    return { plain, redirected };
  })()\`);
  removed = true;
  await win.webContents.executeJavaScript('fetch("/after-removal").then((r) => r.status)');
  removed = false;
  await win.loadURL(pageOrigin + "/redirect-main");
  process.stdout.write("PROBE " + JSON.stringify(out) + "\\n");
  app.exit(0);
}).catch((e) => { process.stdout.write("PROBE " + JSON.stringify({ error: String(e) }) + "\\n"); app.exit(1); });
`;

function runProbe(origins) {
  const dir = mkdtempSync(join(os.tmpdir(), "codecast-app-access-probe-"));
  const file = join(dir, "probe.js");
  writeFileSync(file, PROBE());
  const electron = require("electron");
  const flags = process.env.ELECTRON_TEST_NO_SANDBOX ? ["--no-sandbox"] : [];
  return new Promise((resolve, reject) => {
    execFile(electron, [...flags, file, `--user-data-dir=${join(dir, "profile")}`, JSON.stringify(origins)], { timeout: 90_000, killSignal: "SIGKILL" }, (err, stdout, stderr) => {
      rmSync(dir, { recursive: true, force: true });
      const line = String(stdout).split("\n").find((l) => l.startsWith("PROBE "));
      if (!line) return reject(new Error(`no probe report\n${stderr}\n${err ?? ""}`));
      resolve(JSON.parse(line.slice("PROBE ".length)));
    });
  });
}

const carries = (entry) => HEADER_NAMES.some((n) => n in entry.headers);

test("an app window sends its server's pairs to the page origin only: document, script, icon, fetch and socket, and nothing elsewhere", async () => {
  let pageOrigin = "";
  const html = (res, body) => res.setHeader("content-type", "text/html").end(body);
  const stranger = await listen((req, res) => {
    if (req.url === "/frame") return html(res, `<script>fetch(${JSON.stringify(`${pageOrigin}/from-frame`)}, { mode: "no-cors" }).catch(() => {})</script>`);
    res.end("stranger");
  });
  const page = await listen((req, res) => {
    if (req.url === "/page") return html(res, `<script src="/s.js"></script><img src="/icon.png"><iframe src="${stranger.origin}/frame"></iframe>`);
    if (req.url === "/icon.png") return void res.setHeader("content-type", "image/png").end(PNG);
    if (req.url === "/s.js") return void res.setHeader("content-type", "text/javascript").end("");
    if (req.url === "/away") return void res.writeHead(302, { location: `${stranger.origin}/landed` }).end();
    if (req.url === "/redirect-main") return void res.writeHead(302, { location: `${stranger.origin}/landed-main` }).end();
    res.end("ok");
  });
  pageOrigin = page.origin;
  try {
    const report = await runProbe([page.origin, stranger.origin]);
    assert.equal(report.error, undefined, report.error);
    assert.deepEqual(report, { plain: 200, redirected: 200 });

    const byUrl = (list, kind, url) => list.find((e) => e.kind === kind && e.url === url);
    // The document, its script, its icon, a fetch, and the socket handshake all carry them.
    for (const [kind, url] of [["http", "/page"], ["http", "/s.js"], ["http", "/icon.png"], ["http", "/plain"], ["http", "/away"], ["ws", "/socket"], ["http", "/redirect-main"]]) {
      const entry = byUrl(page.seen, kind, url);
      assert.ok(entry, `${kind} ${url} reached the page host`);
      assert.equal(entry.headers["x-proxy-id"], "abc.access", `${kind} ${url}`);
      assert.equal(entry.headers["x-proxy-secret"], SECRET, `${kind} ${url}`);
    }
    // A stranger's iframe asking the page host for something carries nothing, and neither does the page once its pairs are removed.
    for (const url of ["/from-frame", "/after-removal"]) {
      assert.ok(byUrl(page.seen, "http", url), `${url} reached the page host`);
      assert.equal(carries(byUrl(page.seen, "http", url)), false, `${url} carries nothing`);
    }
    // Both redirects landed on the stranger, which saw no header on any request, its socket included.
    assert.ok(byUrl(stranger.seen, "http", "/landed"), "the fetch redirect reached the other origin");
    assert.ok(byUrl(stranger.seen, "http", "/landed-main"), "the navigation redirect reached the other origin");
    assert.ok(byUrl(stranger.seen, "ws", "/socket"), "the other origin's socket reached it");
    assert.equal(stranger.seen.some(carries), false, "the other origin saw no header on any request");
  } finally {
    await page.close();
    await stranger.close();
  }
});
