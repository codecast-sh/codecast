import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { ConvexClient } from "convex/browser";
import { WebSocketServer } from "ws";
import { recoveringWebSocket } from "@codecast/shared/network";
import { cliFetch } from "./cliHttp.js";
import { fileHeaderSource, headerWebSocket, headersForUrl, installAccessHeaders, withAccessHeaders } from "./accessHeadersNet.js";
import { ACCESS_HEADERS_FILE, serializeAccessHeaders, type HeadersByOrigin } from "./accessHeadersStore.js";

// Fake values, built at run time: no real token shape lives in the source.
const ID = ["id", String(41 * 1000 + 7)].join("-");
const SECRET = ["secret", Buffer.from("proxy-token-0123456789").toString("hex")].join("-");
const OWN_NAMES = { id: "CF-Access-Client-Id", secret: "CF-Access-Client-Secret" };

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };

/** A local server that records each request and answers with `reply`. */
async function listen(reply: Reply) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString() });
      reply(req, res, seen.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, seen, origin, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

type Reply = (req: http.IncomingMessage, res: http.ServerResponse, n: number) => void;
const ok: Reply = (_req, res) => void res.end("ok");
const pairs = () => [{ name: OWN_NAMES.id, value: ID }, { name: OWN_NAMES.secret, value: SECRET }];
const sourceFor = (...origins: string[]): (() => HeadersByOrigin) => () => new Map(origins.map((o) => [o, pairs()]));
const carries = (s: Seen) => s.headers[OWN_NAMES.id.toLowerCase()] === ID && s.headers[OWN_NAMES.secret.toLowerCase()] === SECRET;
const carriesNone = (s: Seen) => !(OWN_NAMES.id.toLowerCase() in s.headers) && !(OWN_NAMES.secret.toLowerCase() in s.headers);

const open: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});
const serve = async (reply: Reply = ok) => {
  const s = await listen(reply);
  open.push(s);
  return s;
};

describe("fetch", () => {
  test("a request to the stored origin carries the pairs, and a request to any other origin does not", async () => {
    const server = await serve();
    const other = await serve();
    const f = withAccessHeaders(fetch, sourceFor(server.origin));
    await (await f(`${server.origin}/api/query`)).text();
    await (await f(`${other.origin}/api/query`)).text();
    expect(carries(server.seen[0]!)).toBe(true);
    expect(carriesNone(other.seen[0]!)).toBe(true);
  });

  test("the origin is exact: a different port, scheme or host on the same machine gets nothing", () => {
    const source = sourceFor("http://127.0.0.1:4000");
    expect(headersForUrl("http://127.0.0.1:4000/x", source)).not.toBeNull();
    expect(headersForUrl("http://127.0.0.1:4001/x", source)).toBeNull();
    expect(headersForUrl("https://127.0.0.1:4000/x", source)).toBeNull();
    expect(headersForUrl("http://localhost:4000/x", source)).toBeNull();
    expect(headersForUrl("http://127.0.0.1:4000.evil.example/x", source)).toBeNull();
  });

  test("a redirect to another origin is sent without the pairs, and one within the origin keeps them", async () => {
    const target = await serve();
    const server = await serve((req, res) => {
      if (req.url === "/away") return void res.writeHead(302, { location: `${target.origin}/landed` }).end();
      if (req.url === "/within") return void res.writeHead(302, { location: "/final" }).end();
      res.end("final");
    });
    const f = withAccessHeaders(fetch, sourceFor(server.origin));

    const away = await f(`${server.origin}/away`);
    expect(await away.text()).toBe("ok");
    expect(carries(server.seen[0]!)).toBe(true);
    expect(target.seen).toHaveLength(1);
    expect(carriesNone(target.seen[0]!)).toBe(true);

    server.seen.length = 0;
    expect(await (await f(`${server.origin}/within`)).text()).toBe("final");
    expect(server.seen.map((s) => [s.url, carries(s)])).toEqual([["/within", true], ["/final", true]]);
  });

  test("a cross-origin redirect drops the pairs for every redirect status, a POST body included", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const target = await serve();
      const server = await serve((_req, res) => void res.writeHead(status, { location: `${target.origin}/landed` }).end());
      const f = withAccessHeaders(fetch, sourceFor(server.origin));
      await (await f(`${server.origin}/go`, { method: "POST", body: "payload", headers: { "content-type": "text/plain" } })).text();
      expect(carries(server.seen[0]!)).toBe(true);
      expect(carriesNone(target.seen[0]!)).toBe(true);
      // 307 and 308 keep the method and the body, the others become a GET.
      expect(target.seen[0]!.method).toBe(status === 307 || status === 308 ? "POST" : "GET");
      expect(target.seen[0]!.body).toBe(status === 307 || status === 308 ? "payload" : "");
    }
  });

  test("a redirect that comes back to the stored origin carries the pairs again, and a chain through a third origin never does", async () => {
    const third = await serve();
    const server = await serve((req, res) => {
      if (req.url === "/start") return void res.writeHead(302, { location: `${third.origin}/hop` }).end();
      res.end("back");
    });
    third.server.removeAllListeners("request");
    third.server.on("request", (_req, res) => void res.writeHead(302, { location: `${server.origin}/final` }).end());
    const f = withAccessHeaders(fetch, sourceFor(server.origin));
    expect(await (await f(`${server.origin}/start`)).text()).toBe("back");
    expect(server.seen.map((s) => [s.url, carries(s)])).toEqual([["/start", true], ["/final", true]]);
  });

  test("a redirect loop ends instead of spinning", async () => {
    const server = await serve((_req, res) => void res.writeHead(302, { location: "/again" }).end());
    const f = withAccessHeaders(fetch, sourceFor(server.origin));
    await expect(f(`${server.origin}/again`)).rejects.toThrow(/too many redirects/);
  });

  test("redirect: manual and redirect: error are the caller's own and never leave the origin", async () => {
    const target = await serve();
    const server = await serve((_req, res) => void res.writeHead(302, { location: `${target.origin}/landed` }).end());
    const f = withAccessHeaders(fetch, sourceFor(server.origin));
    expect((await f(`${server.origin}/x`, { redirect: "manual" })).status).toBe(302);
    await expect(f(`${server.origin}/x`, { redirect: "error" })).rejects.toThrow();
    expect(target.seen).toHaveLength(0);
  });

  test("the caller's own header of the same name wins, and its other headers and body go through", async () => {
    const server = await serve();
    const f = withAccessHeaders(fetch, sourceFor(server.origin));
    await (await f(`${server.origin}/x`, { method: "POST", body: "{}", headers: { "content-type": "application/json", [OWN_NAMES.id]: "callers-own" } })).text();
    const s = server.seen[0]!;
    expect(s.headers[OWN_NAMES.id.toLowerCase()]).toBe("callers-own");
    expect(s.headers[OWN_NAMES.secret.toLowerCase()]).toBe(SECRET);
    expect(s.headers["content-type"]).toBe("application/json");
    expect(s.body).toBe("{}");
  });

  test("an Authorization header the caller set does not follow a redirect to another origin either", async () => {
    const target = await serve();
    const server = await serve((_req, res) => void res.writeHead(302, { location: `${target.origin}/landed` }).end());
    const f = withAccessHeaders(fetch, sourceFor(server.origin));
    await (await f(`${server.origin}/x`, { headers: { authorization: "Bearer caller-token" } })).text();
    expect(server.seen[0]!.headers.authorization).toBe("Bearer caller-token");
    expect(target.seen[0]!.headers.authorization).toBeUndefined();
  });

  test("a request for an origin with no pairs reaches the original fetch untouched", async () => {
    const calls: unknown[][] = [];
    const base = (async (...args: unknown[]) => (calls.push(args), new Response("x"))) as unknown as typeof fetch;
    const f = withAccessHeaders(base, sourceFor("http://127.0.0.1:1"));
    const init = { method: "POST", body: "b" };
    await f("http://127.0.0.1:2/x", init);
    expect(calls[0]![1]).toBe(init);
  });
});

