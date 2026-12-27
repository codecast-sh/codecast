import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { passwdHome } from "./agentEnv.js";
import { ownsDaemonService, plistStateDir, unitStateDir } from "./daemonService.js";
import { buildDaemonPlistXml } from "./supervision.js";
import { loadScaledMs } from "./test-helpers/machineLoad.js";

const roots: string[] = [];
const scratch = () => { const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "daemon-service-"))); roots.push(dir); return dir; };
const saved = { HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR };
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const as = (HOME: string, CODECAST_DIR?: string) => { process.env.HOME = HOME; CODECAST_DIR ? process.env.CODECAST_DIR = CODECAST_DIR : delete process.env.CODECAST_DIR; };

test("the account's home comes from its password entry, on Linux and as macOS id -P prints it", () => {
  expect(passwdHome("root:x:0:0:root:/root:/bin/sh\nada:x:1000:1000:Ada,,,:/home/ada:/bin/bash\n", 1000)).toBe("/home/ada");
  expect(passwdHome("ada:********:501:20::0:0:Ada L:/Users/ada:/bin/zsh\n", 501)).toBe("/Users/ada");
  expect(passwdHome("root:x:0:0:root:/root:/bin/sh\n", 1000)).toBeNull();
});

test("only a command on the service's own state folder owns the service", () => {
  const [home, other] = [scratch(), scratch()];
  const service = { home, systemUnit: "[Service]\nUser=ada\n", user: "ada" };
  as(home);
  expect(ownsDaemonService(service)).toBe(true);
  as(home, `${home}/.codecast/`);
  expect(ownsDaemonService(service)).toBe(true);
  as(home, path.join(other, "state"));
  expect(ownsDaemonService(service)).toBe(false);
  as(other);
  expect(ownsDaemonService(service)).toBe(false);
  // The same folder reached through a link, before and after it exists.
  const link = path.join(other, "home");
  fs.symlinkSync(home, link);
  as(link);
  expect(ownsDaemonService(service)).toBe(true);
  fs.mkdirSync(path.join(home, ".codecast"));
  expect(ownsDaemonService(service)).toBe(true);
});

test("a service that names its state folder is owned from there", () => {
  const [home, state] = [scratch(), scratch()];
  expect(unitStateDir("[Service]\nEnvironment=HOME=/home/%i\n", "ada")).toBe("/home/ada/.codecast");
  expect(unitStateDir('[Service]\nEnvironment="A=1" "CODECAST_DIR=/srv/cast"\nEnvironment=HOME=/home/ada\n', "ada")).toBe("/srv/cast");
  expect(unitStateDir("[Service]\nUser=ada\n", "ada")).toBeNull();
  const plist = buildDaemonPlistXml({ scriptPath: `${state}/daemon-launcher.sh`, configDir: state });
  expect(plistStateDir(plist)).toBe(state);
  fs.mkdirSync(path.join(home, "Library", "LaunchAgents"), { recursive: true });
  fs.writeFileSync(path.join(home, "Library", "LaunchAgents", "sh.codecast.daemon.plist"), plist);
  as(home, state);
  expect(ownsDaemonService({ home, systemUnit: null })).toBe(true);
  as(home);
  expect(ownsDaemonService({ home, systemUnit: null })).toBe(false);
});

