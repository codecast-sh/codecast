/**
 * The typed commands that change a machine, against one kept for its records, one whose reservation was never read, and
 * an ordinary one; and a session coming home from each. Every command runs in a child process whose PATH starts with
 * stand-ins for ssh, scp, rsync and aws, so no machine is ever reached.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { claudeProjectDirName } from "../projectPathResolver.js";
import type { CloudHost } from "../browser/cloudHost.js";

setDefaultTimeout(120_000);

const src = path.join(import.meta.dir, "..");
const CASES = {
  records: { reservedFor: "records, until further notice", reservationReadAt: 1 },
  unread: {},
  ordinary: { reservationReadAt: 1 },
} as const;
const WHY = { records: "kept for its records (records, until further notice)", unread: "could not be read yet" };

let dir: string, home: string, bin: string, calls: string, env: NodeJS.ProcessEnv;
const write = (root: string, rel: string, text: string, mode?: number) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text, { mode }); };
const register = (h: Partial<CloudHost>) => write(home, ".codecast/browser/hosts.json", JSON.stringify({ hosts: [{ id: "i-1", provider: "aws", region: "us-west-2", user: "u", keyPath: "/dev/null", platform: "linux", deviceId: "dev-1", ...h }] }));

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "records-commands-")));
  home = path.join(dir, "home");
  bin = path.join(dir, "bin");
  calls = path.join(dir, "calls.log");
  fs.writeFileSync(calls, "");
  write(dir, "gitconfig", "[user]\n\tname = Test\n\temail = test@local\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n");
  for (const tool of ["ssh", "scp", "rsync", "aws"]) write(bin, tool, `#!/bin/sh\necho ${tool} >> ${calls}\nexit 1\n`, 0o755);
  env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: process.env.TMPDIR, GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig"), CODECAST_DIR: path.join(home, ".codecast"), CODECAST_NO_AUTO_UPDATE: "1", PYTHONDONTWRITEBYTECODE: "1" };
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Runs `script` in a child with the fixture's HOME; what it passes to `give` comes back. */
async function child(script: string): Promise<any> {
  const p = spawn(process.execPath, ["-e", `const give = (v) => { process.stdout.write("\\nRESULT" + JSON.stringify(v) + "\\n"); };\n${script}\nprocess.reallyExit(0);`], { env });
  let out = "", err = "";
  p.stdout.on("data", (d) => { out += d; });
  p.stderr.on("data", (d) => { err += d; });
  await new Promise((r) => p.on("close", r));
  const line = out.split("\n").find((l) => l.startsWith("RESULT"));
  if (!line) throw new Error(`no result: ${err.slice(-2000)}`);
  return JSON.parse(line.slice(6));
}

const COMMANDS = [
  ["remote", "teardown", "--host", "i-1"], ["remote", "teardown", "--destroy", "--host", "i-1"],
  ["remote", "move", "s1", "--host", "i-1"], ["remote", "push", "s1", "--host", "i-1"], ["remote", "run", "s1", "hello", "--host", "i-1"],
  ["hosts", "provision", "i-1"], ["hosts", "provision", "i-1", "--add-user", "ann"],
  ["hosts", "setup", "i-1"], ["hosts", "setup", "i-1", "--force"], ["hosts", "tools", "i-1"], ["hosts", "tools", "i-1", "--check"],
  ["hosts", "update", "i-1"], ["hosts", "update", "i-1", "--force"], ["hosts", "key", "i-1", "--repo", "git@example.com:a/b.git"],
  ["hosts", "image", "i-1"], ["cloud", "--host", "i-1"], ["migrate", "bring", "s1", "/tmp"],
];