describe("what the file does", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-ah-")); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (origin: string, rows = pairs()) => fs.writeFileSync(path.join(dir, ACCESS_HEADERS_FILE), serializeAccessHeaders(new Map([[origin, rows]])), { mode: 0o600 });

  test("with no file nothing is installed and the globals are the same objects", () => {
    const target = { fetch: (async () => new Response("x")) as unknown as typeof fetch, WebSocket: class {} as unknown as typeof WebSocket };
    const before = { ...target };
    expect(installAccessHeaders({ configDir: dir, target })).toBe(false);
    expect(target.fetch).toBe(before.fetch);
    expect(target.WebSocket).toBe(before.WebSocket);
  });

  test("with a file it wraps once, however many entries call it", async () => {
    const server = await serve();
    write(server.origin);
    const target = { fetch, WebSocket };
    expect(installAccessHeaders({ configDir: dir, target })).toBe(true);
    const wrapped = target.fetch;
    expect(installAccessHeaders({ configDir: dir, target })).toBe(false);
    expect(target.fetch).toBe(wrapped);
    await (await target.fetch(`${server.origin}/x`)).text();
    expect(carries(server.seen[0]!)).toBe(true);
  });

  test("an edit or a removal lands on the next request without a restart", async () => {
    const server = await serve();
    write(server.origin);
    const target = { fetch, WebSocket };
    let now = 0;
    installAccessHeaders({ configDir: dir, target, clock: () => now });
    await (await target.fetch(`${server.origin}/1`)).text();
    write(server.origin, [{ name: OWN_NAMES.id, value: "rotated-value" }]);
    now += 1000;
    await (await target.fetch(`${server.origin}/2`)).text();
    fs.rmSync(path.join(dir, ACCESS_HEADERS_FILE));
    now += 1000;
    await (await target.fetch(`${server.origin}/3`)).text();
    expect(server.seen[0]!.headers[OWN_NAMES.id.toLowerCase()]).toBe(ID);
    expect(server.seen[1]!.headers[OWN_NAMES.id.toLowerCase()]).toBe("rotated-value");
    expect(carriesNone(server.seen[2]!)).toBe(true);
  });

  test("a request within a second of the last look reuses it, so the event loop is not stat-ed on every call", () => {
    const file = path.join(dir, ACCESS_HEADERS_FILE);
    write("https://a.example");
    let now = 5000;
    const source = fileHeaderSource(file, () => now);
    expect(source().has("https://a.example")).toBe(true);
    write("https://bb.example");
    now += 999;
    for (let i = 0; i < 50; i++) expect(source().has("https://a.example")).toBe(true);
    now += 1;
    expect(source().has("https://bb.example")).toBe(true);
    // A clock that went backwards looks again rather than waiting it out.
    write("https://ccc.example");
    now -= 5000;
    expect(source().has("https://ccc.example")).toBe(true);
  });

  test("a malformed file or entry sends nothing and breaks nothing", () => {
    const file = path.join(dir, ACCESS_HEADERS_FILE);
    for (const text of ["not json", "[]", '{"servers":[]}', '{"servers":{"https://a.example":[{"name":"Authorization","value":"x"}]}}']) {
      fs.writeFileSync(file, text);
      expect(fileHeaderSource(file)().size).toBe(0);
    }
  });
});

