import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FIXTURE_PASSPHRASE, type MtlsServer, type Pki, hasOpenssl, makePki, mtlsServer } from "./test-helpers/tlsFixture.js";

// The real entry (main.ts) in a child process: `cast server cert set` reads
// the passphrase from a file or stdin and writes the 0600 file, and a later
// process, started the way every verb is, presents the certificate to that
// origin only. The passphrase and the key are never in an argument.
const MAIN = path.resolve(import.meta.dir, "main.ts");
const BOOT = path.resolve(import.meta.dir, "accessHeadersBoot.ts");
const bareEnv = (env: Record<string, string>) => ({ PATH: process.env.PATH ?? "", TMPDIR: os.tmpdir(), ...env });

async function run(args: string[], env: Record<string, string>, stdin?: string) {
  const proc = Bun.spawn([process.execPath, "--no-env-file", MAIN, ...args], {
    env: { ...bareEnv(env), CAST_DEBUG: "1" },
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

describe.skipIf(!hasOpenssl)("client certificate, end to end", () => {
  let pki: Pki;
  beforeAll(() => {
    pki = makePki();
  });
  afterAll(() => pki.remove());
  const cleanup: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    for (const fn of cleanup.splice(0)) await fn();
  });
  const serve = async (require = true): Promise<MtlsServer> => {
    const s = await mtlsServer(pki, { require });
    cleanup.push(() => s.close());
    return s;
  };
  const home = () => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), "cast-cert-e2e-"));
    cleanup.push(() => fs.rmSync(h, { recursive: true, force: true }));
    return { home: h, env: { HOME: h, CODECAST_DIR: path.join(h, ".codecast") } };
  };
  /** The entry module chain every verb starts with, then a request to each url with the fixture CA trusted. */
  const probe = (h: string, urls: string[]) => {
    const file = path.join(h, "probe.ts");
    fs.writeFileSync(
      file,
      `import ${JSON.stringify(BOOT)};\nimport { readFileSync } from "node:fs";\nconst ca = readFileSync(${JSON.stringify(pki.file("ca.pem"))});\nfor (const u of process.argv.slice(2)) {\n  try { console.log(u, (await (await fetch(u, { tls: { ca } } as any)).text())); } catch (e: any) { console.log(u, "ERROR", e.message); }\n}\n`,
    );
    return Bun.spawn([process.execPath, "--no-env-file", file, ...urls], { env: bareEnv({ HOME: h, CODECAST_DIR: path.join(h, ".codecast") }), stdout: "pipe", stderr: "pipe" });
  };

  test("set with --passphrase-file, show, then a fresh process presents the identity to that origin only", async () => {
    const stored = await serve();
    const other = await serve(false);
    const { home: h, env } = home();
    const passFile = path.join(h, "pass.txt");
    fs.writeFileSync(passFile, `${FIXTURE_PASSPHRASE}\n`);

    const set = await run(["server", "cert", "set", "--p12", pki.file("rsa.p12"), "--passphrase-file", passFile, "--server", stored.origin], env);
    expect(set.code).toBe(0);
    expect(set.stdout).toContain(`Saved the client certificate for ${stored.origin}: CN=fixture-rsa-client`);
    const show = await run(["server", "cert", "show"], env);
    expect(show.stdout).toContain(`${stored.origin}\n  p12: ${pki.file("rsa.p12")}\n  passphrase: set`);
    for (const out of [set, show]) {
      expect(out.stdout + out.stderr).not.toContain(FIXTURE_PASSPHRASE);
      expect(out.stdout + out.stderr).not.toContain("PRIVATE KEY");
    }
    const certFile = path.join(h, ".codecast", "client-certs.json");
    if (process.platform !== "win32") expect(fs.statSync(certFile).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(h, ".codecast", "config.json"))).toBe(false);
    expect(fs.existsSync(path.join(h, ".codecast", "access-headers.json"))).toBe(false);

    const p = probe(h, [`${stored.origin}/a`, `${other.origin}/b`]);
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(code).toBe(0);
    expect(out).toContain(`${stored.origin}/a ok`);
    expect(out).toContain(`${other.origin}/b ok`);
    expect(stored.seen).toEqual(["fixture-rsa-client"]);
    expect(other.seen).toEqual([""]);
    expect(out + err).not.toContain(FIXTURE_PASSPHRASE);
  });

  test("set with the passphrase on stdin, and a PEM pair with no passphrase at all", async () => {
    const a = await serve();
    const b = await serve();
    const { home: h, env } = home();
    expect((await run(["server", "cert", "set", "--p12", pki.file("ec.p12"), "--passphrase-stdin", "--server", a.origin], env, `${FIXTURE_PASSPHRASE}\n`)).code).toBe(0);
    expect((await run(["server", "cert", "set", "--cert", pki.file("rsa.pem"), "--key", pki.file("rsa.key"), "--server", b.origin], env)).code).toBe(0);
    const p = probe(h, [`${a.origin}/`, `${b.origin}/`]);
    await p.exited;
    expect(a.seen).toEqual(["fixture-ec-client"]);
    expect(b.seen).toEqual(["fixture-rsa-client"]);
  });

  test("a passphrase is not an argument: the flag is not there", async () => {
    const { env } = home();
    const r = await run(["server", "cert", "set", "--p12", pki.file("rsa.p12"), "--passphrase", FIXTURE_PASSPHRASE, "--server", "https://x.example.com"], env);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/unknown option/);
    expect(r.stderr).not.toContain(FIXTURE_PASSPHRASE);
  });

  test("a machine with the certificate set for one origin explains the handshake failure of the configured server that needs one, and no other", async () => {
    const stored = await serve(false);
    const needsOne = await serve();
    const { home: h, env } = home();
    expect((await run(["server", "cert", "set", "--cert", pki.file("rsa.pem"), "--key", pki.file("rsa.key"), "--server", stored.origin], env)).code).toBe(0);
    // Not the configured server, and not one with access headers: an https host like any other, no hint.
    const stranger = await new Response(probe(h, [`${needsOne.origin}/`]).stdout).text();
    expect(stranger).not.toContain("cast server cert set");
    fs.writeFileSync(path.join(h, ".codecast", "config.json"), JSON.stringify({ convex_url: needsOne.origin }));
    const out = await new Response(probe(h, [`${needsOne.origin}/`]).stdout).text();
    expect(out).toContain(`ERROR The TLS connection to ${needsOne.origin} failed. If the server asks for a client certificate, set one with: cast server cert set --server ${needsOne.origin}`);
  });
});
