// agy (the Antigravity CLI) is started with its updates off on a held host, and as ever on every other. A stand-in agy
// on a PATH of its own writes down what reached it; the real one is never started.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync as bareSpawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agentEnvScrub } from "./agentEnv.js";
import { AGY_INSTALL_KEPT_SH, AGY_NO_UPDATES_SH, AGY_NO_UPDATES_VAR, agyEnv } from "./agyUpdates.js";
import { agentCliInstallScript } from "./browser/provisionAgents.js";
import { clientInstallSnippet, hostToolsScript, requiredHostTools } from "./cloud/hostTools.js";
import { startLaunch } from "./execCommand.js";
import { collectModelInventory } from "./modelInventory.js";
import * as proc from "./proc.js";
import { readInstalledClientVersions } from "./remote/agentAuth.js";
import { systemPathWithout } from "./test-helpers/systemPath.js";

const KEPT_ENV = ["HOME", "PATH", "CODECAST_DIR", AGY_NO_UPDATES_VAR] as const;
let saved: Record<string, string | undefined>;
let root: string;
let agy: string;

beforeEach(() => {
  saved = Object.fromEntries(KEPT_ENV.map((k) => [k, process.env[k]]));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-updates-"));
  const bin = path.join(root, "bin");
  agy = path.join(bin, "agy");
  for (const dir of ["bin", "home", "state"]) fs.mkdirSync(path.join(root, dir));
  fs.writeFileSync(agy, `#!/bin/sh\nprintf '%s|%s|%s\\n' "$*" "\${${AGY_NO_UPDATES_VAR}-unset}" "\${MARK-}" >> "${root}/seen"\necho "gemini-4-neon-high  Gemini Neon (High)"\necho 1.2.3\n`, { mode: 0o755 });
  process.env.HOME = path.join(root, "home");
  process.env.CODECAST_DIR = path.join(root, "state");
  process.env.PATH = `${bin}:${systemPathWithout("agy")}`;
  delete process.env[AGY_NO_UPDATES_VAR];
});

afterEach(() => {
  for (const k of KEPT_ENV) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  fs.rmSync(root, { recursive: true, force: true });
});

const setList = (text: string) => fs.writeFileSync(path.join(root, "state", "host-trees.json"), text);
const hold = () => setList(JSON.stringify({ hold: { host: "kept as it is" } }));
/** What each start of the stand-in saw since the last call: `args|switch|MARK`. */
function seen(): string[] {
  const file = path.join(root, "seen");
  const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf-8").trim().split("\n") : [];
  fs.rmSync(file, { force: true });
  return lines;
}

test("the switch is on while the whole host is held or the list cannot be read, and nothing is set otherwise", () => {
  const on = { [AGY_NO_UPDATES_VAR]: "true" };
  expect(agyEnv()).toEqual({});
  hold();
  expect(agyEnv()).toEqual(on);
  setList(JSON.stringify({ hold: { host: true } }));
  expect(agyEnv()).toEqual(on);
  for (const broken of ["{", "[]", JSON.stringify({ hold: { hosts: true } })]) {
    setList(broken);
    expect(agyEnv()).toEqual(on);
  }
  for (const other of [{}, { archive: { on: true } }, { hold: { host: false } }, { hold: { paths: [root] } }]) {
    setList(JSON.stringify(other));
    expect(agyEnv()).toEqual({});
  }
});

test("agy is known as the binary and inside a shell line, and not in a longer word", () => {
  for (const [cmd, args] of [["agy", ["models"]], ["/opt/x/agy", []], ["agy models", undefined], ["sh", ["-c", "cd /tmp && agy --version"]], ["env", ["A=1", "agy"]], ["bash", ["-lc", "x=$(agy --version)"]]] as const) {
    expect([cmd, args, proc.runsAgy(cmd, args)]).toEqual([cmd, args, true]);
  }
  for (const [cmd, args] of [["git", ["switch", "agy-login"]], ["ls", ["magyar"]], ["claude", ["-p", "hello"]]] as const) {
    expect([cmd, args, proc.runsAgy(cmd, args)]).toEqual([cmd, args, false]);
  }
});

/** Every way a file here starts a child process, with and without an environment of its own. */
async function startEveryWay(): Promise<void> {
  const env = { ...process.env, MARK: "own" };
  const done = (child: { on(e: string, f: () => void): unknown }) => new Promise<void>((r) => child.on("close", () => r()));
  await done(proc.spawn("agy", ["a"], { stdio: "ignore" }));
  await done(proc.spawn("agy", ["b"], { stdio: "ignore", env }));
  proc.spawnSync(agy, ["c"]);
  proc.spawnSync("sh", ["-c", "agy d"], { env });
  proc.execSync("agy e", { stdio: "ignore" });
  proc.execFileSync("agy", ["f"], { stdio: "ignore", env });
  await new Promise<void>((r) => proc.exec("agy g", () => r()));
  await new Promise<void>((r) => proc.execFile("agy", ["h"], () => r()));
  await proc.execFileAsync("agy", ["i"], { env });
}
const everyWay = (value: string) => [`a|${value}|`, `b|${value}|own`, `c|${value}|`, `d|${value}|own`, `e|${value}|`, `f|${value}|own`, `g|${value}|`, `h|${value}|`, `i|${value}|own`];

