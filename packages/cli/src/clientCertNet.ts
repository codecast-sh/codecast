// What the CLI and the daemon need to present a client certificate: the stored
// identity for a URL's exact origin, opened into the PEM that Bun's fetch and
// WebSocket take, and the words for a handshake that fails over it.
// accessHeadersNet.ts calls it from the one process-wide wrapper, so no call
// site has to know about certificates.
//
// The rules, each held by clientCertStore.test.ts, clientCertNet.test.ts and clientCert.e2e.test.ts:
//  - An identity is used for a request only when its origin (scheme, host,
//    port; wss counts as https) is exactly the origin it is stored for.
//  - A failure to open it (a file gone, a wrong passphrase, a key that is not
//    the certificate's) says which server and which setting, never what is in
//    a file. A key, a passphrase and a decrypted .p12 are never logged, thrown
//    or returned in text: nothing here prints, and a message holds origins,
//    file paths and dates only.
//  - A TLS failure to a server that wants a certificate is said as that, naming
//    the server and the command that fixes it, instead of the runtime's bare
//    "TLS handshake failed". The runtime's own code and message stay on the
//    error (a dropped connection is still a dropped connection to everything
//    that classifies errors), and the "no certificate" hint is given only for
//    the servers the CLI knows (the configured one and those with access
//    headers), never for any https host it reaches.
//  - A proxy that ends the handshake only after it (nginx ssl_verify_client
//    on answers 400 with an HTML page) is recognised by that page.
//
// A leaf, like clientCertStore.ts (bench/bootGraph.guard.test.ts): node
// builtins and the store. The .p12 reader and its dependency are required only
// when an identity is a .p12.

import * as fs from "node:fs";
import { X509Certificate, createPrivateKey } from "node:crypto";
import { originOf } from "@codecast/shared/contracts/accessHeaders";
import { type ClientCertEntry, type ClientCertsByOrigin, isCertOrigin, parseClientCerts } from "./clientCertStore.js";

/**
 * A refusal whose message is safe to print: it names a server and a setting and holds no secret.
 * `code` is the runtime's own when the error wraps one (ECONNRESET, EPROTO), so
 * a caller that looks at the code still sees what it always saw; ECLIENTCERT otherwise.
 */
export class ClientCertError extends Error {
  readonly code: string;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ClientCertError";
    const runtime = (options?.cause as { code?: unknown } | null | undefined)?.code;
    this.code = typeof runtime === "string" && runtime ? runtime : "ECLIENTCERT";
  }
}

/**
 * The command every ClientCertError names. Code that holds only an error's text
 * (the daemon's retry queue, syncRefusals.ts' isAuthError) recognises one by it
 * and cannot import this file (the daemon's static graph, the boot graph), so
 * each repeats the string and clientCertNet.test.ts holds them equal.
 */
export const FIX_PREFIX = "cast server cert set --server";

/** The TLS options a request to the origin takes. */
export interface ClientTls {
  cert: string;
  key: string;
  passphrase?: string;
}

export interface ClientIdentity {
  tls: ClientTls;
  notAfter: Date;
  subject: string;
}

const RECHECK_MS = 1000;

const fixCommand = (origin: string) => `${FIX_PREFIX} ${origin}`;

function readFile(file: string, origin: string, what: string): Buffer {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    throw new ClientCertError(`The ${what} file ${file} for ${origin} can't be read (${(err as NodeJS.ErrnoException)?.code ?? "error"}). Set it again with: ${fixCommand(origin)}`);
  }
}

