// `cast server cert set|show|rm`: the client certificate a self-hosted server's
// proxy asks for (nginx ssl_verify_client, Cloudflare Access mTLS, Caddy client
// auth), kept per server origin in its own 0600 file next to the sign-in
// (clientCertStore.ts) and presented by accessHeadersNet.ts.
//
// The file holds the paths of the certificate and key (PEM) or of a .p12, and
// the passphrase that opens a .p12 or an encrypted key. A passphrase is read
// from a file (--passphrase-file), from stdin (--passphrase-stdin) or from a
// hidden prompt, never from an argument, and no line of output, error
// included, holds one or any key material: only origins, paths, a subject and
// a date are ever printed. Mounted under the `server` group
// (accessHeadersCommand.ts), which loads lazily (commandGroupsData.ts).

import * as fs from "node:fs";
import * as path from "node:path";
import type { Command } from "commander";
import { atomicWriteFile } from "./atomicWrite.js";
import { readStdinBody } from "./sendBody.js";
import { ClientCertError, loadIdentity } from "./clientCertNet.js";
import { type ClientCertEntry, clientCertsPath, isCertOrigin, parseClientCerts, serializeClientCerts } from "./clientCertStore.js";
import type { HeadersCliDeps } from "./accessHeadersCommand.js";

/** The note for a copy of cast that runs on Node (the npm package): its fetch and sockets ignore the TLS options a certificate needs, so only the installed codecast binary presents one. */
export const NODE_NOTICE = "Note: this copy of cast runs on Node, which does not present a client certificate. The certificate is used only by the installed codecast binary, not by the npm package.";
const onNode = (deps: HeadersCliDeps): boolean => !(deps.bun ?? typeof Bun !== "undefined");

/** What the `server` group lends: how it names a server and how it reports a refusal. */
export interface CertCliHelpers {
  serverOrigin: (server: string | undefined, deps: HeadersCliDeps) => string;
  Refusal: new (message: string) => Error;
}

export interface SetOptions {
  server?: string;
  cert?: string;
  key?: string;
  p12?: string;
  passphraseFile?: string;
  passphraseStdin?: boolean;
}

const readCerts = (dir: string) => {
  try {
    return parseClientCerts(fs.readFileSync(clientCertsPath(dir), "utf-8"));
  } catch {
    return new Map<string, ClientCertEntry>();
  }
};

