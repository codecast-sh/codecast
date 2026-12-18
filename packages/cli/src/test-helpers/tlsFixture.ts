/**
 * A throwaway PKI and mTLS servers for client certificate tests. Every key and
 * certificate is made with openssl into a fresh temp directory at run time and
 * removed with it: no key material is committed.
 */
import { execFileSync } from "../proc.js";
import * as fs from "node:fs";
import * as http from "node:http";
import * as tls from "node:tls";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocketServer } from "ws";

export const hasOpenssl = (() => {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const openssl = (cwd: string, args: string[]) => execFileSync("openssl", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });

/** A passphrase for the fixtures' .p12 files and encrypted key. Obviously fake, and built at run time. */
export const FIXTURE_PASSPHRASE = ["p12", Buffer.from("fixture-pass").toString("hex")].join("-");

export interface Pki {
  dir: string;
  file: (name: string) => string;
  read: (name: string) => Buffer;
  remove: () => void;
}

/**
 * ca.pem; server.pem/server.key for localhost and 127.0.0.1; rsa.pem/rsa.key
 * (and rsa-enc.key, the same key encrypted), ec.pem/ec.key, rsa.p12, rsa-legacy.p12 and
 * ec.p12 (all with FIXTURE_PASSPHRASE) signed by that CA; stranger.pem/stranger.key signed by another one.
 */
export function makePki(): Pki {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-pki-"));
  const run = (args: string[]) => openssl(dir, args);
  const ca = (name: string, cn: string) => {
    run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.pem`, "-days", "2", "-subj", `/CN=${cn}`]);
  };
  const leaf = (name: string, signer: string, cn: string, keyArgs: string[], ext?: string) => {
    if (keyArgs[0] === "ec") {
      run(["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${name}.key`]);
      run(["req", "-new", "-key", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${cn}`]);
    } else {
      run(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${cn}`]);
    }
    const signArgs = ["x509", "-req", "-in", `${name}.csr`, "-CA", `${signer}.pem`, "-CAkey", `${signer}.key`, "-CAcreateserial", "-out", `${name}.pem`, "-days", "2"];
    if (ext) {
      fs.writeFileSync(path.join(dir, `${name}.ext`), ext);
      signArgs.push("-extfile", `${name}.ext`);
    }
    run(signArgs);
  };
  ca("ca", "fixture-ca");
  ca("other-ca", "fixture-other-ca");
  leaf("server", "ca", "localhost", ["rsa"], "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
  leaf("rsa", "ca", "fixture-rsa-client", ["rsa"]);
  leaf("ec", "ca", "fixture-ec-client", ["ec"]);
  leaf("stranger", "other-ca", "fixture-stranger", ["rsa"]);
  run(["pkey", "-in", "rsa.key", "-aes256", "-passout", `pass:${FIXTURE_PASSPHRASE}`, "-out", "rsa-enc.key"]);
  const p12 = (out: string, name: string, extra: string[] = []) =>
    run(["pkcs12", "-export", ...extra, "-inkey", `${name}.key`, "-in", `${name}.pem`, "-certfile", "ca.pem", "-out", out, "-passout", `pass:${FIXTURE_PASSPHRASE}`]);
  p12("rsa.p12", "rsa");
  p12("ec.p12", "ec");
  try {
    p12("rsa-legacy.p12", "rsa", ["-legacy"]);
  } catch {
    // An openssl without -legacy (1.x) writes the old form by default.
    p12("rsa-legacy.p12", "rsa");
  }
  return { dir, file: (n) => path.join(dir, n), read: (n) => fs.readFileSync(path.join(dir, n)), remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export interface MtlsServer {
  origin: string;
  /** The subject CN of the client certificate each request or socket presented, "" for none. */
  seen: string[];
  /** Answer GET /redirect with a redirect to `to`. */
  redirectTo: (to: string) => void;
  close: () => Promise<void>;
}

/**
 * An https server (and wss on the same port) that asks every client for a
 * certificate. With `require` it ends the handshake of a client that has none
 * or whose certificate the fixture CA did not sign (what a TLS terminator such
 * as Caddy or envoy does); without it the client is let in and `seen` records
 * what it sent. With `page` it behaves like nginx `ssl_verify_client on`
 * instead: the handshake completes, and a client with no certificate or one the
 * fixture CA did not sign gets HTTP 400 and an HTML page ("No required SSL
 * certificate was sent", or "The SSL certificate error"), which `seen` does not record.
 */
export async function mtlsServer(pki: Pki, opts: { require: boolean; page?: boolean }): Promise<MtlsServer> {
  const seen: string[] = [];
  let redirect = "";
  const cnOf = (socket: unknown): string => {
    const cert = (socket as { getPeerCertificate?: () => { subject?: { CN?: string } } }).getPeerCertificate?.();
    return cert?.subject?.CN ?? "";
  };
  // The TLS server hands each connection to an http server by hand: bun's own https server does not expose the peer certificate.
  const web = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
    const peer = req.socket as unknown as { __cn: string; __authorized: boolean };
    if (opts.page && !peer.__authorized) {
      const title = peer.__cn ? "400 The SSL certificate error" : "400 No required SSL certificate was sent";
      return void res.writeHead(400, { "content-type": "text/html" }).end(`<html><head><title>${title}</title></head><body><center><h1>400 Bad Request</h1></center><center>${title.slice(4)}</center><hr><center>nginx</center></body></html>`);
    }
    seen.push(peer.__cn);
    if (req.url === "/redirect" && redirect) return void res.writeHead(302, { location: redirect }).end();
    res.end("ok");
  });
  const wss = new WebSocketServer({ server: web });
  wss.on("connection", (ws, req) => {
    seen.push((req.socket as unknown as { __cn: string }).__cn);
    ws.send("hello");
  });
  const server = tls.createServer({ cert: pki.read("server.pem"), key: pki.read("server.key"), ca: pki.read("ca.pem"), requestCert: true, rejectUnauthorized: opts.require && !opts.page }, (socket) => {
    (socket as unknown as { __cn: string }).__cn = cnOf(socket);
    (socket as unknown as { __authorized: boolean }).__authorized = (socket as tls.TLSSocket).authorized;
    web.emit("connection", socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `https://localhost:${(server.address() as AddressInfo).port}`,
    seen,
    redirectTo: (to) => void (redirect = to),
    close: () =>
      new Promise<void>((resolve) => {
        wss.close();
        web.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
