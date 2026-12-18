import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

// The real entry (main.ts) in a child process: `cast server headers set` reads
// its value from stdin and writes the 0600 file, and a later process, started
// the way every verb is, sends the pair to that origin and to no other.
// Fake values, built at run time.
const SECRET = ["secret", Buffer.from("proxy-token-0123456789").toString("hex")].join("-");
const MAIN = path.resolve(import.meta.dir, "main.ts");

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

async function server() {
  const seen: http.IncomingHttpHeaders[] = [];
  const s = http.createServer((req, res) => (seen.push(req.headers), res.end("ok")));
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); }));
  return { seen, origin: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
}

/** A bare environment: this suite may itself run inside an agent session, whose CODECAST_* variables would make the child act as one. */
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

describe("access headers end to end", () => {
  test("set from stdin, ls, then a fresh process sends the pair to that origin only", async () => {
    const stored = await server();
    const other = await server();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cast-ah-e2e-"));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = { HOME: home, CODECAST_DIR: path.join(home, ".codecast") };

    const set = await run(["server", "headers", "set", "X-Proxy-Token", "--server", stored.origin], env, `${SECRET}\n`);
    expect(set.code).toBe(0);
    const ls = await run(["server", "headers", "ls"], env);
    expect(ls.stdout).toContain(`${stored.origin}\n  X-Proxy-Token`);
    for (const out of [set, ls]) {
      expect(out.stdout).not.toContain(SECRET);
      expect(out.stderr).not.toContain(SECRET);
    }
    const file = path.join(home, ".codecast", "access-headers.json");
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(home, ".codecast", "config.json"))).toBe(false);

    // The same entry module chain every verb starts with, then a request.
    const probe = path.join(home, "probe.ts");
    fs.writeFileSync(probe, `import ${JSON.stringify(path.resolve(import.meta.dir, "accessHeadersBoot.ts"))};\nfor (const u of process.argv.slice(2)) await (await fetch(u)).text();\n`);
    const sent = await Bun.spawn([process.execPath, "--no-env-file", probe, `${stored.origin}/a`, `${other.origin}/b`], { env: bareEnv(env), stdout: "pipe", stderr: "pipe" }).exited;
    expect(sent).toBe(0);
    expect(stored.seen[0]!["x-proxy-token"]).toBe(SECRET);
    expect(other.seen[0]!["x-proxy-token"]).toBeUndefined();
  });

  test("with no file, a process sends exactly what it sent before", async () => {
    const s = await server();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cast-ah-e2e-"));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const probe = path.join(home, "probe.ts");
    fs.writeFileSync(probe, `const before = globalThis.fetch;\nawait import(${JSON.stringify(path.resolve(import.meta.dir, "accessHeadersBoot.ts"))});\nconsole.log(String(before === globalThis.fetch));\nawait (await fetch(process.argv[2]!)).text();\n`);
    const proc = Bun.spawn([process.execPath, "--no-env-file", probe, `${s.origin}/a`], { env: bareEnv({ HOME: home, CODECAST_DIR: path.join(home, ".codecast") }), stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    expect(out.trim()).toBe("true");
    expect(Object.keys(s.seen[0]!).some((k) => /access|proxy|token/i.test(k))).toBe(false);
  });
});
