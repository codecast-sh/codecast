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
import { fileHeaderSource, headerWebSocket, headersForUrl, installAccessHeaders, knownServerOrigins, withAccessHeaders } from "./accessHeadersNet.js";
import { ClientCertError, clientCertSource } from "./clientCertNet.js";
import { CLIENT_CERT_FIX_COMMAND, classifyRetryError } from "./retryQueue.js";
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

describe("a client certificate that cannot be opened", () => {
  const ORIGIN = "https://convex.example.com";
  const unreadable = () => clientCertSource(() => new Map([[ORIGIN, { cert: "/nowhere/moved.pem", key: "/nowhere/moved.key" }]]));
  /** A runtime WebSocket that records how it was opened. */
  const recorded: Array<{ url: string; options: unknown }> = [];
  class Recording {
    constructor(url: string | URL, options?: unknown) {
      recorded.push({ url: String(url), options });
    }
    addEventListener() {}
  }

  test("never throws out of a socket's constructor: Convex reconnects from a timer, where a throw ends the daemon", () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      recorded.length = 0;
      const Socket = headerWebSocket(Recording as unknown as typeof WebSocket, () => new Map(), unreadable());
      // Opened more than once, as reconnects do: it says why once, and opens without the certificate each time.
      expect(() => new Socket(`wss://convex.example.com/api/1/sync`)).not.toThrow();
      expect(() => new Socket(`wss://convex.example.com/api/1/sync`)).not.toThrow();
      expect(recorded.length).toBe(2);
      for (const r of recorded) expect(JSON.stringify(r.options ?? null)).not.toContain("tls");
      const said = err.mock.calls.map((c) => String(c[0]));
      expect(said.length).toBe(1);
      expect(said[0]).toContain(ORIGIN);
      expect(said[0]).toContain("/nowhere/moved.pem");
      expect(said[0]).toContain(`cast server cert set --server ${ORIGIN}`);
    } finally {
      err.mockRestore();
    }
  });

  test("a failure that is not a certificate's is not swallowed", () => {
    const certs = { ...unreadable(), tlsFor: () => { throw new TypeError("a bug"); } };
    const Socket = headerWebSocket(Recording as unknown as typeof WebSocket, () => new Map(), certs);
    expect(() => new Socket(`wss://convex.example.com/x`)).toThrow("a bug");
  });
});

describe("what a socket says about a certificate, and when it says it again", () => {
  const ORIGIN = "https://convex.example.com";
  class Events {
    static all: Events[] = [];
    handlers = new Map<string, Array<(e: unknown) => void>>();
    constructor(_url: string | URL, _options?: unknown) {
      Events.all.push(this);
    }
    addEventListener(type: string, fn: (e: unknown) => void) {
      this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
    }
    fire(type: string) {
      for (const fn of this.handlers.get(type) ?? []) fn({});
    }
  }
  const rig = () => {
    Events.all = [];
    const state = { openable: false, reason: "rejected for one reason", entry: false };
    const certs = {
      entryFor: () => (state.entry ? ({ cert: "/c.pem", key: "/k.pem" } as const) : null),
      knows: () => true,
      tlsFor: () => {
        if (!state.openable) throw new ClientCertError(`The client certificate file for ${ORIGIN} can't be opened`);
        return { cert: "c", key: "k" };
      },
      explain: () => new ClientCertError(`${ORIGIN}: ${state.reason}`),
      rejected: async () => null,
    };
    const Socket = headerWebSocket(Events as unknown as typeof WebSocket, () => new Map(), certs);
    const spy = spyOn(console, "error").mockImplementation(() => {});
    const said = () => spy.mock.calls.map((c) => String(c[0]));
    return { state, said, spy, connect: () => new Socket(`wss://convex.example.com/sync`) as unknown as Events };
  };

  test("a line is said once per origin and reason, whatever the runtime's wording: a renewed certificate that is turned down says so after the 'can't be opened' line", () => {
    const r = rig();
    try {
      r.connect();
      r.connect();
      expect(r.said()).toEqual([`The client certificate file for ${ORIGIN} can't be opened`]);
      r.state.openable = true;
      const a = r.connect();
      a.fire("error");
      r.connect().fire("error");
      expect(r.said()).toEqual([`The client certificate file for ${ORIGIN} can't be opened`, `${ORIGIN}: rejected for one reason`]);
      // The runtime's wording changes on every attempt (a port, a count): the reason is the same, so nothing more is said and nothing accumulates.
      for (let i = 0; i < 50; i++) {
        r.state.reason = `rejected for reason number ${i}`;
        r.connect().fire("error");
      }
      expect(r.said().length).toBe(2);
      // A different reason (the origin now has a certificate set, so it is rejected, not merely needed) is said.
      r.state.entry = true;
      r.connect().fire("error");
      r.connect().fire("error");
      expect(r.said().length).toBe(3);
    } finally {
      r.spy.mockRestore();
    }
  });

  test("a connection that opens starts the origin over, so a later rejection with the same words is said again", () => {
    const r = rig();
    try {
      r.state.openable = true;
      r.connect().fire("error");
      r.connect().fire("error");
      expect(r.said().length).toBe(1);
      r.connect().fire("open");
      r.connect().fire("error");
      expect(r.said().length).toBe(2);
    } finally {
      r.spy.mockRestore();
    }
  });
});

