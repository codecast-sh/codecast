import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isAuthError } from "./syncRefusals.js";
import { ClientCertError, FIX_PREFIX, clientCertSource } from "./clientCertNet.js";
import type { ClientCertEntry } from "./clientCertStore.js";
import { CLIENT_CERT_FIX_COMMAND, classifyRetryError } from "./retryQueue.js";

const ORIGIN = "https://convex.example.com";
const entry: ClientCertEntry = { cert: "/nowhere/client.pem", key: "/nowhere/client.key" };
const withEntry = () => clientCertSource(() => new Map([[ORIGIN, entry]]));

/** What the runtime throws, as bun 1.4 words it (measured against a local server that resets the connection). */
const runtimeError = (code: string, message: string) => Object.assign(new Error(message), { code });
const RESET = runtimeError("ECONNRESET", "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()");
const NOT_OPENED = runtimeError("FailedToOpenSocket", "Unable to connect. Is the computer able to access the url?");
const PROTO = runtimeError("EPROTO", "TLS handshake failed: SSL alert certificate required");

describe("an error explained as a client certificate matter keeps what the runtime said", () => {
  test("a reset and a socket that did not open keep the runtime's code and message, and classify as the unwrapped error does", () => {
    for (const err of [RESET, NOT_OPENED]) {
      const said = withEntry().explain(`${ORIGIN}/api`, err)!;
      expect(said).toBeInstanceOf(ClientCertError);
      expect(said.code).toBe((err as Error & { code: string }).code);
      expect(said.cause).toBe(err);
      expect(said.message.startsWith(err.message)).toBe(true);
      expect(said.message).toContain("cast server cert show");
      // The daemon's retry queue holds the text: the same class as before, so a flaky link holds the operation instead of dropping it.
      expect(classifyRetryError(err.message)).toBe("network");
      expect(classifyRetryError(said.message)).toBe("network");
    }
  });

  test("only a TLS alert is worded as a server that may have turned the certificate down", () => {
    const said = withEntry().explain(`${ORIGIN}/`, PROTO)!;
    expect(said.code).toBe("EPROTO");
    expect(said.message).toContain("the server may have rejected it");
    expect(said.message).toContain(PROTO.message);
    const reset = withEntry().explain(`${ORIGIN}/`, RESET)!;
    expect(reset.message).not.toContain("may have rejected");
  });

  test("an error that names no code of its own is ECLIENTCERT", () => {
    expect(new ClientCertError("x").code).toBe("ECLIENTCERT");
    expect(new ClientCertError("x", { cause: new Error("no code") }).code).toBe("ECLIENTCERT");
    expect(new ClientCertError("x").name).toBe("ClientCertError");
  });

  test("the hint to set a certificate is given for the servers the CLI knows, never for any other https host", () => {
    const none = clientCertSource(() => new Map());
    expect(none.explain("https://api.github.com/x", PROTO)).toBeNull();
    const known = clientCertSource(() => new Map(), Date.now, () => [`${ORIGIN}/convex`]);
    expect(known.explain(`${ORIGIN}/x`, PROTO)?.message).toContain(`cast server cert set --server ${ORIGIN} --cert <file> --key <file>`);
    expect(known.explain("https://api.github.com/x", PROTO)).toBeNull();
    // A different port is a different server.
    expect(known.explain(`${ORIGIN}:8443/x`, PROTO)).toBeNull();
  });
});

