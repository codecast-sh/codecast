import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AccessHeadersError, type HeadersCliDeps, serverOrigin } from "./accessHeadersCommand.js";
import { NODE_NOTICE, runCertRm, runCertSet, runCertShow, type CertCliHelpers } from "./clientCertCommand.js";
import { promptHiddenSecret } from "./hiddenSecret.js";
import { CLIENT_CERTS_FILE, parseClientCerts } from "./clientCertStore.js";
import { FIXTURE_PASSPHRASE, type Pki, hasOpenssl, makePki } from "./test-helpers/tlsFixture.js";

const SERVER = "https://convex.example.com";
const helpers: CertCliHelpers = { serverOrigin, Refusal: AccessHeadersError };

describe.skipIf(!hasOpenssl)("cast server cert", () => {
  let pki: Pki;
  beforeAll(() => {
    pki = makePki();
  });
  afterAll(() => pki.remove());

  let dir: string;
  let lines: string[];
  let prompts: string[];
  const deps = (value = "", configured: string | null = `${SERVER}/some/path`): HeadersCliDeps => ({
    configDir: () => dir,
    configuredServer: () => configured ?? undefined,
    readValue: async (prompt) => (prompts.push(prompt), value),
    log: (line) => void lines.push(line),
  });
  const file = () => path.join(dir, CLIENT_CERTS_FILE);
  const stored = () => parseClientCerts(fs.readFileSync(file(), "utf-8"));
  const fail = async (run: () => Promise<void>) => (await run().then(() => null, (e: unknown) => e)) as Error;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-cert-cmd-"));
    lines = [];
    prompts = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("set stores the paths for the configured server's origin in a 0600 file and says what it saved", async () => {
    await runCertSet({ cert: pki.file("rsa.pem"), key: pki.file("rsa.key") }, deps(), helpers);
    expect(stored().get(SERVER)).toEqual({ cert: pki.file("rsa.pem"), key: pki.file("rsa.key") });
    if (process.platform !== "win32") expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    expect(lines.join("\n")).toContain(`Saved the client certificate for ${SERVER}: CN=fixture-rsa-client, valid until `);
    expect(prompts).toEqual([]);
    // Key material is read when a request needs it, never copied into the file.
    expect(fs.readFileSync(file(), "utf-8")).not.toContain("PRIVATE KEY");
    expect(fs.readFileSync(file(), "utf-8")).not.toContain("BEGIN CERTIFICATE");
  });

  test("a relative path is stored absolute, so the daemon's working directory does not matter", async () => {
    const rel = path.relative(process.cwd(), pki.file("rsa.pem"));
    await runCertSet({ cert: rel, key: path.relative(process.cwd(), pki.file("rsa.key")) }, deps(), helpers);
    expect(path.isAbsolute((stored().get(SERVER) as { cert: string }).cert)).toBe(true);
  });

  test("a .p12's passphrase comes from a file, from stdin or from a prompt, and is in no output", async () => {
    const pass = path.join(dir, "pass.txt");
    fs.writeFileSync(pass, `${FIXTURE_PASSPHRASE}\n`);
    await runCertSet({ p12: pki.file("rsa.p12"), passphraseFile: pass }, deps("never-asked"), helpers);
    expect(stored().get(SERVER)).toEqual({ p12: pki.file("rsa.p12"), passphrase: FIXTURE_PASSPHRASE });
    expect(prompts).toEqual([]);
    if (process.platform !== "win32") expect(fs.statSync(file()).mode & 0o777).toBe(0o600);

    await runCertSet({ p12: pki.file("ec.p12"), passphraseStdin: true, server: "https://two.example.com" }, { ...deps("never-asked"), readStdin: () => `${FIXTURE_PASSPHRASE}\n` }, helpers);
    await runCertSet({ p12: pki.file("rsa-legacy.p12"), server: "https://three.example.com" }, deps(FIXTURE_PASSPHRASE), helpers);
    expect(prompts.length).toBe(1);
    expect(stored().size).toBe(3);
    expect([...lines, ...prompts].join("\n")).not.toContain(FIXTURE_PASSPHRASE);
  });

  test("a typed or piped passphrase loses one trailing newline and nothing else, as --passphrase-file does", async () => {
    const padded = ` ${FIXTURE_PASSPHRASE} `;
    execFileSync("openssl", ["pkcs12", "-export", "-inkey", pki.file("rsa.key"), "-in", pki.file("rsa.pem"), "-out", pki.file("padded.p12"), "-passout", `pass:${padded}`], { stdio: "ignore" });
    // The real prompt reader with its stdin injected (a pipe): the production readValue, not a fake that keeps what it is given.
    const real = (stdin: string): HeadersCliDeps => ({ ...deps(), readStdin: () => stdin, readValue: (prompt, opts) => promptHiddenSecret(prompt, () => stdin, opts) });
    // Spaces are part of it: with them it opens, and without them it is the wrong passphrase.
    await runCertSet({ p12: pki.file("padded.p12"), passphraseStdin: true }, real(`${padded}\n`), helpers);
    expect(stored().get(SERVER)).toEqual({ p12: pki.file("padded.p12"), passphrase: padded });
    fs.rmSync(file());
    await runCertSet({ p12: pki.file("padded.p12"), passphraseStdin: true }, real(`${padded}\r\n`), helpers);
    expect(stored().get(SERVER)).toEqual({ p12: pki.file("padded.p12"), passphrase: padded });
    fs.rmSync(file());
    await runCertSet({ p12: pki.file("padded.p12") }, real(`${padded}\n`), helpers);
    expect(stored().get(SERVER)).toEqual({ p12: pki.file("padded.p12"), passphrase: padded });
    const trimmed = await fail(() => runCertSet({ p12: pki.file("padded.p12"), server: "https://two.example.com" }, real(`${FIXTURE_PASSPHRASE}\n`), helpers));
    expect(trimmed.message).toMatch(/passphrase is wrong/);
    expect(stored().has("https://two.example.com")).toBe(false);
  });

  test("a copy of cast that runs on Node says the certificate is used only by the installed binary", async () => {
    await runCertSet({ cert: pki.file("rsa.pem"), key: pki.file("rsa.key") }, { ...deps(), bun: false }, helpers);
    expect(lines.join("\n")).toContain(NODE_NOTICE);
    lines = [];
    await runCertShow({}, { ...deps(), bun: false });
    expect(lines.join("\n")).toContain("runs on Node");
    lines = [];
    await runCertShow({ json: true }, { ...deps(), bun: false });
    expect(() => JSON.parse(lines.join("\n"))).not.toThrow();
    // On Bun, the installed binary, there is nothing to say.
    lines = [];
    await runCertShow({}, { ...deps(), bun: true });
    expect(lines.join("\n")).not.toContain("Node");
  });

  test("an encrypted PEM key asks for its passphrase", async () => {
    await runCertSet({ cert: pki.file("rsa.pem"), key: pki.file("rsa-enc.key") }, deps(FIXTURE_PASSPHRASE), helpers);
    expect(prompts.length).toBe(1);
    expect(stored().get(SERVER)).toEqual({ cert: pki.file("rsa.pem"), key: pki.file("rsa-enc.key"), passphrase: FIXTURE_PASSPHRASE });
  });

  test("it is opened at once: a wrong passphrase or a mismatched key is refused and nothing is written", async () => {
    const wrong = ["wrong", "passphrase"].join("-");
    const a = await fail(() => runCertSet({ p12: pki.file("rsa.p12") }, deps(wrong), helpers));
    expect(a).toBeInstanceOf(AccessHeadersError);
    expect(a.message).toMatch(/passphrase is wrong/);
    const b = await fail(() => runCertSet({ cert: pki.file("rsa.pem"), key: pki.file("ec.key") }, deps(), helpers));
    expect(b.message).toMatch(/does not belong to its certificate/);
    for (const e of [a, b]) {
      expect(e.message).not.toContain(wrong);
      expect(e.message).not.toContain("PRIVATE KEY");
    }
    expect(fs.existsSync(file())).toBe(false);
  });

  test("refusals name the problem", async () => {
    const msg = async (opts: Parameters<typeof runCertSet>[0], d = deps()) => (await fail(() => runCertSet(opts, d, helpers))).message;
    expect(await msg({})).toContain("--p12 <file>, or --cert <file> and --key <file>");
    expect(await msg({ cert: "a" })).toContain("--p12 <file>, or --cert <file> and --key <file>");
    expect(await msg({ p12: "a", cert: "b", key: "c" })).toContain("not both");
    expect(await msg({ p12: pki.file("rsa.p12"), passphraseFile: "x", passphraseStdin: true })).toContain("not both");
    expect(await msg({ cert: "/nope/c.pem", key: "/nope/k.pem" })).toBe("/nope/c.pem does not exist");
    expect(await msg({ cert: pki.file("rsa.pem"), key: pki.file("rsa.key"), server: "http://plain.example.com" })).toContain("is not https");
    expect(await msg({ p12: pki.file("rsa.p12"), passphraseFile: "/nope/pass" })).toContain("can't read the passphrase file /nope/pass");
    expect(await msg({ cert: pki.file("rsa.pem"), key: pki.file("rsa.key") }, deps("", null))).toContain("no server is configured");
    expect(fs.existsSync(file())).toBe(false);
  });

  test("show lists paths and the identity, never a key or passphrase, and rm forgets one origin", async () => {
    await runCertSet({ p12: pki.file("rsa.p12"), passphraseStdin: true }, { ...deps(), readStdin: () => FIXTURE_PASSPHRASE }, helpers);
    await runCertSet({ cert: pki.file("ec.pem"), key: pki.file("ec.key"), server: "https://other.example.com:8443/x" }, deps(), helpers);
    lines = [];
    await runCertShow({}, deps());
    const out = lines.join("\n");
    expect(out).toContain(`${SERVER}\n  p12: ${pki.file("rsa.p12")}\n  passphrase: set\n  identity: CN=fixture-rsa-client, valid until `);
    expect(out).toContain(`https://other.example.com:8443\n  cert: ${pki.file("ec.pem")}\n  key: ${pki.file("ec.key")}\n  identity: CN=fixture-ec-client`);
    expect(out).not.toContain(FIXTURE_PASSPHRASE);
    expect(out).not.toContain("PRIVATE KEY");

    lines = [];
    await runCertShow({ json: true }, deps());
    const json = JSON.parse(lines.join("\n"));
    expect(json.servers.map((s: { origin: string }) => s.origin)).toEqual(["https://convex.example.com", "https://other.example.com:8443"]);
    expect(json.servers[0]).toMatchObject({ files: { p12: pki.file("rsa.p12") }, passphrase: true, subject: "CN=fixture-rsa-client" });
    expect(lines.join("\n")).not.toContain(FIXTURE_PASSPHRASE);

    lines = [];
    await runCertRm({}, deps(), helpers);
    expect([...stored().keys()]).toEqual(["https://other.example.com:8443"]);
    expect(lines.join("\n")).toContain(`Removed the client certificate for ${SERVER}. Your files are untouched.`);
    expect(fs.existsSync(pki.file("rsa.p12"))).toBe(true);
    await runCertRm({}, deps(), helpers);
    expect(lines.at(-1)).toBe(`No client certificate is set for ${SERVER}.`);
    await runCertRm({ server: "https://other.example.com:8443" }, deps(), helpers);
    expect(fs.existsSync(file())).toBe(false);
  });

  test("show says when a file went away or the certificate is not usable", async () => {
    const copy = path.join(dir, "copy.pem");
    fs.copyFileSync(pki.file("rsa.pem"), copy);
    await runCertSet({ cert: copy, key: pki.file("rsa.key") }, deps(), helpers);
    fs.rmSync(copy);
    lines = [];
    await runCertShow({}, deps());
    expect(lines.join("\n")).toContain(`problem: The client certificate file ${copy} for ${SERVER} can't be read`);
  });

  test("with nothing set, show points at set", async () => {
    await runCertShow({}, deps());
    expect(lines.join("\n")).toContain("cast server cert set --cert <file> --key <file>");
  });
});
