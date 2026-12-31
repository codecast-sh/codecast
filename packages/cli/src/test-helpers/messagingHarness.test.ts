import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { codexPaneConfig } from "./messagingHarness.js";
import { killProgramsUnder } from "./killProgramsUnder.js";
import { pollUntil } from "./pollUntil.js";

const isAlive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };

// Codex refuses a config that names a table twice and exits, which read as a
// key killing it (ct-117244). A folder is its own real path on Linux and a
// symlink's target on a Mac.
test("a codex pane's config trusts each folder once", () => {
  const trusted = (dirs: string[]) => codexPaneConfig("http://x", dirs).split("\n").filter((l) => l.startsWith("[projects."));
  expect(trusted(["/tmp/a", "/tmp/a"])).toEqual(['[projects."/tmp/a"]']);
  expect(trusted(["/tmp/a", "/private/tmp/a"])).toEqual(['[projects."/tmp/a"]', '[projects."/private/tmp/a"]']);
});

// Codex starts its app-server from the home's real path, which is not the name
// the harness gave it when the temp folder is a symlink (every Mac).
test.each(["its own real path", "a symlink"])("ending a pane ends the programs that run from its home, and what they started: home is %s", async (kind) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pane-home-")));
  const link = `${home}-link`;
  fs.symlinkSync(home, link);
  const server = path.join(home, "server");
  fs.writeFileSync(server, "");
  const child = spawn("/bin/bash", ["-c", "sleep 300 & echo $!; wait"], { argv0: server, stdio: ["ignore", "pipe", "ignore"] });
  // Names the home as an argument only, as the tmux server does.
  const bystander = spawn("tail", ["-f", server], { stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
  try {
    const started = Number(await new Promise((resolve) => child.stdout.once("data", (d) => resolve(String(d)))));
    killProgramsUnder(kind === "a symlink" ? link : home);
    expect(await exited).toBe("SIGKILL");
    await pollUntil(() => !isAlive(started), "the server's child to end");
    expect(bystander.exitCode ?? bystander.signalCode).toBeNull();
  } finally {
    bystander.kill("SIGKILL");
    child.kill("SIGKILL");
    fs.rmSync(link, { force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
