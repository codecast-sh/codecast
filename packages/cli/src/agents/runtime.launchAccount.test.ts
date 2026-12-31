import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fleetStoreDir, invalidateAccountsCache, putFleetOn, writeAccountToken } from "../ccAccounts.js";
import { NO_MEMORY_ENV, NO_MEMORY_LINE } from "@codecast/shared/contracts/noMemoryLaunch";
import { ClaudeCodeRuntime, paneCommand } from "./runtime.js";

// Which login an agent started by these runtimes carries, read from the names
// and values of the credential variables its process gets. `claude` is a
// stand-in on PATH: no agent starts.
const KEYS = ["HOME", "PATH", "CC_ACCOUNTS_FORCE_FILE", "CODECAST_DIR", "CODECAST_CC_FLEET", "CODECAST_REMOTE_DEVICE", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_SECURESTORAGE_CONFIG_DIR", NO_MEMORY_ENV, "CODECAST_STABLE_MODE"];
const saved: Record<string, string | undefined> = {};
let home: string;
const name = `runtime-account-${process.pid}`;

const bin = (cmd: string, body: string) => fs.writeFileSync(path.join(home, "bin", cmd), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
const read = (file: string) => fs.readFileSync(path.join(home, file), "utf-8");
const until = async (file: string) => {
  for (let i = 0; i < 200 && !fs.existsSync(path.join(home, file)); i++) await Bun.sleep(25);
  return read(file);
};

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  home = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-account-"));
  fs.mkdirSync(path.join(home, ".codecast", "cc-accounts"), { recursive: true });
  fs.mkdirSync(path.join(home, "bin"));
  bin("claude", `env | grep -E '^(CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_SECURESTORAGE_CONFIG_DIR)=' > "${home}/env.tmp"; printf '%s\\n' "$@" > "${home}/args"; mv "${home}/env.tmp" "${home}/env"`);
  Object.assign(process.env, { HOME: home, PATH: `${home}/bin:/usr/bin:/bin`, CC_ACCOUNTS_FORCE_FILE: "1", CODECAST_REMOTE_DEVICE: "0", CLAUDE_CODE_OAUTH_TOKEN: "leftover" });
  for (const k of ["CODECAST_DIR", "CODECAST_CC_FLEET", "CLAUDE_SECURESTORAGE_CONFIG_DIR", NO_MEMORY_ENV, "CODECAST_STABLE_MODE"]) delete process.env[k];
  fs.writeFileSync(path.join(home, ".codecast", "cc-accounts.json"), JSON.stringify({ profiles: { tok: { email: "tok@x.com", uuid: "u-tok", saved_at: 1 } } }));
  writeAccountToken("tok", "sk-ant-oat01-" + "a".repeat(90));
  invalidateAccountsCache();
});

afterEach(() => {
  for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(`/tmp/codecast-agent-${name}.log`, { force: true });
  invalidateAccountsCache();
});

const opts = () => ({ sessionName: name, prompt: "say 'hi' $HOME", model: "opus", workingDir: home });

test("a background agent runs on the machine's shared account store, with its arguments as given", async () => {
  await putFleetOn("tok");
  const runtime = new ClaudeCodeRuntime();
  const handle = runtime.spawn(opts());
  expect(await until("env")).toBe(`CLAUDE_SECURESTORAGE_CONFIG_DIR=${fleetStoreDir()}\n`);
  expect(read("args").split("\n").slice(0, 4)).toEqual(["-p", "say 'hi' $HOME", "--model", "opus"]);
  // The shell that reads the store is replaced by claude, so the pid is still the agent's.
  expect(handle.pid).toBeGreaterThan(0);
});

test("an agent in a pane runs on the shared account store too", async () => {
  await putFleetOn("tok");
  spawnSync("/bin/sh", ["-c", paneCommand({ model: "opus; touch no" })], { env: process.env, cwd: home });
  expect(read("env")).toBe(`CLAUDE_SECURESTORAGE_CONFIG_DIR=${fleetStoreDir()}\n`);
  expect(read("args")).toBe("--model\nopus; touch no\n--dangerously-skip-permissions\n");
  expect(fs.existsSync(path.join(home, "no"))).toBe(false);
});

test("a machine with no saved account starts plain claude", async () => {
  fs.writeFileSync(path.join(home, ".codecast", "cc-accounts.json"), JSON.stringify({ profiles: {} }));
  invalidateAccountsCache();
  new ClaudeCodeRuntime().spawn(opts());
  expect(await until("env")).toBe("CLAUDE_CODE_OAUTH_TOKEN=leftover\n");
});

// A runner started from a session without memory (CODECAST_NO_MEMORY in its env) starts these agents on the same terms:
// with no hook to print the one line, it rides the appended system prompt.
test("an agent of a runner without memory gets the one line as its appended system prompt, in a pane too", async () => {
  process.env[NO_MEMORY_ENV] = "1";
  new ClaudeCodeRuntime().spawn(opts());
  expect(await until("args")).toContain(`--append-system-prompt\n${NO_MEMORY_LINE}\n`);
  fs.rmSync(path.join(home, "args"));
  spawnSync("/bin/sh", ["-c", paneCommand({ model: "opus" })], { env: process.env, cwd: home });
  expect(read("args")).toContain(`--append-system-prompt\n${NO_MEMORY_LINE}\n`);
});