/** The identity `entry` points at, opened and checked. Throws a ClientCertError. */
export function loadIdentity(entry: ClientCertEntry, origin: string): ClientIdentity {
  const fix = `Set it again with: ${fixCommand(origin)}`;
  let certPem: string;
  let keyPem: string;
  let passphrase: string | undefined;
  if ("p12" in entry) {
    const bytes = readFile(entry.p12, origin, "client certificate (.p12)");
    try {
      const opened = (require("./clientCertP12.js") as typeof import("./clientCertP12.js")).openPkcs12(bytes, entry.passphrase);
      certPem = opened.cert;
      keyPem = opened.key;
    } catch (err) {
      throw new ClientCertError(`The client certificate ${entry.p12} for ${origin}: ${(err as Error).message}. ${fix}`);
    }
  } else {
    certPem = readFile(entry.cert, origin, "client certificate").toString("utf-8");
    keyPem = readFile(entry.key, origin, "client key").toString("utf-8");
    passphrase = entry.passphrase;
  }
  let x509: X509Certificate;
  try {
    x509 = new X509Certificate(certPem);
  } catch {
    throw new ClientCertError(`The client certificate for ${origin} is not a PEM certificate. ${fix}`);
  }
  try {
    if (!x509.checkPrivateKey(createPrivateKey({ key: keyPem, ...(passphrase !== undefined ? { passphrase } : {}) }))) {
      throw new ClientCertError(`The client key for ${origin} does not belong to its certificate. ${fix}`);
    }
  } catch (err) {
    if (err instanceof ClientCertError) throw err;
    const code = (err as { code?: string })?.code;
    // A wrong passphrase now and then decrypts to bytes that end like a key's, and then fails as an unreadable key.
    const why = code === "ERR_MISSING_PASSPHRASE" ? "is encrypted and no passphrase is set" : code === "ERR_OSSL_BAD_DECRYPT" || /decrypt/i.test(String((err as Error)?.message)) || (passphrase !== undefined && /ENCRYPTED/.test(keyPem)) ? "is not opened by the passphrase that is set" : "is not a readable private key";
    throw new ClientCertError(`The client key for ${origin} ${why}. ${fix}`);
  }
  return { tls: { cert: certPem, key: keyPem, ...(passphrase !== undefined ? { passphrase } : {}) }, notAfter: new Date(x509.validTo), subject: x509.subject.replace(/\n/g, ", ") };
}

function files(entry: ClientCertEntry): string[] {
  return "p12" in entry ? [entry.p12] : [entry.cert, entry.key];
}

function stamp(entry: ClientCertEntry): string {
  return files(entry)
    .map((f) => {
      try {
        const st = fs.statSync(f);
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return "-";
      }
    })
    .join("|") + JSON.stringify(entry);
}

/** Whether a failed request to an https origin reads as a refused or missing client certificate. */
const CERT_ALERT = /CERTIFICATE_REQUIRED|BAD_CERTIFICATE|CERTIFICATE_EXPIRED|CERTIFICATE_REVOKED|CERTIFICATE_UNKNOWN|UNKNOWN_CA|HANDSHAKE_FAILURE/i;
// What fetch reports when a handshake fails over a client certificate (bun hides the TLS alert).
const HANDSHAKE_CODES = new Set(["EPROTO"]);
// A reset or a socket that never opened is the same thing on a flaky link: only a hint is appended, and the error stays what it was.
const DROPPED_CODES = new Set(["ECONNRESET", "FailedToOpenSocket"]);
// What nginx's `ssl_verify_client on` answers (HTTP 400, an HTML page) once the handshake is done with no or an unaccepted certificate.
const NGINX_PAGE = /No required SSL certificate was sent|The SSL certificate error/;
// A socket that the server ended during the handshake, as Bun words it when it has no code to give.
const SOCKET_ENDED = /\bConnection ended\b/i;
const PAGE_BYTES = 8192;
// How long the 400 page may take to arrive: a slow body is not the proxy's page, and must not hold the request.
const SNIFF_MS = 2000;

/** The runtime's message, on one line and short, for the end of ours. Never anything of ours. */
const runtimeText = (err: unknown): string => String((err as { message?: unknown })?.message ?? "").replace(/\s+/g, " ").trim().slice(0, 300);

