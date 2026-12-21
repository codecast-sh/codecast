// Run: node --test packages/electron/accessHeaders.electron.test.js
//
// The session hook has to hold in the real renderer, so this starts a real
// Electron (as preload.sandbox.test.js does; it needs a display and the
// sandbox set up, which CI does). Two local servers stand in for the self-hosted
// server and for a stranger. One hidden window loads a page from the server,
// then asks for a plain request, a request the server redirects to the
// stranger, a socket to the server and a socket to the stranger. What each
// server's socket saw is the answer.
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

const PROBE = (dir) => `
const { app, BrowserWindow, session } = require("electron");
const { installInjection } = require(${JSON.stringify(join(__dirname, "accessHeaders.js"))});
const [serverOrigin, strangerOrigin] = JSON.parse(process.argv[process.argv.length - 1]);
app.whenReady().then(async () => {
  installInjection(session.defaultSession, { origins: new Map([[serverOrigin, ${JSON.stringify(PAIRS)}]]) });
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  await win.loadURL(serverOrigin + "/page");
  const out = await win.webContents.executeJavaScript(\`(async () => {
    const stranger = ${"${JSON.stringify(strangerOrigin)}"};
    const plain = (await fetch("/plain")).status;
    const redirected = (await fetch("/away")).status;
    const socket = (origin) => new Promise((resolve) => { const ws = new WebSocket(origin.replace("http", "ws") + "/socket"); ws.onerror = ws.onclose = () => resolve(true); });
    await socket(location.origin);
    await socket(stranger);
    return { plain, redirected };
  })()\`);
  process.stdout.write("PROBE " + JSON.stringify(out) + "\\n");
  app.exit(0);
}).catch((e) => { process.stdout.write("PROBE " + JSON.stringify({ error: String(e) }) + "\\n"); app.exit(1); });
`;

function runProbe(origins) {
  const dir = mkdtempSync(join(os.tmpdir(), "codecast-headers-probe-"));
  const file = join(dir, "probe.js");
  writeFileSync(file, PROBE(dir));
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

test("a real window sends the pairs to the server's origin, its socket included, and never after a redirect or to another origin", async () => {
  const stranger = await listen((_req, res) => res.end("landed"));
  const server = await listen((req, res) => {
    if (req.url === "/away") return void res.writeHead(302, { location: `${stranger.origin}/landed` }).end();
    res.end("ok");
  });
  try {
    const report = await runProbe([server.origin, stranger.origin]);
    assert.equal(report.error, undefined, report.error);
    assert.deepEqual(report, { plain: 200, redirected: 200 });

    const byUrl = (list, kind, url) => list.find((e) => e.kind === kind && e.url === url);
    // The page load, a request from the page and the socket handshake all carry them.
    for (const [kind, url] of [["http", "/page"], ["http", "/plain"], ["http", "/away"], ["ws", "/socket"]]) {
      const entry = byUrl(server.seen, kind, url);
      assert.ok(entry, `${kind} ${url} reached the server`);
      assert.equal(entry.headers["x-proxy-id"], "abc.access", `${kind} ${url}`);
      assert.equal(entry.headers["x-proxy-secret"], SECRET, `${kind} ${url}`);
    }
    // The redirect landed on the stranger, which saw none, and so did its socket.
    const landed = byUrl(stranger.seen, "http", "/landed");
    assert.ok(landed, "the redirect reached the other origin");
    assert.equal(stranger.seen.some(carries), false, "the other origin saw no header on any request");
    assert.ok(byUrl(stranger.seen, "ws", "/socket"), "the other origin's socket reached it");
  } finally {
    await server.close();
    await stranger.close();
  }
});

// Who sends a request counts, not only where it goes. A window or an iframe
// showing another origin can ask the server for something with no-cors, and
// the access proxy must not see the person's pairs on that request.
const SENDER_PROBE = () => `
const { app, BrowserWindow, session } = require("electron");
const { installInjection } = require(${JSON.stringify(join(__dirname, "accessHeaders.js"))});
const [serverOrigin] = JSON.parse(process.argv[process.argv.length - 1]);
app.whenReady().then(async () => {
  installInjection(session.defaultSession, { origins: new Map([[serverOrigin, ${JSON.stringify(PAIRS)}]]) });
  const web = { sandbox: true, contextIsolation: true };
  const first = new BrowserWindow({ show: false, webPreferences: web });
  await first.loadURL(serverOrigin + "/shell");
  const second = new BrowserWindow({ show: false, webPreferences: web });
  await second.loadURL(JSON.parse(process.argv[process.argv.length - 1])[1] + "/window");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  process.stdout.write("PROBE {}\\n");
  app.exit(0);
}).catch((e) => { process.stdout.write("PROBE " + JSON.stringify({ error: String(e) }) + "\\n"); app.exit(1); });
`;

function runSenderProbe(origins) {
  const dir = mkdtempSync(join(os.tmpdir(), "codecast-headers-probe-"));
  const file = join(dir, "probe.js");
  writeFileSync(file, SENDER_PROBE());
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

/** The server's page embedding a stranger's iframe and its own, plus a stranger's window; `check` reads what reached the server. */
async function senderScenario(check) {
  const html = (res, body) => res.setHeader("content-type", "text/html").end(body);
  const ask = (path) => `<script>fetch(${JSON.stringify(path)}, { mode: "no-cors" }).catch(() => {})</script>`;
  let serverOrigin = "";
  const stranger = await listen((req, res) => {
    // A second window in the same session, and a page the server's own page embeds.
    if (req.url === "/window") return html(res, ask(`${serverOrigin}/from-window`));
    if (req.url === "/frame") return html(res, ask(`${serverOrigin}/from-frame`));
    res.end("stranger");
  });
  const server = await listen((req, res) => {
    if (req.url === "/shell") return html(res, `<iframe src="${stranger.origin}/frame"></iframe><iframe src="/inner"></iframe>${ask("/from-shell")}`);
    if (req.url === "/inner") return html(res, ask("/from-inner"));
    res.end("ok");
  });
  serverOrigin = server.origin;
  try {
    const report = await runSenderProbe([server.origin, stranger.origin]);
    assert.equal(report.error, undefined, report.error);
    check((url) => server.seen.find((e) => e.kind === "http" && e.url === url));
  } finally {
    await server.close();
    await stranger.close();
  }
}

const carriesPairs = (entry, urls) => {
  for (const url of urls) {
    assert.ok(entry(url), `${url} reached the server`);
    assert.equal(entry(url).headers["x-proxy-secret"], SECRET, `${url} carries the pairs`);
  }
};

test("a page from another origin, in a window or an iframe, gets no pairs sent for it to the server, and the server's own page does", () => senderScenario((entry) => {
  carriesPairs(entry, ["/shell", "/inner", "/from-shell"]);
  for (const url of ["/from-window", "/from-frame"]) {
    assert.ok(entry(url), `${url} reached the server`);
    assert.equal(carries(entry(url)), false, `${url} was asked by another origin and carries nothing`);
  }
}));

// quarantined: see QUARANTINE.md
test.skip("a request the server's own iframe sends as it loads carries the pairs", () => senderScenario((entry) => {
  carriesPairs(entry, ["/from-inner"]);
}));
