import { afterAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { commandName, formatInstall, installHarnessCause, installOf, recordedInstall, reinstallFromScript, type InstallCause } from "./installLog.js";
import { spawn } from "./proc.js";
import { psCommandName } from "./processTable.js";

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-log-"));
const file = path.join(configDir, "installs.jsonl");
beforeEach(() => fs.rmSync(file, { force: true }));
afterAll(() => fs.rmSync(configDir, { recursive: true, force: true }));

const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, "utf-8").trimEnd().split("\n").map((l) => JSON.parse(l)) : []);
const install = (cause: InstallCause, argv: string[], to = "1.1.739", success = true) =>
  recordedInstall({ configDir, from: "1.1.736", cause, argv, parent: "zsh" }, async () => ({ success, version: to }));

test("an install leaves one line: versions, command, cause and parent process", async () => {
  expect(await install("command", ["cast", "/$bunfs/cast", "restart"])).toEqual({ success: true, version: "1.1.739" });
  expect(lines()).toEqual([{ at: expect.any(String), from: "1.1.736", to: "1.1.739", command: "cast restart", cause: "command", parent: "zsh" }]);
  expect(formatInstall(lines()[0])).toMatch(/^v1\.1\.736 -> v1\.1\.739 at \S+ by `cast restart` \(command\), started by zsh$/);
});

test("a failed install leaves none, and a log that cannot be written does not fail the install", async () => {
  await install("automatic", ["cast", "x", "feed"], "1.1.739", false);
  expect(lines()).toEqual([]);
  const result = await recordedInstall({ configDir: path.join(configDir, "missing"), from: "1", cause: "command", argv: [] }, async () => ({ success: true, version: "2" }));
  expect(result.success).toBe(true);
});

test("without a given parent it names the process that started this one", async () => {
  await recordedInstall({ configDir, from: "1", cause: "command", argv: [] }, async () => ({ success: true, version: "2" }));
  expect(lines()[0].parent).toMatch(/^[^/]+$/);
  expect(lines()[0].parent).not.toBe("unknown");
});

test("a parent's name keeps its spaces", async () => {
  const helper = path.join(configDir, "Code Helper");
  fs.copyFileSync("/bin/sleep", helper);
  fs.chmodSync(helper, 0o755);
  const child = spawn(helper, ["30"], { stdio: "ignore" });
  try {
    for (let i = 0; i < 100 && !psCommandName(child.pid!)?.endsWith("Code Helper"); i++) await Bun.sleep(20);
    expect(psCommandName(child.pid!)!.split("/").pop()).toBe("Code Helper");
  } finally {
    child.kill("SIGKILL");
  }
});

// The real command, with a curl of our own first on PATH and a home of its own.
test("a remote reinstall leaves its line only when the script was fetched and ran", async () => {
  const home = path.join(configDir, "home");
  const bin = path.join(configDir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  const curl = (body: string) => fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const reinstall = () => reinstallFromScript({ configDir, from: "1.1.736" }, env);

  curl("exit 22"); // what curl -f does on a 404
  await expect(reinstall()).rejects.toThrow();
  curl("echo 'exit 0'; exit 18"); // cut off halfway
  await expect(reinstall()).rejects.toThrow();
  curl("echo 'exit 3'"); // fetched, and the script itself fails
  await expect(reinstall()).rejects.toThrow();
  expect(lines()).toEqual([]);

  curl(`cat <<'SCRIPT'
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\\necho 1.1.741\\n' > "$HOME/.local/bin/codecast"
chmod +x "$HOME/.local/bin/codecast"
SCRIPT`);
  await reinstall();
  expect(lines()).toMatchObject([{ from: "1.1.736", to: "1.1.741", cause: "requested" }]);
});

test("the line holds the command's name, never what was typed after it", () => {
  expect(commandName(["cast", "x", "send", "jx7abcd", "the password is hunter2"])).toBe("cast send");
  expect(commandName(["cast", "x", "_watchdog"])).toBe("cast _watchdog");
  for (const first of ["the password is hunter2", "--token=abc", "/home/someone", undefined]) expect(commandName(["cast", "x", ...(first ? [first] : [])])).toBe("cast");
});

test("the harness label says automatic only for an automatic install of this version", async () => {
  const label = () => installHarnessCause("1.1.739", installOf(configDir, "1.1.739"));
  expect(label()).toEqual({ why: "update to v1.1.739, source not recorded", automatic: false });
  await install("automatic", ["cast", "x", "feed"]);
  expect(label()).toEqual({ why: "automatic update to v1.1.739", automatic: true });
  await install("requested", ["cast", "x", "_daemon"]);
  expect(label()).toEqual({ why: "update to v1.1.739, requested in codecast", automatic: false });
  await install("command", ["cast", "x", "restart"]);
  expect(label()).toEqual({ why: "update to v1.1.739, by cast restart", automatic: false });
  // A later install of another version says nothing about this one.
  await install("automatic", ["cast", "x", "feed"], "1.1.740");
  expect(label().automatic).toBe(false);
});

test("an install nobody forced asks the one reader of the setting first; a forced one only leaves an MDM's install alone", () => {
  const src = (f: string) => fs.readFileSync(path.join(import.meta.dir, f), "utf-8");
  const body = (text: string, from: string, to: string) => { const at = text.indexOf(from); expect(at).toBeGreaterThan(-1); return text.slice(at, text.indexOf(to, at)); };
  const [index, daemon] = [src("index.ts"), src("daemon.ts")];
  const asksFirst = (text: string, asked: string) => {
    expect(text).toContain('performUpdate("automatic")');
    expect(text.indexOf(asked)).toBeGreaterThan(-1);
    expect(text.indexOf(asked)).toBeLessThan(text.indexOf('performUpdate("automatic")'));
  };
  asksFirst(body(index, "autoUpdateSettled = checkForUpdates()", "\n});"), "automaticUpdates(CONFIG_FILE)");
  for (const forced of [body(daemon, "async function checkForForcedUpdate(", "\n}\n"), body(daemon, "// 3b. Check min_cli_version", "// 3c.")]) {
    asksFirst(forced, "isManagedInstall()");
    expect(forced).not.toContain("automaticUpdates(");
  }
  for (const text of [index, daemon]) expect(/[^_]auto_update === false/.test(text)).toBe(false);
});