/** A ws server that records each handshake's headers. */
async function listenSocket() {
  const seen: http.IncomingHttpHeaders[] = [];
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket, req) => {
    seen.push(req.headers);
    socket.close();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const s = { seen, origin, close: () => new Promise<void>((resolve) => { wss.close(); server.closeAllConnections(); server.close(() => resolve()); }) };
  open.push(s);
  return s;
}

const handshake = (Socket: typeof WebSocket, url: string) => new Promise<void>((resolve) => {
  const ws = new Socket(url);
  ws.addEventListener("close", () => resolve());
  ws.addEventListener("error", () => resolve());
});

describe("WebSocket", () => {
  test("a socket to the stored origin carries the pairs on its handshake, any other does not", async () => {
    const stored = await listenSocket();
    const other = await listenSocket();
    const Socket = headerWebSocket(WebSocket, sourceFor(stored.origin));
    await handshake(Socket, stored.origin.replace("http", "ws"));
    await handshake(Socket, other.origin.replace("http", "ws"));
    expect(stored.seen[0]![OWN_NAMES.id.toLowerCase()]).toBe(ID);
    expect(stored.seen[0]![OWN_NAMES.secret.toLowerCase()]).toBe(SECRET);
    expect(other.seen[0]![OWN_NAMES.id.toLowerCase()]).toBeUndefined();
  });

  test("the Convex client the daemon builds sends them, through recoveringWebSocket", async () => {
    const stored = await listenSocket();
    const Socket = recoveringWebSocket({ Native: headerWebSocket(WebSocket, sourceFor(stored.origin)), completeMissingClose: true });
    const client = new ConvexClient(stored.origin, { webSocketConstructor: Socket });
    try {
      const deadline = Date.now() + 5000;
      while (stored.seen.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      expect(stored.seen[0]?.[OWN_NAMES.secret.toLowerCase()]).toBe(SECRET);
    } finally {
      await client.close();
    }
  });
});

describe("a value is never printed", () => {
  test("not by a failed request, a debug retry or anything the wrapper does", async () => {
    const lines: string[] = [];
    const spies = [spyOn(console, "log"), spyOn(console, "error"), spyOn(console, "warn"), spyOn(console, "info"), spyOn(console, "debug")]
      .map((s) => s.mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" "))));
    const stderr = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => (lines.push(String(chunk)), true)) as never);
    const stdout = spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => (lines.push(String(chunk)), true)) as never);
    const debug = process.env.CAST_DEBUG;
    process.env.CAST_DEBUG = "1";
    const server = await serve((_req, res) => void res.writeHead(500).end("boom"));
    const dead = await listen(ok);
    await dead.close();
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = withAccessHeaders(realFetch, sourceFor(server.origin, dead.origin));
      const retried = await cliFetch(`${server.origin}/api/query`, { method: "POST", body: "{}" }, { retries: 1 }).catch((e) => e);
      const refused = await cliFetch(`${dead.origin}/api/query`, { method: "POST", body: "{}" }).catch((e) => e);
      lines.push(String(retried instanceof Error ? retried.stack : retried.status), String(refused instanceof Error ? `${refused.message}\n${refused.stack}\n${JSON.stringify(refused, Object.getOwnPropertyNames(refused))}` : refused.status));
    } finally {
      globalThis.fetch = realFetch;
      if (debug === undefined) delete process.env.CAST_DEBUG; else process.env.CAST_DEBUG = debug;
      for (const s of [...spies, stderr, stdout]) s.mockRestore();
    }
    expect(lines.some((l) => l.includes("retrying"))).toBe(true);
    const printed = lines.join("\n");
    expect(printed).not.toContain(SECRET);
    expect(printed).not.toContain(ID);
  });
});