/** Each command in turn: what it printed, and the machine calls it made. The server answers `migrate bring`'s dry run, knows no machine and refuses no copy, so what stops a command is this laptop's own registry. */
const runAll = (commands: string[][]): Promise<Array<{ said: string; dialed: string[] }>> => child(`
  const fs = await import("node:fs");
  const { Command } = await import("commander");
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    const value = { "devices:listDevices": [], "moveRefusals:copyRefusal": null }[(await req.clone().json().catch(() => ({}))).path];
    if (value !== undefined) return Response.json({ status: "success", value });
    return Response.json(new URL(req.url).pathname.endsWith("/mutation")
      ? { status: "success", value: { rows: [{ direction: "to_local", from_device_id: "dev-1" }], skipped: [] } } : { status: "error", errorMessage: "away" });
  } });
  fs.writeFileSync(${JSON.stringify(path.join(home, ".codecast/config.json"))}, JSON.stringify({ convex_url: "http://127.0.0.1:" + server.port, auth_token: "t", user_id: "u" }));
  const { registerRemoteCommand } = await import(${JSON.stringify(path.join(src, "remote/cli.ts"))});
  const { buildHostsCommand } = await import(${JSON.stringify(path.join(src, "hosts/cli.ts"))});
  const { registerMigrateCommand } = await import(${JSON.stringify(path.join(src, "migrate/cli.ts"))});
  const { registerCloudEnvAction } = await import(${JSON.stringify(path.join(src, "cloud/env/command.ts"))});
  let said = [];
  for (const k of ["log", "error"]) console[k] = (...a) => { said.push(a.join(" ")); };
  process.exit = (c) => { throw new Error("exit " + c); };
  const results = [];
  for (const argv of ${JSON.stringify(commands)}) {
    said = [];
    fs.writeFileSync(${JSON.stringify(calls)}, "");
    const program = new Command().exitOverride();
    registerRemoteCommand(program); buildHostsCommand(program); registerMigrateCommand(program); registerCloudEnvAction(program.command("cloud"));
    await program.parseAsync(argv, { from: "user" }).catch((e) => { said.push(String(e.message)); });
    results.push({ said: said.join("\\n"), dialed: fs.readFileSync(${JSON.stringify(calls)}, "utf-8").split("\\n").filter(Boolean) });
  }
  give(results);`);

describe("a command that changes a machine", () => {
  for (const kind of ["records", "unread"] as const) {
    test(`is refused on ${kind === "records" ? "one kept for its records" : "one whose reservation was never read"}, before it is woken or dialed`, async () => {
      register({ address: "host.invalid", ...CASES[kind] });
      const results = await runAll(COMMANDS);
      const went = COMMANDS.filter((_, i) => results[i]!.dialed.length || !results[i]!.said.includes("i-1 is left as it is: ") || !results[i]!.said.includes(WHY[kind]));
      expect(went.map((argv) => argv.join(" "))).toEqual([]);
    });
  }

  test("goes on to the machine when it is an ordinary one", async () => {
    register({ address: "host.invalid", ...CASES.ordinary });
    const results = await runAll(COMMANDS);
    const stopped = COMMANDS.filter((_, i) => !results[i]!.dialed.length || results[i]!.said.includes("is left as it is"));
    expect(stopped.map((argv) => argv.join(" "))).toEqual([]);
  });

  test("the image commands that touch no machine still work there", async () => {
    register({ address: "host.invalid", ...CASES.records });
    for (const r of await runAll([["hosts", "image", "i-1", "--list"], ["hosts", "image", "i-1", "--delete", "ami-1"], ["hosts", "image", "i-1", "--publish-base"]])) {
      expect(r.said).not.toContain("is left as it is");
      expect(new Set(r.dialed)).toEqual(new Set(["aws"]));
    }
  });
});

