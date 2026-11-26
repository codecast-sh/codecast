// A local stand-in for a.codecast.sh, serving example page bundles
// (examples/installed-apps/<name>) the way the real server does after
// ct-101002 (packages/convex/convex/artifactsHttp.ts, docs/architecture/installed-apps.md
// "App info" and "Serving pages to installed hosts"):
//
//   GET /<slug>?k=..            the page document, with X-Cast-Version. A user
//                               agent ending in " CodecastApp/<v> (<slug>)" gets
//                               no publish bar and a CSP sandbox that adds
//                               allow-same-origin; anything else gets the bar
//                               (#__cc_bar) and the plain sandbox.
//   GET /<slug>?app=1&k=..      the page's facts in the contract's AppInfo shape
//                               (app from the real resolvePageApp, relation owner)
//   GET /<slug>?icon=512|1024   the bundle's declared icon PNG
//   GET /<slug>/<asset>         a bundle file (fonts, tray.png)
//   GET /<slug>/_data/<query>   a live query's answer, which /__e2e/control/rows changes
//
// A gated app (gate: {k}) answers 403 {"error":"Locked"} to a page or facts
// request without its key, as the real gate does.
//
// The real live data runtime is replaced by e2e/pageRuntime.js (cast.data and
// cast.subscribe polling the _data route), on top of the examples' dev runtime
// (cast.state in localStorage, cast.me). Each document also carries
// e2e/probe.js, which lets a harness run code in the page, whichever host
// renders it (a WKWebView has no DevTools protocol): see createProbes below.
//
// Control (POST, JSON body):
//   /__e2e/control/republish {slug, permission?}  bumps the version, adds the permission to the manifest
//   /__e2e/control/rows {slug, query, rows}       replaces a query's rows
//
// CLI: node standin.mjs [port]   serves needs-you as e2eneedsyou and standup-board as e2estandup
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePageApp, resolvePageApp } from "../../../shared/contracts/pageApp.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const EXAMPLES = join(HERE, "../../../../examples/installed-apps");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".json": "application/json", ".png": "image/png", ".ttf": "font/ttf", ".woff2": "font/woff2" };

// artifactsHttp.ts ARTIFACT_SECURITY_HEADERS and HOST_CSP.
export const PAGE_CSP = "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock";
export const HOST_CSP = `${PAGE_CSP} allow-same-origin`;
// packages/shared/contracts/pageEdge.ts PAGE_HOST_UA_RE.
export const HOST_UA_RE = / CodecastApp\/([0-9A-Za-z.+-]{1,32}) \(([A-Za-z0-9]{1,64})\)$/;
export const BAR_MARKER = 'id="__cc_bar"';

/** Live query fixtures per example, rows as the real readers return them. */
export function fixtures(example, now = Date.now()) {
  const M = 60e3;
  const iso = (ago) => new Date(now - ago).toISOString();
  if (example === "needs-you") {
    return {
      waiting: {
        columns: ["kind", "ref", "title", "detail", "since", "url"],
        rows: [
          ["decision", "sd-4635", "Ship the schema change before the web push?", "Deploy the convex half first", iso(4 * M), "https://codecast.sh/decisions/sd-4635"],
          ["task", "ct-101454", "Review: install published pages as desktop apps", "in review", iso(38 * M), "https://codecast.sh/tasks/ct-101454"],
          ["session", "jx7c6zk", "Fix the sync race in the inbox store", "Blocked: needs a prod key before the last check", iso(96 * M), "https://codecast.sh/conversation/jx7c6zk"],
        ],
      },
    };
  }
  return {};
}

/**
 * Commands for code running in a page. The page's probe says hello on every
 * load (a reload is a new client), long-polls for code, runs it as the body
 * of an async function and posts the result.
 */