export interface ClientCertSource {
  /** The stored entry for `url`'s exact origin, or null. */
  entryFor(url: string): ClientCertEntry | null;
  /** Whether this source can say anything about `url`: it has an identity for its origin, or the origin is one of the servers the CLI knows. */
  knows(url: string): boolean;
  /** The TLS options for `url`, or null when its origin has no identity. Throws a ClientCertError when the identity cannot be opened. */
  tlsFor(url: string): ClientTls | null;
  /** A clearer error for a failed request to `url`, or null when this is not a certificate matter. */
  explain(url: string, err: unknown): ClientCertError | null;
  /** The error for a 400 HTML page from a proxy that wants a certificate (nginx), or null. Reads a bounded part of a copy of the body. */
  rejected(url: string, res: Response): Promise<ClientCertError | null>;
}

/**
 * An identity source for tests and callers that hold the entries themselves.
 * `knownOrigins` are the servers the CLI knows without a certificate (the
 * configured one, those with access headers): the only ones a "set a
 * certificate" hint is given for.
 */
export function clientCertSource(entries: () => ClientCertsByOrigin, clock: () => number = Date.now, knownOrigins: () => Iterable<string> = () => [], options: { sniffMs?: number } = {}): ClientCertSource {
  const sniffMs = options.sniffMs ?? SNIFF_MS;
  const opened = new Map<string, { at: number; stamp: string; result: ClientIdentity | ClientCertError }>();

  const entryFor = (url: string): ClientCertEntry | null => {
    const origin = originOf(url);
    return origin && isCertOrigin(origin) ? (entries().get(origin) ?? null) : null;
  };

  const identityFor = (origin: string, entry: ClientCertEntry): ClientIdentity | ClientCertError => {
    const now = clock();
    const hit = opened.get(origin);
    if (hit && now - hit.at < RECHECK_MS && now >= hit.at) return hit.result;
    const s = stamp(entry);
    if (hit && hit.stamp === s) {
      hit.at = now;
      return hit.result;
    }
    let result: ClientIdentity | ClientCertError;
    try {
      result = loadIdentity(entry, origin);
    } catch (err) {
      result = err instanceof ClientCertError ? err : new ClientCertError(`The client certificate for ${origin} can't be used. Set it again with: ${fixCommand(origin)}`);
    }
    opened.set(origin, { at: now, stamp: s, result });
    return result;
  };

  return {
    entryFor,
    knows(url) {
      const origin = originOf(url);
      if (!origin || !isCertOrigin(origin)) return false;
      return entries().has(origin) || [...knownOrigins()].some((known) => originOf(known) === origin);
    },
    tlsFor(url) {
      const entry = entryFor(url);
      if (!entry) return null;
      const got = identityFor(originOf(url)!, entry);
      if (got instanceof ClientCertError) throw got;
      return got.tls;
    },
    explain(url, err) {
      const origin = originOf(url);
      if (!origin || !isCertOrigin(origin) || err instanceof ClientCertError) return null;
      // A socket's error event carries the runtime's error one level down (Bun 1.4: event.error.code is ECONNRESET, and the event's own message is the bare
      // "WebSocket connection to ... failed: Connection ended", with no code and no alert text, which is all a rejected certificate shows).
      const code = (err as { code?: unknown })?.code ?? (err as { error?: { code?: unknown } })?.error?.code;
      const message = String((err as { message?: unknown })?.message ?? "");
      const alert = CERT_ALERT.test(message);
      // A socket reports its code inside the message; a fetch has it as `code`.
      const named = (name: string) => code === name || message.includes(name) || (DROPPED_CODES.has(name) && SOCKET_ENDED.test(message));
      const entry = entries().get(origin);
      const text = runtimeText(err);
      if (entry) {
        const dropped = [...DROPPED_CODES].some(named);
        if (!alert && !dropped && ![...HANDSHAKE_CODES].some(named)) return null;
        const got = identityFor(origin, entry);
        const expired = !(got instanceof ClientCertError) && got.notAfter.getTime() < clock() ? ` It expired on ${got.notAfter.toISOString().slice(0, 10)}.` : "";
        const lookAt = `Check it with: cast server cert show. Replace it with: ${fixCommand(origin)}`;
        // Bun reports a server that turns the certificate down as a reset, the same as a link that blinks: the runtime's message stays first and whole, the hint follows it.
        if (dropped && !alert) return new ClientCertError(`${text} (A client certificate is set for ${origin}.${expired} If the server rejected it: ${lookAt})`, { cause: err });
        return new ClientCertError(`The TLS connection to ${origin} failed, and a client certificate is set for it: the server may have rejected it.${expired} ${lookAt}${text ? ` (${text})` : ""}`, { cause: err });
      }
      if (!alert && !named("EPROTO")) return null;
      if (![...knownOrigins()].some((known) => originOf(known) === origin)) return null;
      return new ClientCertError(`The TLS connection to ${origin} failed. If the server asks for a client certificate, set one with: ${fixCommand(origin)} --cert <file> --key <file> (or --p12 <file>)${text ? ` (${text})` : ""}`, { cause: err });
    },
    async rejected(url, res) {
      const origin = originOf(url);
      if (res.status !== 400 || !origin || !isCertOrigin(origin) || !/text\/html/i.test(res.headers.get("content-type") ?? "")) return null;
      const entry = entries().get(origin);
      if (!entry && ![...knownOrigins()].some((known) => originOf(known) === origin)) return null;
      let page = "";
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // The caller's own body is the other branch of the clone and is never touched here: when the page is late it is handed back as it is.
        const reader = res.clone().body?.getReader();
        const decoder = new TextDecoder();
        const late = new Promise<"late">((resolve) => {
          timer = setTimeout(() => resolve("late"), sniffMs);
          (timer as { unref?: () => void }).unref?.();
        });
        try {
          while (reader && page.length < PAGE_BYTES) {
            const next = await Promise.race([reader.read(), late]);
            if (next === "late") return null;
            if (next.done) break;
            page += decoder.decode(next.value, { stream: true });
          }
        } finally {
          // Not awaited: a tee'd branch's cancel settles only when the caller's own branch is done too.
          void reader?.cancel().catch(() => {});
        }
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
      if (!NGINX_PAGE.test(page.slice(0, PAGE_BYTES))) return null;
      return new ClientCertError(
        entry
          ? `${origin} answered 400: its proxy says it was sent no valid client certificate, so it turned down the one set for it. Check it with: cast server cert show. Replace it with: ${fixCommand(origin)}`
          : `${origin} answered 400: its proxy says it was sent no client certificate. Set one with: ${fixCommand(origin)} --cert <file> --key <file> (or --p12 <file>)`,
      );
    },
  };
}

/**
 * The identities in `file`, read again only when its size or mtime moves, and
 * looked at most once a second: a stat on every request would run on the
 * daemon's event loop for every call to every host.
 */
export function fileClientCertSource(file: string, clock: () => number = Date.now, knownOrigins?: () => Iterable<string>): ClientCertSource {
  let seen = "";
  let checkedAt = -Infinity;
  let cached: ClientCertsByOrigin = new Map();
  return clientCertSource(() => {
    const at = clock();
    if (at - checkedAt < RECHECK_MS && at >= checkedAt) return cached;
    checkedAt = at;
    let now = "";
    try {
      const st = fs.statSync(file);
      now = `${st.mtimeMs}:${st.size}`;
    } catch {}
    if (now !== seen) {
      seen = now;
      try {
        cached = now ? parseClientCerts(fs.readFileSync(file, "utf-8")) : new Map();
      } catch {
        cached = new Map();
      }
    }
    return cached;
  }, clock, knownOrigins);
}
