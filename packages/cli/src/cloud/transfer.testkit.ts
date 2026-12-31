// Fixture helpers for the cloud transfer tests.

import { execFileSync } from "../proc.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { shq } from "../remote/session-move.js";

// The developer's real HOME must be untouched by anything the fake ssh runs
// (it executes remote commands locally): every test pins HOME, XDG_CONFIG_HOME,
// GIT_CONFIG_GLOBAL and CODEX_HOME to a temp dir, and these files are compared
// byte for byte afterwards.
const REAL_HOME_WATCH = [".ssh/known_hosts", ".ssh/config", ".gitconfig", ".codecast/git"];

export function snapshotRealHome(realHome: string): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const rel of REAL_HOME_WATCH) {
    const p = path.join(realHome, rel);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) out[rel] = null;
    else if (st.isDirectory()) {
      const files = fs.readdirSync(p, { recursive: true, encoding: "utf-8" }).sort();
      out[rel] = files.map((f) => {
        const fp = path.join(p, f);
        return `${f}:${fs.lstatSync(fp).isFile() ? fs.readFileSync(fp).toString("base64") : "dir"}`;
      }).join("\n");
    } else out[rel] = fs.readFileSync(p).toString("base64");
  }
  return out;
}

export function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();
}

export function write(root: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

/** An `ssh` in `bin` that runs what it is sent on this machine. CLOUD_TEST_LOG gets every command, and the other
 *  CLOUD_TEST_* variables make it answer as an old, unreachable or failing host would. */
export function writeFakeSsh(bin: string): void {
  fs.writeFileSync(path.join(bin, "ssh"), `#!${process.execPath}
const fs = require("node:fs"), { spawnSync } = require(${JSON.stringify(path.join(import.meta.dir, "../proc.ts"))});
const args = process.argv.slice(2);
if (args.includes("-G")) process.exit(0);
let command = args.at(-1);
fs.appendFileSync(process.env.CLOUD_TEST_LOG, JSON.stringify(command) + "\\n");
if (process.env.CLOUD_TEST_UNCONFIRMED && command.includes("bun -e")) process.exit(0);
// The host's daemon answering "cast remote hosts" (learnHostDeviceId).
if (command.includes("cast remote hosts")) { if (process.env.CLOUD_TEST_NO_IDENTITY) process.exit(255); process.stdout.write("test host (0123456789abcdef)\\n"); process.exit(0); }
// The host git setup (cloud/hostGit.ts): a transport failure when asked for, else the
// script runs for real against the redirected HOME below.
if (command === 'bash -c "$(cat)"' && process.env.CLOUD_TEST_FAIL_HOSTGIT) { fs.readFileSync(0); process.stderr.write("ssh: connect to host: Connection refused\\n"); process.exit(255); }
// The agent-auth python receiver (remote/agentAuthReceiver.py.ts): drain stdin, answer as applied.
if (command.includes("python3 -B -c")) { fs.readFileSync(0); process.stdout.write("applied files=0 kept= deleted=0 env= trust=0\\n"); process.exit(0); }
// The host tools script (cloud/hostTools.ts) downloads tarballs: never run it here; answer as all present.
if (command.includes("cast-host-tools")) { fs.readFileSync(0); process.stdout.write('{"ok":[],"installed":[],"missing":[],"unsupported":[],"install":1}\\n'); process.exit(0); }
// The host's own cast: a "cast cloud mirror-apply" command runs this checkout's CLI (like cast ws acquire).
if (command.includes("cast cloud mirror-apply")) {
  if (process.env.CLOUD_TEST_OLD_HOST) { fs.readFileSync(0); process.stderr.write("error: unknown command 'mirror-apply'\\n"); process.exit(1); }
  if (process.env.CLOUD_TEST_NO_CAST) { fs.readFileSync(0); process.stderr.write("bash: line 1: cast: command not found\\n"); process.exit(127); }
  command = command.replace("cast cloud mirror-apply", process.env.CLOUD_TEST_CAST_COMMAND + " cloud mirror-apply");
}
if (process.env.CLOUD_TEST_FAIL_ORIGIN && (command.includes("git fetch -q") || (command.includes("git clone -q") && !command.includes("main.bundle")))) {
  if (process.env.CLOUD_TEST_OCCUPY) {
    fs.mkdirSync(process.env.CLOUD_TEST_OCCUPY, { recursive: true });
    fs.writeFileSync(process.env.CLOUD_TEST_OCCUPY + "/user-work", "preserve me");
  }
  process.exit(128);
}
if (process.env.CLOUD_TEST_FAIL_TRANSFER && (command.includes("bun -e") || command.includes("git-receive-pack") || command.includes("cat >"))) {
  process.stdout.write("SECRET_VALUE"); process.stderr.write("SECRET_VALUE"); process.exit(9);
}
// The seed push alone fails (the reservation before it succeeds).
if (process.env.CLOUD_TEST_FAIL_SEED_PUSH && command.includes("git-receive-pack")) {
  process.stdout.write("SECRET_VALUE"); process.stderr.write("SECRET_VALUE"); process.exit(9);
}
// The capability probe never reaches the host (a transport failure, not an answer).
if (process.env.CLOUD_TEST_FAIL_HELP && command.includes("cast ws acquire --help")) {
  process.stderr.write("ssh: connect to host cloud-test.invalid port 22: Connection refused\\n"); process.exit(255);
}
// A host whose cast predates seeded worktrees: its acquire --help has no --start-point.
if (process.env.CLOUD_TEST_NO_START_POINT && command.includes("cast ws acquire --help")) {
  process.stdout.write("Usage: cast ws acquire [options] <name>\\n  --branch <branch>  Override branch name\\n"); process.exit(0);
}
if (command.includes("cast ws acquire")) {
  if (process.env.CLOUD_TEST_WS_COMMAND) {
    command = command.replace("cast ws acquire", process.env.CLOUD_TEST_WS_COMMAND + " ws acquire");
  } else {
    process.stdout.write(process.env.CLOUD_TEST_ACQUIRE || "{}");
    process.exit(Number(process.env.CLOUD_TEST_ACQUIRE_STATUS || "0"));
  }
}
// The host's cast ws root (shared checkout): an old host does not know it.
if (command.includes("cast ws root")) {
  if (process.env.CLOUD_TEST_OLD_HOST) { process.stderr.write("error: unknown command 'root'\\n"); process.exit(1); }
  if (process.env.CLOUD_TEST_WS_COMMAND) {
    command = command.replace("cast ws root", process.env.CLOUD_TEST_WS_COMMAND + " ws root");
  } else {
    process.stdout.write(process.env.CLOUD_TEST_ROOT || "{}");
    if (process.env.CLOUD_TEST_ROOT_STDERR) process.stderr.write(process.env.CLOUD_TEST_ROOT_STDERR);
    process.exit(Number(process.env.CLOUD_TEST_ROOT_STATUS || "0"));
  }
}
let input;
if (command.includes('cat > "$stage/main.bundle"')) {
  input = fs.readFileSync(0);
  fs.writeFileSync(process.env.CLOUD_TEST_BUNDLE, input, { mode: 0o600 });
}
if (command === 'bash -c "$(cat)"') input = fs.readFileSync(0);
const r = spawnSync("/bin/sh", ["-c", command], { stdio: input ? ["pipe", "inherit", "inherit"] : "inherit", input });
process.exit(r.status ?? 1);
`, { mode: 0o700 });
}

/** The host's `cast ws`, run from this tree: the command to put in CLOUD_TEST_WS_COMMAND. `first` runs before it parses. */
export function writeWorkspaceCli(dir: string, first = ""): string {
  const runner = path.join(dir, "workspace-cli.ts");
  fs.writeFileSync(runner, `
import { Command } from ${JSON.stringify(import.meta.resolve("commander"))};
import { registerWorkspaceCommand } from ${JSON.stringify(path.resolve(import.meta.dir, "../workspace/cli.ts"))};
${first}
const program = new Command();
registerWorkspaceCommand(program);
await program.parseAsync(process.argv);
`);
  return `${shq(process.execPath)} ${shq(runner)}`;
}