function createProbes() {
  const clients = new Map(); // id -> {id, slug, surface, version, href, hasApp, at, queue, waiter, pending}
  const events = [];
  const helloWaiters = new Set();
  let seq = 0;

  function hello(c) {
    const client = { ...c, at: Date.now(), queue: [], waiter: null, pending: new Map() };
    clients.set(c.id, client);
    for (const w of helloWaiters) w();
  }
  function next(id, res) {
    const c = clients.get(id);
    const cors = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
    if (!c) return res.writeHead(404, cors).end();
    const deliver = () => {
      const cmd = c.queue.shift();
      c.waiter = null;
      res.writeHead(200, { ...cors, "Content-Type": "application/json" }).end(JSON.stringify(cmd));
    };
    if (c.queue.length) return deliver();
    const timer = setTimeout(() => {
      if (c.waiter === wake) c.waiter = null;
      res.writeHead(204, cors).end();
    }, 15_000);
    const wake = () => {
      clearTimeout(timer);
      deliver();
    };
    c.waiter = wake;
    res.on("close", () => {
      clearTimeout(timer);
      if (c.waiter === wake) c.waiter = null;
    });
  }
  function result(r) {
    const c = clients.get(r.id);
    const p = c && c.pending.get(r.n);
    if (!p) return;
    c.pending.delete(r.n);
    p(r);
  }
  /** Runs `code` (an async function body) in the client; resolves its value, rejects with the page's error. */
  function run(client, code, timeoutMs = 20_000) {
    const c = typeof client === "string" ? clients.get(client) : clients.get(client.id);
    if (!c) return Promise.reject(new Error("no such probe client"));
    const n = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        c.pending.delete(n);
        reject(new Error(`the page (${c.surface}, v${c.version}) did not answer in ${timeoutMs} ms: ${code.slice(0, 80)}`));
      }, timeoutMs);
      c.pending.set(n, (r) => {
        clearTimeout(timer);
        if (r.ok) resolve(r.value);
        else reject(Object.assign(new Error(r.error), { code: r.code }));
      });
      c.queue.push({ n, code });
      if (c.waiter) c.waiter();
    });
  }
  /** The newest client matching `pred`, waiting for one that said hello after `since`. */
  function waitFor(pred, { since = 0, timeoutMs = 30_000, what = "a page" } = {}) {
    const find = () => [...clients.values()].filter((c) => c.at >= since && pred(c)).sort((a, b) => b.at - a.at)[0];
    return new Promise((resolve, reject) => {
      const hit = find();
      if (hit) return resolve(hit);
      const timer = setTimeout(() => {
        helloWaiters.delete(check);
        reject(new Error(`timed out waiting for ${what} to load`));
      }, timeoutMs);
      const check = () => {
        const c = find();
        if (!c) return;
        clearTimeout(timer);
        helloWaiters.delete(check);
        resolve(c);
      };
      helloWaiters.add(check);
    });
  }
  return { clients, events, hello, next, result, run, waitFor };
}

/**
 * Starts the stand-in. `apps`: [{slug, example, gate?: {k}, name?}] (`name` overrides the manifest's app name). Resolves
 * {origin, server, probes, state(slug), republish(slug, permission), setRows(slug, query, rows), loads, close()}.
 */