describe("a session's work", () => {
  const git = (repo: string, ...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf-8", stdio: "pipe", env }).trim();
  let laptop: string, there: string, hostHome: string;

  beforeEach(() => {
    hostHome = path.join(dir, "host");
    laptop = path.join(home, "src", "app");
    there = path.join(hostHome, "src", "app");
    fs.mkdirSync(hostHome);
    // The host is a folder here; ssh runs its commands in it, and rsync goes over that ssh.
    fs.rmSync(path.join(bin, "rsync"));
    write(bin, "ssh", `#!/bin/sh\necho ssh >> ${calls}\nwhile [ $# -gt 0 ]; do case "$1" in *@host.invalid|host.invalid) shift; break;; esac; shift; done\nHOME=${hostHome} exec /bin/sh -c "$*"\n`, 0o755);
    write(bin, "scp", '#!/bin/sh\nwhile [ $# -gt 2 ]; do shift; done\nto=${2#*:}\n[ "$1" -ef "$to" ] || cp "$1" "$to"\n', 0o755);
    write(laptop, "a.txt", "a\n");
    write(laptop, "b.txt", "b\n");
    git(home, "init", "-q", laptop);
    fs.rmSync(path.join(laptop, ".git", "info", "exclude"), { force: true });
    git(laptop, "add", ".");
    git(laptop, "commit", "-qm", "base");
    write(home, `.claude/projects/${claudeProjectDirName(laptop)}/s1.jsonl`, JSON.stringify({ type: "user", cwd: laptop }) + "\n");
  });

  const prelude = () => `const m = await import(${JSON.stringify(path.join(src, "remote/session-move.ts"))});
    const host = ${JSON.stringify({ address: "host.invalid", user: "u", keyPath: "/dev/null", remoteBaseDir: path.join(hostHome, "work"), homeDir: hostHome })};`;
  /** The checkout as another reader of it sees it: every file's bytes, the index's too, and the commit it is on. */
  const checkout = () => {
    const files = (fs.readdirSync(there, { recursive: true }) as string[]).filter((f) => f.split(path.sep)[0] !== ".git" && fs.statSync(path.join(there, f)).isFile()).sort();
    const read = (f: string) => fs.readFileSync(path.join(there, f)).toString("base64");
    return { files: Object.fromEntries([...files, ".git/index", ".git/HEAD"].map((f) => [f, read(f)])), head: git(there, "rev-parse", "HEAD") };
  };
  /** Out while the machine is not registered, work there, and home again from the machine as `kind`. */
  const homeFrom = async (kind: keyof typeof CASES) => {
    const move = await child(`${prelude()} give(await m.pushSession("s1", host));`);
    write(there, "a.txt", "a\nmade there\n");
    write(there, "new.txt", "new there\n");
    git(there, "add", "a.txt");
    register({ address: "host.invalid", ...CASES[kind] });
    const before = checkout();
    const back = await child(`${prelude()} give(await m.pullSession("s1", host, ${JSON.stringify(move)}, { aloneInCheckout: async () => true }));`);
    expect(fs.readFileSync(path.join(laptop, "a.txt"), "utf-8")).toBe("a\nmade there\n");
    expect(fs.readFileSync(path.join(laptop, "new.txt"), "utf-8")).toBe("new there\n");
    return { before, back };
  };

  for (const kind of ["records", "unread"] as const) {
    test(`comes home from a machine ${kind === "records" ? "kept for its records" : "whose reservation was never read"}, whose checkout stays as it is, byte for byte`, async () => {
      const { before, back } = await homeFrom(kind);
      expect(checkout()).toEqual(before);
      expect(back).toMatchObject({ ff: true, hostKept: expect.stringContaining(WHY[kind]) });
      expect(back.hostCleared).toBeUndefined();
    });

    test(`is not moved to a machine ${kind === "records" ? "kept for its records" : "whose reservation was never read"}`, async () => {
      register({ address: "host.invalid", ...CASES[kind] });
      const { error } = await child(`${prelude()} give(await m.pushSession("s1", host).then(() => ({}), (e) => ({ error: e.message })));`);
      expect(error).toStartWith("nothing was moved to host.invalid: ");
      expect(error).toContain(WHY[kind]);
      expect(fs.readFileSync(calls, "utf-8")).toBe("");
      expect(fs.readdirSync(hostHome)).toEqual([]);
    });
  }

  test("comes home from an ordinary machine, whose checkout is cleared of it", async () => {
    const { back } = await homeFrom("ordinary");
    expect(back).toMatchObject({ ff: true, hostCleared: true });
    expect(git(there, "status", "--porcelain")).toBe("");
    expect(fs.existsSync(path.join(there, "new.txt"))).toBe(false);
  });
});