describe("a certificate that cannot be opened is held for the person to fix, never dropped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-cert-net-"));
  test("every way of failing to open one is a ClientCertError the retry queue holds", () => {
    const half = path.join(dir, "half.pem");
    fs.writeFileSync(half, "-----BEGIN CERTIFICATE-----\nnot finished");
    const cases: ClientCertEntry[] = [entry, { cert: half, key: half }, { p12: path.join(dir, "gone.p12"), passphrase: "x" }];
    for (const c of cases) {
      let thrown: unknown;
      try {
        clientCertSource(() => new Map([[ORIGIN, c]])).tlsFor(`${ORIGIN}/`);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ClientCertError);
      const text = (thrown as Error).message;
      expect(text).toContain(FIX_PREFIX);
      // Held without bound while the file is fixed: a drop (retry class, 15 tries) would lose the operation.
      expect(classifyRetryError(text)).toBe("network");
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("the retry queue, the auth classifier and the error name the same command", () => {
    expect(CLIENT_CERT_FIX_COMMAND).toBe(FIX_PREFIX);
    // syncRefusals.ts repeats it as text, so a rename here that missed it fails here: a certificate error is not an auth refusal.
    expect(isAuthError(new Error(`The server at https://auth.corp may have rejected it, it expired. ${FIX_PREFIX} https://auth.corp`))).toBe(false);
  });

  test("an ordinary failure is still the ordinary class", () => {
    expect(classifyRetryError("Server rejected the batch")).toBe("retry");
    expect(classifyRetryError("Server rejected the batch")).not.toBe("network");
  });
});

describe("the page nginx answers a missing or unaccepted client certificate with", () => {
  const page = (body: string, init: ResponseInit = { status: 400, headers: { "content-type": "text/html" } }) => new Response(body, init);
  const NGINX_MISSING = "<html><head><title>400 No required SSL certificate was sent</title></head><body>nginx</body></html>";
  const NGINX_BAD = "<html><head><title>400 The SSL certificate error</title></head><body>nginx</body></html>";

  test("is recognised for an origin with a certificate or a known one, naming the server and the setting", async () => {
    for (const body of [NGINX_MISSING, NGINX_BAD]) {
      const withCert = await withEntry().rejected(`${ORIGIN}/`, page(body));
      expect(withCert).toBeInstanceOf(ClientCertError);
      expect(withCert!.message).toContain(ORIGIN);
      expect(withCert!.message).toContain("cast server cert show");
      expect(withCert!.message).toContain(`cast server cert set --server ${ORIGIN}`);
      const known = await clientCertSource(() => new Map(), Date.now, () => [ORIGIN]).rejected(`${ORIGIN}/`, page(body));
      expect(known!.message).toContain(`cast server cert set --server ${ORIGIN} --cert <file> --key <file>`);
    }
  });

  test("the caller's own body is left whole, and only an HTML 400 is read at all", async () => {
    const res = page(NGINX_MISSING);
    expect(await withEntry().rejected(`${ORIGIN}/`, res)).not.toBeNull();
    expect(await res.text()).toBe(NGINX_MISSING);

    const json = new Response(NGINX_MISSING, { status: 400, headers: { "content-type": "application/json" } });
    const cloned = spyOn(json, "clone");
    expect(await withEntry().rejected(`${ORIGIN}/`, json)).toBeNull();
    expect(cloned).not.toHaveBeenCalled();
    expect(await withEntry().rejected(`${ORIGIN}/`, page(NGINX_MISSING, { status: 403, headers: { "content-type": "text/html" } }))).toBeNull();
    expect(await withEntry().rejected(`${ORIGIN}/`, page("<html>a form was invalid</html>"))).toBeNull();
  });

  test("a host the CLI does not know is never read, and the read is bounded", async () => {
    expect(await clientCertSource(() => new Map()).rejected(`${ORIGIN}/`, page(NGINX_MISSING))).toBeNull();
    expect(await withEntry().rejected("https://other.example.com/", page(NGINX_MISSING))).toBeNull();
    // The string past the first 8 KiB is not looked for: a 10 MB page is not read to its end.
    let pulled = 0;
    const big = new Response(new ReadableStream({ pull(c) { pulled += 64 * 1024; c.enqueue(new Uint8Array(64 * 1024).fill(32)); if (pulled > 4 * 1024 * 1024) c.close(); } }), { status: 400, headers: { "content-type": "text/html" } });
    expect(await withEntry().rejected(`${ORIGIN}/`, big)).toBeNull();
    expect(pulled).toBeLessThan(1024 * 1024);
  });

  test("a body that is slow to arrive is not the page: the read gives up after its deadline, and the caller still gets the whole body", async () => {
    // Headers at once, then the first bytes, then the proxy's own words only after the deadline (a slow small body, not a big one).
    const stream = () => new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder();
        c.enqueue(enc.encode("<html><head><title>400 "));
        setTimeout(() => { c.enqueue(enc.encode("No required SSL certificate was sent</title></head></html>")); c.close(); }, 700);
      },
    });
    const slow = new Response(stream(), { status: 400, headers: { "content-type": "text/html" } });
    const source = clientCertSource(() => new Map([[ORIGIN, entry]]), Date.now, () => [], { sniffMs: 100 });
    const started = performance.now();
    expect(await source.rejected(`${ORIGIN}/`, slow)).toBeNull();
    expect(performance.now() - started).toBeLessThan(600);
    // The response is handed back as it is: its body is read to the end by the caller, later.
    expect(await slow.text()).toBe("<html><head><title>400 No required SSL certificate was sent</title></head></html>");
    // Within the deadline the same page is still recognised.
    const quick = new Response("<html>400 No required SSL certificate was sent</html>", { status: 400, headers: { "content-type": "text/html" } });
    expect(await source.rejected(`${ORIGIN}/`, quick)).toBeInstanceOf(ClientCertError);
  });
});