// The real CLI on a machine whose daemon runs as a system unit. Every child process, the unit folder and /etc/passwd are
// stand-ins inside the CLI's own process, so nothing here reaches this machine's sudo or systemctl.
const timeout = Math.max(60_000, loadScaledMs(15_000));
function runCast(args: string[], { accountHome, env }: { accountHome: string; env: Record<string, string> }) {
  const root = scratch();
  const state = env.CODECAST_DIR ?? path.join(env.HOME!, ".codecast");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ auth_token: "test-only-token", convex_url: "https://codecast.invalid" }));
  const calls = path.join(root, "calls.json");
  const preload = path.join(root, "sandbox.ts");
  const main = path.join(import.meta.dir, "main.ts");
  fs.writeFileSync(preload, `
import fs from "node:fs";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mock } from "bun:test";
const calls = [];
process.on("exit", () => fs.writeFileSync(${JSON.stringify(calls)}, JSON.stringify(calls)));
const UNITS = "/etc/systemd/system";
const { readFileSync, readdirSync } = fs;
fs.readdirSync = (dir, ...rest) => String(dir) === UNITS ? ["codecast-daemon.service"] : readdirSync(dir, ...rest);
fs.readFileSync = (file, ...rest) =>
  String(file) === UNITS + "/codecast-daemon.service" ? "[Service]\\nUser=ada\\nExecStart=/usr/local/bin/cast _daemon\\n"
  : String(file) === "/etc/passwd" ? "ada:x:" + process.getuid() + ":1::" + ${JSON.stringify(accountHome)} + ":/bin/sh\\n"
  : readFileSync(file, ...rest);
const guards = {};
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) guards[name] = (file, args) => {
  calls.push([file, ...(Array.isArray(args) ? args : [])].join(" "));
  if (name === "spawnSync") return { status: 0, stdout: "", stderr: "" };
  if (name.endsWith("Sync")) return "";
  return Object.assign(new EventEmitter(), { unref() {}, kill() {}, stdout: new EventEmitter(), stderr: new EventEmitter() });
};
const processes = { ...childProcess, ...guards };
for (const id of ["node:child_process", "child_process"]) mock.module(id, () => ({ ...processes, default: processes }));
for (const id of ["node:fs", "fs"]) mock.module(id, () => ({ ...fs, default: fs }));
globalThis.fetch = async () => Response.json({ short_id: "jx7test", state: "Fine", status: "done" });
process.argv = [process.execPath, ${JSON.stringify(main)}, ...${JSON.stringify(args)}];
await import(${JSON.stringify(main)});
`);
  const run = spawnSync(process.execPath, [preload], {
    cwd: root, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, TMPDIR: root, CODECAST_NO_AUTO_UPDATE: "1", NO_COLOR: "1", ...env },
  });
  expect(fs.existsSync(calls), run.stderr).toBe(true);
  const started = (JSON.parse(fs.readFileSync(calls, "utf8")) as string[]).filter((c) => /systemctl|_daemon|daemon\.(ts|js)/.test(c));
  return { status: run.status, err: run.stderr, out: run.stdout, started };
}
const onLinux = test.skipIf(process.platform !== "linux");
const SHOW = ["state", "show", "jx7test", "--json"];

onLinux("an ordinary command on the account's own state starts its stopped daemon service", () => {
  const home = scratch();
  const run = runCast(SHOW, { accountHome: home, env: { HOME: home } });
  expect(run.status, run.err).toBe(0);
  expect(run.started).toEqual(["sudo -n systemctl start codecast-daemon.service"]);
}, timeout + 5_000);

onLinux.each(["HOME", "CODECAST_DIR"])("a command with a temporary %s starts neither the service nor a daemon beside it", (moved) => {
  const [home, temporary] = [scratch(), scratch()];
  const env = moved === "HOME" ? { HOME: temporary } : { HOME: home, CODECAST_DIR: temporary };
  const run = runCast(SHOW, { accountHome: home, env });
  expect(run.status, run.err).toBe(0);
  expect(run.out).toContain("Fine");
  expect(run.started).toEqual([]);
}, timeout + 5_000);

onLinux.each(["start", "restart", "stop", "setup"])("cast %s with a temporary HOME leaves the service alone", (command) => {
  const [home, temporary] = [scratch(), scratch()];
  const run = runCast([command], { accountHome: home, env: { HOME: temporary } });
  expect(run.started).toEqual([]);
  expect(run.status, run.err).toBe(command === "stop" ? 0 : 1);
  if (command !== "stop") expect(run.err).toContain("HOME or CODECAST_DIR points there");
}, timeout + 5_000);
