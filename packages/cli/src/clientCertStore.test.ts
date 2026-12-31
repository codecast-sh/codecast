import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ClientCertError, clientCertSource, fileClientCertSource, loadIdentity } from "./clientCertNet.js";
import { CLIENT_CERTS_FILE, parseClientCerts, serializeClientCerts } from "./clientCertStore.js";
import { type Pki, hasOpenssl, makePki } from "./test-helpers/tlsFixture.js";

describe("the client certificate file", () => {
  test("round trips, with origins sorted so two writes of one set are the same bytes", () => {
    const a = new Map([["https://b.example", { p12: "/k/b.p12" }], ["https://a.example", { cert: "/k/a.pem", key: "/k/a.key", passphrase: "x" }]] as const);
    const text = serializeClientCerts(a);
    expect(text.indexOf("https://a.example")).toBeLessThan(text.indexOf("https://b.example"));
    expect(parseClientCerts(text)).toEqual(new Map(a));
    expect(serializeClientCerts(parseClientCerts(text))).toBe(text);
  });

  test("an origin is read the way originOf writes it, and only https can carry a certificate", () => {
    const text = JSON.stringify({ version: 1, servers: {
      "HTTPS://Convex.Example.com:443/path": { p12: "/k/a.p12" },
      "http://plain.example.com": { p12: "/k/b.p12" },
      "not a url": { p12: "/k/c.p12" },
    } });
    expect([...parseClientCerts(text).keys()]).toEqual(["https://convex.example.com"]);
  });

  test("a row that is not a whole identity is dropped", () => {
    const rows = { a: { cert: "/c" }, b: { key: "/k" }, c: { p12: "/p", cert: "/c", key: "/k" }, d: { p12: "" }, e: "x", f: null, g: { p12: "/p", passphrase: 5 } };
    const servers = Object.fromEntries(Object.entries(rows).map(([k, v]) => [`https://${k}.example`, v]));
    expect([...parseClientCerts(JSON.stringify({ servers })).keys()]).toEqual(["https://g.example"]);
    expect(parseClientCerts(JSON.stringify({ servers })).get("https://g.example")).toEqual({ p12: "/p" });
  });

  test("a missing, empty or malformed file is empty, never an error", () => {
    for (const text of ["", "{", "null", "[]", '{"servers":[]}', '{"servers":"x"}']) expect(parseClientCerts(text).size).toBe(0);
  });
});

describe.skipIf(!hasOpenssl)("reading an identity", () => {
  let pki: Pki;
  let dir: string;
  beforeAll(() => {
    pki = makePki();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-cert-store-"));
  });
  afterAll(() => {
    pki.remove();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a certificate renewed in place is picked up without a restart, and a file that went away fails", () => {
    const certs = path.join(dir, CLIENT_CERTS_FILE);
    const cert = path.join(dir, "id.pem");
    const key = path.join(dir, "id.key");
    fs.copyFileSync(pki.file("rsa.pem"), cert);
    fs.copyFileSync(pki.file("rsa.key"), key);
    fs.writeFileSync(certs, serializeClientCerts(new Map([["https://s.example", { cert, key }]])));
    let now = 10_000;
    const source = fileClientCertSource(certs, () => now);
    const url = "https://s.example/x";
    expect(source.tlsFor(url)?.cert).toContain("BEGIN CERTIFICATE");
    const first = source.tlsFor(url)!.cert;

    fs.copyFileSync(pki.file("ec.pem"), cert);
    fs.copyFileSync(pki.file("ec.key"), key);
    expect(source.tlsFor(url)!.cert).toBe(first); // within a second of the last look
    now += 1000;
    expect(source.tlsFor(url)!.cert).not.toBe(first);

    fs.rmSync(cert);
    now += 1000;
    expect(() => source.tlsFor(url)).toThrow(ClientCertError);
    expect(source.tlsFor("https://elsewhere.example/x")).toBeNull();

    fs.rmSync(certs);
    now += 1000;
    expect(source.tlsFor(url)).toBeNull();
  });

  test("a scheme, host or port that differs is another origin, and wss is https", () => {
    const source = clientCertSource(() => new Map([["https://s.example:8443", { cert: pki.file("rsa.pem"), key: pki.file("rsa.key") }]]));
    expect(source.tlsFor("https://s.example:8443/x")).not.toBeNull();
    expect(source.tlsFor("wss://s.example:8443/api/1.0/sync")).not.toBeNull();
    for (const other of ["https://s.example/x", "https://s.example:8444/x", "http://s.example:8443/x", "https://t.example:8443/x", "https://s.example:8443.evil.example/x"]) expect(source.tlsFor(other)).toBeNull();
  });

  test("an identity reports its subject and expiry without exposing the key in any error", () => {
    const id = loadIdentity({ cert: pki.file("rsa.pem"), key: pki.file("rsa.key") }, "https://s.example");
    expect(id.subject).toBe("CN=fixture-rsa-client");
    expect(id.notAfter.getTime()).toBeGreaterThan(Date.now());
    expect(() => loadIdentity({ cert: pki.file("ca.key"), key: pki.file("rsa.key") }, "https://s.example")).toThrow(/is not a PEM certificate/);
    expect(() => loadIdentity({ cert: pki.file("rsa.pem"), key: pki.file("rsa.pem") }, "https://s.example")).toThrow(/is not a readable private key/);
  });

  test("a wrong passphrase is always named, also one that decrypts the key to garbage that ends like a key", () => {
    const pem = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "sec1", format: "pem", cipher: "aes-256-cbc", passphrase: "right" }) as string;
    const garbles = (passphrase: string) => {
      try { createPrivateKey({ key: pem, passphrase }); return false; } catch (e) { return (e as { code?: string }).code !== "ERR_OSSL_BAD_DECRYPT"; }
    };
    // About one wrong passphrase in 260 does.
    const wrong = Array.from({ length: 8000 }, (_, i) => `wrong-${i}`).find(garbles)!;
    expect(wrong).toBeDefined();
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "client-key-")), "enc.key");
    fs.writeFileSync(file, pem);
    try {
      expect(() => loadIdentity({ cert: pki.file("rsa.pem"), key: file, passphrase: wrong }, "https://s.example")).toThrow(/not opened by the passphrase/);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });
});
