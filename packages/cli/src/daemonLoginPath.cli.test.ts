// A daemon that no service manager runs is started by whichever cast command
// finds it down, often one an agent ran. It must look tools up in the order
// the user's login shell does, not the order of that agent's PATH: an older
// tmux found first cannot talk to the server the sessions already run on.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const roots: string[] = [];
const cli = fileURLToPath(new URL("./main.ts", import.meta.url));

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// Runs the real `cast start`. Only the login shell may really run; the daemon
// spawn is recorded, and every service manager call fails.
const sandbox = (spawnFile: string, cliPath: string) => `
import fs from "node:fs";
import os from "node:os";
import childProcess from "node:child_process";
import { mock } from "bun:test";
const { spawnSync } = childProcess;
const { readdirSync } = fs;
const user = { ...os.userInfo(), shell: "/bin/sh" };
const blocked = () => { throw new Error("Unexpected subprocess during cast start"); };
const guards = Object.fromEntries(["exec", "execSync", "execFile", "execFileSync", "fork"].map((name) => [name, blocked]));
guards.spawn = (_bin, args, opts) => {
  if (!args.some((a) => /daemon\\.(ts|js)$|^_daemon$/.test(a))) blocked();
  fs.writeFileSync(${JSON.stringify(spawnFile)}, JSON.stringify(opts.env));
  return { unref() {}, on() {}, pid: undefined };
};
guards.spawnSync = (bin, ...rest) => bin === "/bin/sh" ? spawnSync(bin, ...rest) : { status: 1, stdout: "", stderr: "" };
const subprocesses = { ...childProcess, ...guards };
mock.module("node:child_process", () => ({ ...subprocesses, default: subprocesses }));
mock.module("child_process", () => ({ ...subprocesses, default: subprocesses }));
const files = { ...fs, readdirSync: (dir, ...rest) => String(dir) === "/etc/systemd/system" ? [] : readdirSync(dir, ...rest) };
mock.module("node:fs", () => ({ ...files, default: files }));
mock.module("fs", () => ({ ...files, default: files }));
const system = { ...os, userInfo: () => user };
mock.module("node:os", () => ({ ...system, default: system }));
mock.module("os", () => ({ ...system, default: system }));
process.argv = [process.execPath, ${JSON.stringify(cliPath)}, "start"];
await import(${JSON.stringify(cliPath)});
`;

test.each([
  ["lacks the login shell's tmux", (wrong: string, _right: string) => [wrong]],
  ["lists another tmux ahead of it", (wrong: string, right: string) => [wrong, right]],
])("a daemon started from a shell whose PATH %s runs the login shell's tmux", (_name, agentDirs) => {
  const root = mkdtempSync(join(tmpdir(), "codecast-daemon-path-"));
  roots.push(root);
  const tmuxDir = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "tmux"), `#!/bin/sh\necho ${name}\n`);
    chmodSync(join(dir, "tmux"), 0o755);
    return dir;
  };
  const wrong = tmuxDir("agent-tmux");
  const right = tmuxDir("login-tmux");
  // The usual guarded form: a profile adds its folder only when PATH lacks it.
  writeFileSync(join(root, ".profile"), `case ":$PATH:" in *":${right}:"*) ;; *) PATH="${right}:$PATH"; export PATH ;; esac\n`);
  mkdirSync(join(root, ".codecast"));
  writeFileSync(join(root, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-only-token", convex_url: "https://codecast.invalid" }));
  const spawnFile = join(root, "daemon-env.json");
  const preload = join(root, "sandbox.ts");
  writeFileSync(preload, sandbox(spawnFile, cli));

  const started = spawnSync(process.execPath, [preload], {
    cwd: root,
    env: { HOME: root, PATH: [...agentDirs(wrong, right), "/usr/bin", "/bin"].join(":"), TMPDIR: root, XDG_CONFIG_HOME: join(root, ".config"), CODECAST_NO_AUTO_UPDATE: "1", NO_COLOR: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });
  let env: Record<string, string>;
  try {
    env = JSON.parse(readFileSync(spawnFile, "utf8"));
  } catch {
    throw new Error(`cast start spawned no daemon\n${started.stdout}\n${started.stderr}`);
  }
  expect(spawnSync("/bin/sh", ["-c", "tmux"], { env, encoding: "utf8" }).stdout.trim()).toBe("login-tmux");
});