describe("an error names the hop that failed, not the first URL", () => {
  const FIRST = "https://first.example.com";
  const SECOND = "https://second.example.com";
  const NGINX = "<html><head><title>400 No required SSL certificate was sent</title></head></html>";
  const html400 = (url: string) => {
    const res = new Response(NGINX, { status: 400, headers: { "content-type": "text/html" } });
    // A response the runtime built after following a redirect carries the last hop's URL.
    Object.defineProperty(res, "url", { value: url });
    return res;
  };

  test("a native redirect from a server that is not known to one that is: the 400 page is read as the second server's", async () => {
    const certs = clientCertSource(() => new Map(), Date.now, () => [SECOND]);
    const f = withAccessHeaders((async () => html400(`${SECOND}/api`)) as unknown as typeof fetch, () => new Map(), certs);
    const err = await f(`${FIRST}/start`).catch((e) => e);
    expect(err).toBeInstanceOf(ClientCertError);
    expect(err.message).toContain(SECOND);
    expect(err.message).not.toContain(FIRST);
  });

  test("a redirect between two known servers is followed one hop at a time, so the failing hop's address is the one in the error", async () => {
    const certs = clientCertSource(() => new Map(), Date.now, () => [FIRST, SECOND]);
    const calls: string[] = [];
    const base = (async (url: string) => {
      calls.push(String(url));
      if (String(url).startsWith(FIRST)) return new Response(null, { status: 302, headers: { location: `${SECOND}/next` } });
      throw Object.assign(new Error("fetch failed"), { code: "EPROTO", path: `${FIRST}/start` });
    }) as unknown as typeof fetch;
    const err = await withAccessHeaders(base, () => new Map(), certs)(`${FIRST}/start`).catch((e) => e);
    expect(calls).toEqual([`${FIRST}/start`, `${SECOND}/next`]);
    expect(err).toBeInstanceOf(ClientCertError);
    expect(err.message).toContain(SECOND);
    expect(err.message).not.toContain(FIRST);
  });

  test("a request to a server the CLI does not know goes out untouched, whatever it answers", async () => {
    const certs = clientCertSource(() => new Map(), Date.now, () => [SECOND]);
    const boom = new TypeError("fetch failed");
    const f = withAccessHeaders((async () => { throw boom; }) as unknown as typeof fetch, () => new Map(), certs);
    expect(await f(`${FIRST}/x`).catch((e) => e)).toBe(boom);
  });
});

describe("the servers the CLI knows without a certificate", () => {
  test("include the managed policy's server, which the daemon reads over config.json's, and get the hint a raw EPROTO would not", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-known-policy-"));
    const saved = process.env.CONVEX_URL;
    delete process.env.CONVEX_URL;
    try {
      let now = 0;
      const known = knownServerOrigins(dir, () => new Map(), () => now);
      expect([...known()]).toEqual([]);
      // The effective policy the daemon writes (managedPolicy.ts writeEffectivePolicyFile): values and sources.
      fs.writeFileSync(path.join(dir, "managed-policy.json"), JSON.stringify({ values: { convex_url: "https://managed.example.com", web_url: "https://managed-web.example.com", auto_update: "on" }, sources: {} }));
      now += 5000;
      expect([...known()]).toEqual(["https://managed.example.com", "https://managed-web.example.com"]);

      // An EPROTO to that server is said as a certificate matter, which the retry queue holds and never drops.
      const certs = clientCertSource(() => new Map(), () => now, known);
      const said = certs.explain("https://managed.example.com/api", Object.assign(new Error("fetch failed"), { code: "EPROTO" }));
      expect(said).toBeInstanceOf(ClientCertError);
      expect(said!.message).toContain(`${CLIENT_CERT_FIX_COMMAND} https://managed.example.com`);
      expect(classifyRetryError(said!.message)).toBe("network");
      expect(certs.explain("https://unmanaged.example.com/api", Object.assign(new Error("fetch failed"), { code: "EPROTO" }))).toBeNull();

      fs.writeFileSync(path.join(dir, "managed-policy.json"), "{ not json");
      now += 5000;
      expect([...known()]).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.CONVEX_URL;
      else process.env.CONVEX_URL = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });


  test("are the configured Convex and web addresses, CONVEX_URL and every origin with access headers, read again when config.json moves", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-known-"));
    const saved = process.env.CONVEX_URL;
    delete process.env.CONVEX_URL;
    try {
      let now = 0;
      const known = knownServerOrigins(dir, () => new Map([["https://headers.example.com", pairs()]]), () => now);
      expect([...known()]).toEqual(["https://headers.example.com"]);
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ convex_url: "https://convex.example.com", web_url: "https://web.example.com", auth_token: "x" }));
      now += 5000;
      expect([...known()]).toEqual(["https://convex.example.com", "https://web.example.com", "https://headers.example.com"]);
      process.env.CONVEX_URL = "https://env.example.com";
      expect([...known()]).toContain("https://env.example.com");
      fs.writeFileSync(path.join(dir, "config.json"), "{ not json");
      now += 5000;
      expect([...known()]).not.toContain("https://convex.example.com");
    } finally {
      if (saved === undefined) delete process.env.CONVEX_URL;
      else process.env.CONVEX_URL = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