export async function startStandin({ apps, port = 0, host = "127.0.0.1", owner = "E2E Owner" } = {}) {
  const bySlug = new Map();
  for (const a of apps) {
    const dir = join(EXAMPLES, a.example);
    const decl = JSON.parse(readFileSync(join(dir, "cast-data.json"), "utf8"));
    const parsed = parsePageApp(decl.app);
    if (!parsed.ok) throw new Error(`${a.example}: ${parsed.error}`);
    const html = readFileSync(join(dir, "index.html"), "utf8");
    const title = /<title>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() || a.example;
    const app = a.name ? { ...parsed.app, name: a.name } : parsed.app;
    bySlug.set(a.slug, { ...a, dir, title, app, version: 1, updatedAt: Date.now(), data: fixtures(a.example) });
  }
  const probes = createProbes();
  const loads = []; // every page document served: {slug, ua, host, version, url}
  let origin = "";

  const send = (res, status, headers, body) => {
    res.writeHead(status, { "Access-Control-Allow-Origin": "*", ...headers });
    res.end(body);
  };
  const json = (res, status, value, extra = {}) => send(res, status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra }, JSON.stringify(value));
  const readBody = (req) => new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { resolve({}); }
    });
  });

  function appInfo(a, k) {
    const keys = k ? `&k=${encodeURIComponent(k)}` : "";
    return {
      slug: a.slug,
      title: a.title,
      version: a.version,
      updated_at: a.updatedAt,
      app: resolvePageApp(a.app, a.title),
      owner: { name: owner },
      icons: { 512: `${origin}/${a.slug}?icon=512${keys}`, 1024: `${origin}/${a.slug}?icon=1024${keys}` },
      relation: "owner",
      policy: { install: true, fullAccess: false },
    };
  }

  function pageDocument(a, isHost) {
    let html = readFileSync(join(a.dir, "index.html"), "utf8");
    const boot = { slug: a.slug, version: a.version, origin, gate: a.gate || {} };
    const head = `<base href="/${a.slug}/"><script>window.__E2E=${JSON.stringify(boot)}</script>`
      + `<script src="/__e2e/fake-cast.js"></script><script src="/__e2e/pageRuntime.js"></script><script src="/__e2e/probe.js"></script>`;
    html = html.replace(/<head[^>]*>/i, (m) => m + head);
    if (!isHost) html = html.replace(/<\/body>/i, `<div ${BAR_MARKER} style="position:fixed;bottom:0;left:0;right:0;font:12px system-ui;padding:6px;background:#222;color:#ddd">Published with codecast · v${a.version}</div></body>`);
    return html;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (req.method === "OPTIONS") return send(res, 204, { "Access-Control-Allow-Methods": "GET,POST", "Access-Control-Allow-Headers": "*" }, "");

    if (parts[0] === "__e2e") {
      if (parts[1] === "probe") {
        if (parts[2] === "next") return probes.next(url.searchParams.get("id"), res);
        const body = await readBody(req);
        if (parts[2] === "hello") probes.hello(body);
        else if (parts[2] === "result") probes.result(body);
        else if (parts[2] === "event") probes.events.push({ ...body, at: Date.now() });
        return send(res, 204, {}, "");
      }
      if (parts[1] === "control" && req.method === "POST") {
        const body = await readBody(req);
        const a = bySlug.get(body.slug);
        if (!a) return json(res, 404, { error: "no such app" });
        if (parts[2] === "republish") return json(res, 200, republish(body.slug, body.permission));
        if (parts[2] === "rows") return json(res, 200, setRows(body.slug, body.query, body.rows));
      }
      const file = { "probe.js": join(HERE, "probe.js"), "pageRuntime.js": join(HERE, "pageRuntime.js"), "fake-cast.js": join(EXAMPLES, "dev/fake-cast.js") }[parts[1]];
      if (file) return send(res, 200, { "Content-Type": TYPES[".js"], "Cache-Control": "no-store" }, readFileSync(file));
      return send(res, 404, {}, "not found");
    }

    const a = bySlug.get(parts[0]);
    if (!a) return send(res, 404, { "Content-Type": "text/plain" }, "Page not found");
    const q = url.searchParams;
    const locked = a.gate && a.gate.k && q.get("k") !== a.gate.k;
    const tail = parts.slice(1);

    if (tail[0] === "_data") {
      if (locked) return json(res, 403, { error: "Locked" });
      const t = a.data[tail[1]];
      if (!t) return json(res, 200, { columns: [], rows: [], refreshed_at: Date.now(), error: `no query ${tail[1]}`, stale: false });
      return json(res, 200, { columns: t.columns, rows: t.rows, refreshed_at: t.refreshedAt || a.updatedAt, stale: false });
    }
    if (tail.length) {
      const file = normalize(join(a.dir, ...tail));
      if (!file.startsWith(a.dir + sep) || !existsSync(file) || !statSync(file).isFile()) return send(res, 404, {}, "not found");
      return send(res, 200, { "Content-Type": TYPES[extname(file)] || "application/octet-stream", "Content-Security-Policy": PAGE_CSP, "X-Content-Type-Options": "nosniff" }, readFileSync(file));
    }
    if (q.get("app") === "1") {
      if (locked) return json(res, 403, { error: "Locked" });
      return json(res, 200, appInfo(a, q.get("k")), { "Referrer-Policy": "no-referrer" });
    }
    if (q.has("icon")) {
      if (locked) return send(res, 403, {}, "Locked");
      if (!a.app.icon) return send(res, 404, {}, "no icon");
      return send(res, 200, { "Content-Type": "image/png", "Content-Security-Policy": PAGE_CSP, "Cache-Control": "no-store" }, readFileSync(join(a.dir, a.app.icon)));
    }
    if (locked) return send(res, 403, { "Content-Type": "text/plain" }, "Locked");
    const ua = req.headers["user-agent"] || "";
    const m = HOST_UA_RE.exec(ua);
    const isHost = !!m && m[2] === a.slug;
    loads.push({ slug: a.slug, ua, host: isHost, version: a.version, url: req.url, at: Date.now() });
    send(res, 200, {
      "Content-Type": TYPES[".html"],
      "Content-Security-Policy": isHost ? HOST_CSP : PAGE_CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Access-Control-Expose-Headers": "X-Cast-Version",
      "X-Cast-Version": String(a.version),
      "Cache-Control": isHost ? "private, no-store" : "no-store",
      ...(isHost ? { Vary: "User-Agent" } : {}),
    }, pageDocument(a, isHost));
  });

  function republish(slug, permission) {
    const a = bySlug.get(slug);
    a.version += 1;
    a.updatedAt = Date.now();
    if (permission && !a.app.permissions.includes(permission)) {
      const parsed = parsePageApp({ ...a.app, permissions: [...a.app.permissions, permission] });
      if (!parsed.ok) throw new Error(parsed.error);
      a.app = parsed.app;
    }
    return { version: a.version, permissions: a.app.permissions };
  }
  function setRows(slug, query, rows) {
    const t = bySlug.get(slug).data[query];
    t.rows = rows;
    t.refreshedAt = Date.now();
    return { rows: rows.length };
  }

  await new Promise((r) => server.listen(port, host, r));
  origin = `http://${host}:${server.address().port}`;
  return {
    origin,
    server,
    probes,
    loads,
    state: (slug) => bySlug.get(slug),
    appInfo: (slug, k) => appInfo(bySlug.get(slug), k),
    republish,
    setRows,
    close: () => new Promise((r) => {
      server.closeAllConnections();
      server.close(() => r());
    }),
  };
}

export const DEFAULT_APPS = [
  { slug: "e2eneedsyou", example: "needs-you", gate: { k: "e2ekey" } },
  { slug: "e2estandup", example: "standup-board" },
];

if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await startStandin({ apps: DEFAULT_APPS, port: Number(process.argv[2] || 4318) });
  for (const a of DEFAULT_APPS) console.log(`${s.origin}/${a.slug}${a.gate ? `?k=${a.gate.k}` : ""}`);
}
