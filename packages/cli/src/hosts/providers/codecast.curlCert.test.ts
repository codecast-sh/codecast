import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installAccessHeaders } from "../../accessHeadersNet.js";
import { CLIENT_CERTS_FILE, serializeClientCerts } from "../../clientCertStore.js";
import { curlCertLines, curlPost } from "./codecast.js";

// Fake values, built at run time: no real passphrase shape lives in the source.
const PASSPHRASE = ["p12", Buffer.from("curl-pass-0123456789").toString("hex")].join("-");
const TOKEN = ["token", Buffer.from("sign-in-0123456789").toString("hex")].join("-");
const SERVER = "https://convex.example.com";

// A curl stand-in that records its argv and its stdin, then answers the way `-w` asks for.
const FAKE_CURL = `#!/bin/sh
out="$FAKE_CURL_OUT"
printf '%s\\n' "$@" > "$out/argv"
cat > "$out/stdin"
printf '{"ok":true}\\n200'
`;

describe("curl config for a client certificate", () => {
  test("a PEM pair is two file paths, and its key passphrase is a pass line", () => {
    expect(curlCertLines({ cert: "/c/id.pem", key: "/c/id.key" })).toEqual([`cert = "/c/id.pem"`, `key = "/c/id.key"`]);
    expect(curlCertLines({ cert: "/c/id.pem", key: "/c/id.key", passphrase: 'a"b' })).toEqual([`cert = "/c/id.pem"`, `key = "/c/id.key"`, `pass = "a\\"b"`]);
  });

  test("a .p12 is one file with its passphrase after a colon, and a colon in the path is escaped", () => {
    expect(curlCertLines({ p12: "/c/id.p12", passphrase: "pw" })).toEqual([`cert = "/c/id.p12:pw"`, `cert-type = "P12"`]);
    expect(curlCertLines({ p12: "/c:d/id.p12" })).toEqual([`cert = "/c\\\\:d/id.p12:"`, `cert-type = "P12"`]);
  });

  test("a PEM certificate's path escapes a colon too, because curl reads every cert value as file[:password]", () => {
    expect(curlCertLines({ cert: "/c:d/id.pem", key: "/c:d/id.key" })).toEqual([`cert = "/c\\\\:d/id.pem"`, `key = "/c:d/id.key"`]);
  });

  test("nothing set is no lines", () => {
    expect(curlCertLines(null)).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("curlPost behind a client certificate", () => {
  let dir: string;
  let out: string;
  let oldEnv: Record<string, string | undefined>;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-curl-cert-"));
    const bin = path.join(dir, "bin");
    out = path.join(dir, "out");
    for (const d of [bin, out]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(bin, "curl"), FAKE_CURL, { mode: 0o755 });
    oldEnv = { PATH: process.env.PATH };
    process.env.PATH = `${bin}:${process.env.PATH}`;
    process.env.FAKE_CURL_OUT = out;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(oldEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    delete process.env.FAKE_CURL_OUT;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const read = (name: string) => fs.readFileSync(path.join(out, name), "utf-8");
  const request = JSON.stringify({ api_token: TOKEN, op: "describe" });

  test("the certificate's files and passphrase reach curl on stdin, never in argv, and only for the stored origin", () => {
    const entry = { p12: "/keys/id.p12", passphrase: PASSPHRASE };
    const lookup = (url: string) => (url.startsWith(`${SERVER}/`) ? entry : null);
    curlPost(`${SERVER}/cli/cast/env-machine`, request, undefined, lookup);
    expect(read("argv")).not.toContain(PASSPHRASE);
    expect(read("argv")).not.toContain("/keys/id.p12");
    expect(read("stdin")).toContain(`cert = "/keys/id.p12:${PASSPHRASE}"`);
    expect(read("stdin")).toContain(`cert-type = "P12"`);
    curlPost("https://other.example.com/x", request, undefined, lookup);
    expect(read("stdin")).not.toContain("cert =");
    expect(read("stdin")).not.toContain(PASSPHRASE);
  });

  test("the process-wide install is what the provider reads when nothing is passed", () => {
    fs.writeFileSync(path.join(dir, CLIENT_CERTS_FILE), serializeClientCerts(new Map([[SERVER, { cert: "/keys/id.pem", key: "/keys/id.key" }]])), { mode: 0o600 });
    const { fetch: realFetch, WebSocket: realSocket } = globalThis;
    try {
      expect(installAccessHeaders({ configDir: dir })).toBe(true);
      curlPost(`${SERVER}/x`, "{}");
      expect(read("stdin")).toContain(`cert = "/keys/id.pem"`);
      expect(read("stdin")).toContain(`key = "/keys/id.key"`);
    } finally {
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realSocket;
      delete (globalThis as any)[Symbol.for("codecast.accessHeaders.lookup")];
      delete (globalThis as any)[Symbol.for("codecast.clientCert.lookup")];
    }
  });
});