test("a child process started in any way carries the switch on a held host, and keeps its own environment", async () => {
  await startEveryWay();
  expect(seen()).toEqual(everyWay("unset"));
  hold();
  await startEveryWay();
  expect(seen()).toEqual(everyWay("true"));
  setList("not json");
  await startEveryWay();
  expect(seen()).toEqual(everyWay("true"));
  expect(process.env[AGY_NO_UPDATES_VAR]).toBeUndefined();
});

test("the model listing, the version probe and `cast exec` reach agy with the switch", async () => {
  const starts = async () => {
    expect((await collectModelInventory())?.clients.antigravity).toBeDefined();
    expect(readInstalledClientVersions({ path: process.env.PATH }).agy).toBe("1.2.3");
    await startLaunch({ agent: "antigravity", binary: agy, binaryArgs: ["-p", "hi"] }, { cwd: root, inheritStdin: false, capture: true }, undefined, null);
  };
  await starts();
  expect(seen()).toEqual(["models|unset|", "--version|unset|", "-p hi|unset|"]);
  hold();
  await starts();
  expect(seen()).toEqual(["models|true|", "--version|true|", "-p hi|true|"]);
});

test("a line typed into a pane carries the switch, also when the hold is set after the service started", () => {
  const type = () => bareSpawnSync("sh", ["-c", `${agentEnvScrub(false)} agy resumed`]);
  const before = agentEnvScrub(false);
  type();
  hold();
  type();
  expect(seen()).toEqual(["resumed|unset|", "resumed|true|"]);
  expect(agentEnvScrub(false)).toBe(`${before} ${AGY_NO_UPDATES_VAR}=true`);
  fs.rmSync(path.join(root, "state", "host-trees.json"));
  expect(agentEnvScrub(false)).toBe(before);
});

test("a script on another machine asks that machine's list before it starts agy", () => {
  const run = () => bareSpawnSync("bash", ["-c", `set -euo pipefail\n${AGY_NO_UPDATES_SH}\nagy --version`], { encoding: "utf-8" });
  expect(run().status).toBe(0);
  hold();
  expect(run().status).toBe(0);
  expect(seen()).toEqual(["--version|unset|", "--version|true|"]);
  // Without CODECAST_DIR the list is the one under $HOME.
  delete process.env.CODECAST_DIR;
  fs.mkdirSync(path.join(root, "home", ".codecast"));
  run();
  fs.writeFileSync(path.join(root, "home", ".codecast", "host-trees.json"), "broken");
  run();
  expect(seen()).toEqual(["--version|unset|", "--version|true|"]);

  const required = requiredHostTools({ laptopHome: path.join(root, "home"), versions: { node: "22.0.0", clients: { agy: "1.2.3" } } });
  for (const script of [agentCliInstallScript({}), hostToolsScript(required), hostToolsScript(required, { install: false })]) {
    expect(script).toContain(AGY_NO_UPDATES_SH);
    expect(script.indexOf(AGY_NO_UPDATES_SH)).toBeLessThan(script.indexOf('--version 2>/dev/null </dev/null'));
  }
});

test("the installer never writes over a file already there on a machine with a list", () => {
  // No agy that runs is on PATH, so what is there decides: `curl` stands for the installer.
  fs.rmSync(agy);
  fs.writeFileSync(path.join(root, "bin", "curl"), `#!/bin/sh\necho "installer|" >> "${root}/seen"\n`, { mode: 0o755 });
  const install = () => {
    bareSpawnSync("bash", ["-c", clientInstallSnippet("agy", undefined)]);
    return seen().length;
  };
  const local = path.join(root, "home", ".local", "bin");
  fs.mkdirSync(local, { recursive: true });
  expect(install()).toBe(1);
  hold();
  expect(install()).toBe(1);
  fs.writeFileSync(path.join(local, "agy"), "half a file");
  expect(install()).toBe(0);
  expect(fs.readFileSync(path.join(local, "agy"), "utf-8")).toBe("half a file");
  fs.rmSync(path.join(local, "agy"));
  fs.symlinkSync("/nowhere/agy", path.join(local, "agy"));
  expect(install()).toBe(0);
  fs.rmSync(path.join(root, "state", "host-trees.json"));
  expect(install()).toBe(1);
  expect(clientInstallSnippet("agy", undefined)).toContain(AGY_INSTALL_KEPT_SH);
});
