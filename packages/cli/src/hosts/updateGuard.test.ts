import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeHosts, type CloudHost } from "../browser/cloudHost";
import type { RemoteHost } from "../remote/session-move";
import { BASE_IMAGE_LOGIN } from "./image";
import { provisionedLogin, updatesOffRefusal } from "./updateGuard";

// The command tests start cast itself, which takes seconds on a busy machine.
setDefaultTimeout(60_000);

/** A host with several logins: `sudo -u` changes HOME to theirs, and each home has its own cast and settings, or none. */
let dir: string, bin: string;
const host = { address: "192.0.2.1", user: "ubuntu" } as RemoteHost;
type Cast = "on" | "off" | "silent" | "none";

const script = (file: string, body: string) => fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
function login(name: string, cast: Cast) {
  const own = path.join(dir, "home", name, ".local", "bin");
  fs.mkdirSync(own, { recursive: true });
  if (cast === "none") return;
  script(path.join(own, "cast"), cast === "silent" ? "exit 1"
    : `if [ "$1" = -V ]; then echo 1.1.700; else echo "  auto_update: ${cast === "on"}"; echo "  web_url: x"; fi`);
}
const env = () => ({ PATH: `${bin}:/usr/bin:/bin`, HOME: path.join(dir, "home", host.user) });
/** The machine's shell. The cast of the machine these tests run on is never on its PATH. */
const exec = (_: RemoteHost, command: string) => execFileSync(path.join(bin, "there"), [command], { env: env(), encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
const ask = (to?: string, confirmed?: string) => updatesOffRefusal(host, { id: "i-1", provider: "aws" }, confirmed, to, exec);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-update-guard-"));
  bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  script(path.join(bin, "there"), `c="$1"; c="\${c//\\/usr\\/local\\/bin:/}"; c="\${c//\\/opt\\/homebrew\\/bin:/}"; HOME="${dir}/home/ubuntu" exec /bin/bash -c "$c"`);
  script(path.join(bin, "id"), `[ -d "${dir}/home/\${@: -1}" ]`);
  script(path.join(bin, "sudo"), `while [ "$1" != -u ]; do shift; done; export HOME="${dir}/home/$2"; shift 2; exec "$@"`);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test("a machine with automatic updates off, or whose setting nobody can read, is updated only when its id is repeated", () => {
  login("ubuntu", "on");
  expect(ask()).toBeNull();
  for (const cast of ["off", "silent"] as const) {
    login("ubuntu", cast);
    expect(ask()).toContain("run the same command again with --confirm i-1");
    expect(ask(undefined, "i-1")).toBeNull();
    expect(ask(undefined, "i-2")).toContain("nothing was installed");
  }
});

test("a machine without a cast has no setting to respect yet", () => {
  login("ubuntu", "none");
  expect(ask()).toBeNull();
});

test("a machine codecast just launched has no setting yet, but one that says off, or was there before, is asked about", () => {
  const entry = { id: "i-1", provider: "aws" as const };
  const during = (more: Partial<CloudHost>) => updatesOffRefusal(host, { ...entry, ...more }, undefined, undefined, exec);
  login("ubuntu", "silent");
  expect(during({ setupUnfinished: true, firstSetup: true })).toBeNull();
  expect(during({ setupUnfinished: true })).toContain("could not be read");
  expect(during({ firstSetup: true })).toContain("could not be read");
  login("ubuntu", "off");
  expect(during({ setupUnfinished: true, firstSetup: true })).toContain("automatic updates are off");
});

test("the login that gets the cast is asked, whatever the dialed one says", () => {
  login("ubuntu", "on");
  for (const cast of ["off", "silent"] as const) {
    login("teammate", cast);
    expect(ask("teammate")).toContain("nothing was installed on i-1: teammate's");
    expect(ask("teammate", "i-1")).toBeNull();
  }
  login("ubuntu", "off");
  login("teammate", "on");
  expect(ask("teammate")).toBeNull();
  expect(ask("newcomer")).toBeNull();
});

test("provisioning installs for the added person, the base image's login or the service login, else for the dialed one", () => {
  expect(provisionedLogin({ addUser: "teammate" })).toBe("teammate");
  expect(provisionedLogin({ base: true, serviceUser: "other" })).toBe(BASE_IMAGE_LOGIN);
  expect(provisionedLogin({ serviceUser: "other" })).toBe("other");
  expect(provisionedLogin({})).toBeUndefined();
});

/** The command itself, with an ssh that answers the read as the machine above does and notes whether an install was tried. */
function castHosts(entry: Partial<CloudHost>, ...args: string[]) {
  const codecast = path.join(dir, "codecast"), calls = path.join(dir, "ssh.log"), before = process.env.CODECAST_DIR;
  fs.mkdirSync(codecast, { recursive: true });
  process.env.CODECAST_DIR = codecast;
  // A Scaleway Mac is always on, so nothing has to start it first.
  try { writeHosts([{ id: "h-1", provider: "scaleway-mac", region: "own", user: "ubuntu", keyPath: "/k", address: "192.0.2.1", reservationReadAt: Date.now(), ...entry }]); }
  finally { if (before === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = before; }
  fs.writeFileSync(calls, "");
  script(path.join(bin, "ssh"), `c="\${@: -1}"; case "$c" in *"cast config"*|*"cast -V"*) echo read >> "${calls}"; exec "${bin}/there" "$c";; *) echo other >> "${calls}"; exit 9;; esac`);
  const driver = path.join(dir, "driver.ts");
  fs.writeFileSync(driver, `import { Command } from ${JSON.stringify(Bun.resolveSync("commander", import.meta.dir))};
import { registerHostsCommand } from ${JSON.stringify(path.join(import.meta.dir, "cli.ts"))};
const program = new Command(); registerHostsCommand(program); await program.parseAsync(process.argv.slice(2), { from: "user" });`);
  const run = spawnSync(process.execPath, [driver, "hosts", ...args], {
    env: { ...env(), CODECAST_DIR: codecast, CODECAST_NO_AUTO_UPDATE: "1", CODECAST_NO_AUTOSTART: "1", NO_COLOR: "1" }, encoding: "utf-8", timeout: 50_000,
  });
  return { said: run.stdout + run.stderr, ssh: fs.readFileSync(calls, "utf-8") };
}

test("each command asks the login it installs for, and touches the machine only once its id is repeated", () => {
  const commands: Array<[string, string[]]> = [
    ["ubuntu", ["update", "h-1"]], ["ubuntu", ["provision", "h-1"]],
    ["teammate", ["provision", "h-1", "--add-user", "teammate"]],
    ["service", ["provision", "h-1", "--service-user", "service"]],
    [BASE_IMAGE_LOGIN, ["provision", "h-1", "--base"]],
  ];
  for (const [to, args] of commands) {
    for (const name of ["ubuntu", "teammate", "service", BASE_IMAGE_LOGIN]) login(name, name === to ? "off" : "on");
    const refused = castHosts({}, ...args);
    expect(refused.said).toContain("nothing was installed on h-1");
    expect(refused.ssh).toBe("read\n");
    expect(castHosts({}, ...args, "--confirm", "h-1").ssh).toStartWith("other\n");
    login(to, "on");
    expect(castHosts({}, ...args).ssh).toStartWith("read\nother\n");
  }
});

test("a machine kept for its records is left alone, its id repeated or not", () => {
  login("ubuntu", "on");
  for (const args of [["update", "h-1", "--confirm", "h-1"], ["provision", "h-1", "--add-user", "teammate", "--confirm", "h-1"]]) {
    const { said, ssh } = castHosts({ reservedFor: "records" }, ...args);
    expect(said).toContain("h-1 is left as it is");
    expect(ssh).toBe("");
  }
});
