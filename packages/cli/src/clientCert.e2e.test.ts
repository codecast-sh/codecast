import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { headerWebSocket, withAccessHeaders } from "./accessHeadersNet.js";
import { classifyRetryError } from "./retryQueue.js";
import { ClientCertError, clientCertSource } from "./clientCertNet.js";
import type { ClientCertEntry } from "./clientCertStore.js";
import { FIXTURE_PASSPHRASE, type MtlsServer, type Pki, hasOpenssl, makePki, mtlsServer } from "./test-helpers/tlsFixture.js";

// Real TLS: a local https server that ends the handshake of a client with no
// certificate (as Caddy or a TLS terminator does) or, in its nginx mode, lets
// the handshake finish and answers 400 with an HTML page, a throwaway CA made
// with openssl at run time, and the CLI's own fetch and WebSocket wrapper.
describe.skipIf(!hasOpenssl)("client certificate over a real TLS handshake", () => {
  let pki: Pki;
  beforeAll(() => {
    pki = makePki();
  });
  afterAll(() => pki.remove());

  const open: MtlsServer[] = [];
  afterEach(async () => {
    for (const s of open.splice(0)) await s.close();
  });
  const serve = async (require = true, page = false) => {
    const s = await mtlsServer(pki, { require, page });
    open.push(s);
    return s;
  };

  const noHeaders = () => new Map();
  const identity = (origin: string, entry: ClientCertEntry, known: string[] = []) => clientCertSource(() => new Map([[origin, entry]]), Date.now, () => known);
  const rsaPem = (): ClientCertEntry => ({ cert: pki.file("rsa.pem"), key: pki.file("rsa.key") });
  /** The fixture CA is the only trust the caller adds: the wrapper adds the identity next to it. */
  const get = (f: typeof fetch, url: string) => f(url, { tls: { ca: pki.read("ca.pem") } } as RequestInit);
  const failure = async (run: () => Promise<unknown>) => ((await run().then(() => null, (e: unknown) => e)) as Error | null)!;

  test("without a certificate the server ends the handshake: for a server the CLI knows the error names it and the setting", async () => {
    const server = await serve();
    // The origin has no entry; the wrapper's explanation is there because the CLI knows this server (it is the configured one).
    const f = withAccessHeaders(fetch, noHeaders, identity("https://elsewhere.example", rsaPem(), [`${server.origin}/`]));
    const err = await failure(() => get(f, `${server.origin}/`));
    expect(err).toBeInstanceOf(ClientCertError);
    expect(err.message).toContain(server.origin);
    expect(err.message).toContain("cast server cert set");
    expect(err.message).toContain("--cert <file> --key <file>");
    expect((err as Error & { cause?: unknown }).cause).toBeDefined();
    expect(server.seen).toEqual([]);
  });

  test("a host the CLI does not know is left alone: no 'set a client certificate' hint for any https host", async () => {
    const server = await serve();
    const f = withAccessHeaders(fetch, noHeaders, identity("https://elsewhere.example", rsaPem(), ["https://convex.example.com"]));
    const err = await failure(() => get(f, `${server.origin}/`));
    expect(err).not.toBeNull();
    expect(err).not.toBeInstanceOf(ClientCertError);
    expect(String(err.message)).not.toContain("cast server cert");
  });

  describe("a proxy that answers 400 with a page (nginx ssl_verify_client on)", () => {
    test("with a certificate it turns down, the error names the server and how to look at and replace it", async () => {
      const server = await serve(false, true);
      const f = withAccessHeaders(fetch, noHeaders, identity(server.origin, { cert: pki.file("stranger.pem"), key: pki.file("stranger.key") }));
      const err = await failure(() => get(f, `${server.origin}/`));
      expect(err).toBeInstanceOf(ClientCertError);
      expect(err.message).toContain(server.origin);
      expect(err.message).toContain("cast server cert show");
      expect(err.message).toContain(`cast server cert set --server ${server.origin}`);
      expect(classifyRetryError(err.message)).toBe("network");
      expect(server.seen).toEqual([]);
    });

    test("with no certificate set, for the configured server, it says to set one", async () => {
      const server = await serve(false, true);
      const f = withAccessHeaders(fetch, noHeaders, identity("https://elsewhere.example", rsaPem(), [server.origin]));
      const err = await failure(() => get(f, `${server.origin}/`));
      expect(err).toBeInstanceOf(ClientCertError);
      expect(err.message).toContain(`cast server cert set --server ${server.origin} --cert <file> --key <file>`);
    });

    test("a host the CLI does not know gets its 400 back untouched", async () => {
      const server = await serve(false, true);
      const unknown = withAccessHeaders(fetch, noHeaders, identity("https://elsewhere.example", rsaPem()));
      const res = await get(unknown, `${server.origin}/`);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("No required SSL certificate was sent");
    });

    test("the right certificate gets through, and the caller reads the body whole", async () => {
      const server = await serve(false, true);
      const f = withAccessHeaders(fetch, noHeaders, identity(server.origin, rsaPem()));
      const res = await get(f, `${server.origin}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok");
      expect(server.seen).toEqual(["fixture-rsa-client"]);
    });
  });

  test("a PEM certificate and key for the exact origin get through, and the server sees that identity", async () => {
    const server = await serve();
    const f = withAccessHeaders(fetch, noHeaders, identity(server.origin, rsaPem()));
    const res = await get(f, `${server.origin}/`);
    expect(await res.text()).toBe("ok");
    expect(server.seen).toEqual(["fixture-rsa-client"]);
  });

  test("a .p12 opened with its passphrase works: RSA modern, RSA legacy and EC", async () => {
    const server = await serve();
    for (const [file, cn] of [["rsa.p12", "fixture-rsa-client"], ["rsa-legacy.p12", "fixture-rsa-client"], ["ec.p12", "fixture-ec-client"]] as const) {
      const f = withAccessHeaders(fetch, noHeaders, identity(server.origin, { p12: pki.file(file), passphrase: FIXTURE_PASSPHRASE }));
      expect(await (await get(f, `${server.origin}/`)).text()).toBe("ok");
      expect(server.seen.at(-1)).toBe(cn);
    }
  });

  test("an encrypted PEM key works with its passphrase", async () => {
    const server = await serve();
    const f = withAccessHeaders(fetch, noHeaders, identity(server.origin, { cert: pki.file("rsa.pem"), key: pki.file("rsa-enc.key"), passphrase: FIXTURE_PASSPHRASE }));
    expect(await (await get(f, `${server.origin}/`)).text()).toBe("ok");
  });

  test("a certificate the server's CA did not sign is rejected with a message naming the server and the command to look at it", async () => {
    const server = await serve();
    const f = withAccessHeaders(fetch, noHeaders, identity(server.origin, { cert: pki.file("stranger.pem"), key: pki.file("stranger.key") }));
    const err = await failure(() => get(f, `${server.origin}/`));
    expect(err).toBeInstanceOf(ClientCertError);
    expect(err.message).toContain(server.origin);
    expect(err.message).toContain("rejected");
    expect(err.message).toContain("cast server cert show");
    expect(err.message).toContain(`cast server cert set --server ${server.origin}`);
  });

  test("an expired certificate is called expired in the message", async () => {
    const server = await serve();
    const real = Date.now;
    const farFuture = () => real() + 30 * 24 * 3600 * 1000;
    const source = clientCertSource(() => new Map([[server.origin, { cert: pki.file("stranger.pem"), key: pki.file("stranger.key") } as ClientCertEntry]]), farFuture);
    const f = withAccessHeaders(fetch, noHeaders, source);
    const err = await failure(() => get(f, `${server.origin}/`));
    expect(err.message).toMatch(/It expired on \d{4}-\d{2}-\d{2}\./);
  });

  test("the identity belongs to its origin: another origin on the same machine gets none", async () => {
    const stored = await serve(false);
    const other = await serve(false);
    const f = withAccessHeaders(fetch, noHeaders, identity(stored.origin, rsaPem()));
    await (await get(f, `${stored.origin}/`)).text();
    await (await get(f, `${other.origin}/`)).text();
    expect(stored.seen).toEqual(["fixture-rsa-client"]);
    expect(other.seen).toEqual([""]);
  });

  test("a redirect to another origin is followed without the certificate", async () => {
    const target = await serve(false);
    const server = await serve(false);
    server.redirectTo(`${target.origin}/landed`);
    const f = withAccessHeaders(fetch, noHeaders, identity(server.origin, rsaPem()));
    const res = await get(f, `${server.origin}/redirect`);
    expect(await res.text()).toBe("ok");
    expect(res.url).toContain(target.origin);
    expect(server.seen).toEqual(["fixture-rsa-client"]);
    expect(target.seen).toEqual([""]);
  });

  test("a certificate the caller's own tls options already carry is left alone", async () => {
    const server = await serve(false);
    const f = withAccessHeaders(fetch, noHeaders, identity(server.origin, rsaPem()));
    await (await f(`${server.origin}/`, { tls: { ca: pki.read("ca.pem"), cert: pki.read("ec.pem"), key: pki.read("ec.key") } } as RequestInit)).text();
    expect(server.seen).toEqual(["fixture-ec-client"]);
  });

  test("a certificate file that went away fails with the server, the file and the setting, not the key", async () => {
    const server = await serve();
    const f = withAccessHeaders(fetch, noHeaders, identity(server.origin, { cert: pki.file("missing.pem"), key: pki.file("rsa.key") }));
    const err = await failure(() => get(f, `${server.origin}/`));
    expect(err).toBeInstanceOf(ClientCertError);
    expect(err.message).toContain(server.origin);
    expect(err.message).toContain(pki.file("missing.pem"));
    expect(err.message).toContain("cast server cert set");
    expect(server.seen).toEqual([]);
  });

  test("a wrong passphrase or a key from another certificate is said so, and no error carries the passphrase or the key", async () => {
    const key = pki.read("rsa.key").toString("utf-8");
    const body = key.split("\n")[1]!;
    const wrong = ["wrong", "passphrase", "value"].join("-");
    const origin = "https://x.example";
    const cases: ClientCertEntry[] = [
      { p12: pki.file("rsa.p12"), passphrase: wrong },
      { cert: pki.file("rsa.pem"), key: pki.file("rsa-enc.key"), passphrase: wrong },
      { cert: pki.file("rsa.pem"), key: pki.file("rsa-enc.key") },
      { cert: pki.file("rsa.pem"), key: pki.file("ec.key") },
    ];
    const wanted = [/passphrase is wrong/, /not opened by the passphrase/, /encrypted and no passphrase/, /does not belong to its certificate/];
    cases.forEach((entry, i) => {
      const source = identity(origin, entry);
      let thrown: unknown;
      try {
        source.tlsFor(`${origin}/`);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ClientCertError);
      const text = String((thrown as Error).message);
      expect(text).toMatch(wanted[i]!);
      expect(text).toContain(origin);
      for (const secret of [wrong, FIXTURE_PASSPHRASE, body, "PRIVATE KEY"]) expect(text).not.toContain(secret);
    });
  });

  describe("the Convex socket", () => {
    /** The runtime's WebSocket that also trusts the fixture CA (the wrapper under test sits on top of it, as it sits on the real one). */
    const Trusting = () => {
      const ca = pki.read("ca.pem");
      const Native = WebSocket as unknown as new (u: string, o?: unknown) => WebSocket;
      return class extends Native {
        constructor(url: string, options?: unknown) {
          const o = typeof options === "string" || Array.isArray(options) ? { protocols: options } : ((options as { tls?: object }) ?? {});
          super(url, { ...o, tls: { ca, ...(o as { tls?: object }).tls } });
        }
      } as unknown as typeof WebSocket;
    };
    const connect = (Socket: typeof WebSocket, url: string) =>
      new Promise<{ opened: boolean; message?: string }>((resolve) => {
        const ws = new Socket(url);
        ws.onmessage = (m) => (ws.close(), resolve({ opened: true, message: String(m.data) }));
        ws.onerror = () => resolve({ opened: false });
        setTimeout(() => resolve({ opened: false }), 5000);
      });
    const wss = (origin: string) => `${origin.replace("https", "wss")}/`;

    test("a wss connection to the stored origin presents the certificate", async () => {
      const server = await serve();
      const Socket = headerWebSocket(Trusting(), noHeaders, identity(server.origin, rsaPem()));
      expect(await connect(Socket, wss(server.origin))).toEqual({ opened: true, message: "hello" });
      expect(server.seen).toEqual(["fixture-rsa-client"]);
    });

    test("a .p12 identity works for the socket too", async () => {
      const server = await serve();
      const Socket = headerWebSocket(Trusting(), noHeaders, identity(server.origin, { p12: pki.file("ec.p12"), passphrase: FIXTURE_PASSPHRASE }));
      expect(await connect(Socket, wss(server.origin))).toEqual({ opened: true, message: "hello" });
      expect(server.seen).toEqual(["fixture-ec-client"]);
    });

    test("another origin's socket gets no certificate", async () => {
      const server = await serve(false);
      const Socket = headerWebSocket(Trusting(), noHeaders, identity("https://elsewhere.example", rsaPem()));
      expect(await connect(Socket, wss(server.origin))).toEqual({ opened: true, message: "hello" });
      expect(server.seen).toEqual([""]);
    });

    test("a certificate the server's CA did not sign: the socket's bare 'Connection ended' is said as a likely rejection, naming the server and the setting, once", async () => {
      const server = await serve();
      const err = spyOn(console, "error").mockImplementation(() => {});
      try {
        const stranger: ClientCertEntry = { cert: pki.file("stranger.pem"), key: pki.file("stranger.key") };
        const Socket = headerWebSocket(Trusting(), noHeaders, identity(server.origin, stranger));
        expect((await connect(Socket, wss(server.origin))).opened).toBe(false);
        expect((await connect(Socket, wss(server.origin))).opened).toBe(false);
        const said = err.mock.calls.map((c) => String(c[0]));
        expect(said.length).toBe(1);
        expect(said[0]).toContain(server.origin);
        expect(said[0]).toContain("rejected");
        expect(said[0]).toContain("cast server cert show");
        expect(said[0]).toContain(`cast server cert set --server ${server.origin}`);
      } finally {
        err.mockRestore();
      }
    });

    test("without a certificate the socket says once, naming the server, which setting to make", async () => {
      const server = await serve();
      const err = spyOn(console, "error").mockImplementation(() => {});
      try {
        const Socket = headerWebSocket(Trusting(), noHeaders, identity("https://elsewhere.example", rsaPem(), [server.origin]));
        expect((await connect(Socket, wss(server.origin))).opened).toBe(false);
        expect((await connect(Socket, wss(server.origin))).opened).toBe(false);
        const said = err.mock.calls.map((c) => String(c[0]));
        expect(said.length).toBe(1);
        expect(said[0]).toContain(server.origin);
        expect(said[0]).toContain("cast server cert set");
      } finally {
        err.mockRestore();
      }
    });
  });
});