function save(dir: string, servers: Map<string, ClientCertEntry>): void {
  const file = clientCertsPath(dir);
  if (servers.size === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  atomicWriteFile(file, serializeClientCerts(servers), { mode: 0o600 });
}

/** Whether a PEM key is encrypted (so it needs a passphrase). */
const keyIsEncrypted = (file: string): boolean => {
  try {
    return /ENCRYPTED/.test(fs.readFileSync(file, "utf-8").slice(0, 512));
  } catch {
    return false;
  }
};

export async function runCertSet(opts: SetOptions, deps: HeadersCliDeps, h: CertCliHelpers): Promise<void> {
  const { Refusal } = h;
  const origin = h.serverOrigin(opts.server, deps);
  if (!isCertOrigin(origin)) throw new Refusal(`${origin} is not https: a client certificate is presented in a TLS handshake. Use the server's https address, like https://convex.example.com`);
  const pem = opts.cert !== undefined || opts.key !== undefined;
  if (opts.p12 !== undefined && pem) throw new Refusal("give a .p12 (--p12) or a certificate and key (--cert and --key), not both");
  if (opts.p12 === undefined && !(opts.cert !== undefined && opts.key !== undefined)) throw new Refusal("give --p12 <file>, or --cert <file> and --key <file>");
  if (opts.passphraseFile !== undefined && opts.passphraseStdin) throw new Refusal("give the passphrase from a file (--passphrase-file) or from stdin (--passphrase-stdin), not both");

  const absolute = (f: string) => path.resolve(f);
  const files = opts.p12 !== undefined ? { p12: absolute(opts.p12) } : { cert: absolute(opts.cert!), key: absolute(opts.key!) };
  for (const f of Object.values(files)) if (!fs.existsSync(f)) throw new Refusal(`${f} does not exist`);

  const needsPassphrase = "p12" in files || keyIsEncrypted((files as { key: string }).key);
  let passphrase: string | undefined;
  if (opts.passphraseFile !== undefined) {
    try {
      passphrase = fs.readFileSync(absolute(opts.passphraseFile), "utf-8").replace(/\r?\n$/, "");
    } catch {
      throw new Refusal(`can't read the passphrase file ${absolute(opts.passphraseFile)}`);
    }
  } else if (opts.passphraseStdin) {
    // Stdin as it is, as the file form: one trailing newline goes (readStdinBody), nothing else (a passphrase may begin or end with a space).
    passphrase = readStdinBody(deps.readStdin);
  } else if (needsPassphrase) {
    // The prompt keeps spaces too (keepSpaces): only the line ending is not part of what was typed.
    passphrase = await deps.readValue(`Passphrase for the ${"p12" in files ? ".p12" : "key"} (empty for none): `, { keepSpaces: true });
  }
  if (passphrase === "") passphrase = undefined;

  const entry: ClientCertEntry = { ...files, ...(passphrase !== undefined ? { passphrase } : {}) };
  // Open it now, so a wrong passphrase or a key from another certificate is found here, not by a failed request.
  let identity;
  try {
    identity = loadIdentity(entry, origin);
  } catch (err) {
    if (err instanceof ClientCertError) throw new Refusal(err.message.replace(/ Set it again with: .*$/, ""));
    throw err;
  }
  const dir = deps.configDir();
  const firstUse = !fs.existsSync(clientCertsPath(dir));
  const servers = readCerts(dir);
  servers.set(origin, entry);
  save(dir, servers);
  deps.log(`Saved the client certificate for ${origin}: ${identity.subject}, valid until ${identity.notAfter.toISOString().slice(0, 10)}.`);
  if (identity.notAfter.getTime() < Date.now()) deps.log("It has expired: the server will refuse it. Get a new one and set it again.");
  if (firstUse) deps.log("A running daemon picks up the first certificate on its next start: cast restart");
  if (onNode(deps)) deps.log(NODE_NOTICE);
}

export async function runCertRm(opts: { server?: string }, deps: HeadersCliDeps, h: CertCliHelpers): Promise<void> {
  const origin = h.serverOrigin(opts.server, deps);
  const dir = deps.configDir();
  const servers = readCerts(dir);
  if (!servers.delete(origin)) return deps.log(`No client certificate is set for ${origin}.`);
  save(dir, servers);
  deps.log(`Removed the client certificate for ${origin}. Your files are untouched.`);
}

/** Every server with a certificate set: where its files are and whether they open, never a key or passphrase. */
export async function runCertShow(opts: { json?: boolean }, deps: HeadersCliDeps): Promise<void> {
  const servers = [...readCerts(deps.configDir())].sort(([a], [b]) => a.localeCompare(b));
  const rows = servers.map(([origin, entry]) => {
    let state: { subject?: string; expires?: string; problem?: string };
    try {
      const id = loadIdentity(entry, origin);
      state = { subject: id.subject, expires: id.notAfter.toISOString().slice(0, 10), ...(id.notAfter.getTime() < Date.now() ? { problem: "expired" } : {}) };
    } catch (err) {
      state = { problem: err instanceof ClientCertError ? err.message : "cannot be opened" };
    }
    return { origin, files: "p12" in entry ? { p12: entry.p12 } : { cert: entry.cert, key: entry.key }, passphrase: entry.passphrase !== undefined, ...state };
  });
  if (opts.json) return deps.log(JSON.stringify({ servers: rows }, null, 2));
  if (rows.length > 0 && onNode(deps)) deps.log(NODE_NOTICE);
  if (rows.length === 0) return deps.log("No client certificate is set. Add one with: cast server cert set --cert <file> --key <file>   (or --p12 <file>)");
  for (const r of rows) {
    deps.log(r.origin);
    for (const [kind, file] of Object.entries(r.files)) deps.log(`  ${kind}: ${file}`);
    if (r.passphrase) deps.log("  passphrase: set");
    if (r.subject) deps.log(`  identity: ${r.subject}, valid until ${r.expires}`);
    if (r.problem) deps.log(`  problem: ${r.problem}`);
  }
}

export function mountCertCommands(server: Command, deps: HeadersCliDeps, h: CertCliHelpers, run: (fn: () => Promise<void>) => () => Promise<void>): void {
  const cert = server.command("cert").description("Client certificate (mTLS) for a server whose proxy asks for one");
  cert.command("show", { isDefault: true }).description("Each server with a certificate set, where its files are, and whether they open (never a key or passphrase)")
    .option("--json", "machine-readable").allowExcessArguments(false)
    .action((o: { json?: boolean }) => run(() => runCertShow(o, deps))());
  cert.command("set").description("Set the certificate for a server: --cert and --key (PEM), or --p12. A passphrase is read from a file, stdin or a hidden prompt, never an argument")
    .option("--server <url>", "the server the certificate is for (default: your configured convex_url)")
    .option("--cert <file>", "the PEM certificate").option("--key <file>", "the PEM private key").option("--p12 <file>", "a PKCS#12 identity")
    .option("--passphrase-file <file>", "read the .p12 or key passphrase from this file")
    .option("--passphrase-stdin", "read the .p12 or key passphrase from stdin").allowExcessArguments(false)
    .action((o: SetOptions) => run(() => runCertSet(o, deps, h))());
  cert.command("rm").description("Stop presenting the certificate to a server (your files are not touched)")
    .option("--server <url>", "the server the certificate is for (default: your configured convex_url)").allowExcessArguments(false)
    .action((o: { server?: string }) => run(() => runCertRm(o, deps, h))());
}
