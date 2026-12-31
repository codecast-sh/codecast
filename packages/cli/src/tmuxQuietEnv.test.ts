import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NO_MEMORY_VARS } from "@codecast/shared/contracts/noMemoryLaunch";
import { quietLeakVars } from "./agentEnv.js";
import { QUIET_CHECK_MS, forgetQuietChecks, scrubQuietLeak, scrubQuietLeakSync } from "./tmuxQuietEnv.js";
import { runTmuxSync, tmuxExecSync } from "./tmux.js";

// A real tmux on a private socket in a scratch folder. Only that server is ended, and never the person's own.
const QUIET_ENV = { CODECAST_NO_MEMORY: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", GROK_MEMORY: "0" };
const hasTmux = (() => { try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); return true; } catch { return false; } })();

let dir = "";
let sock = "";
const env = (extra: Record<string, string> = {}) => ({ ...process.env, HOME: dir, TMUX: "", TMUX_TMPDIR: dir, ...extra });
const tmux = (args: string[], extra: Record<string, string> = {}) => execFileSync("tmux", ["-S", sock, "-f", "/dev/null", ...args], { encoding: "utf-8", env: env(extra), stdio: ["ignore", "pipe", "pipe"] });
const globalEnv = () => tmux(["show-environment", "-g"]);
const run = (argv: string[]) => execFileSync("tmux", argv, { encoding: "utf-8", env: env(), stdio: ["ignore", "pipe", "pipe"] });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tmq-"));
  sock = path.join(dir, "private.sock");
  forgetQuietChecks();
});
afterEach(() => {
  try { tmux(["kill-server"]); } catch { /* it never started */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("what a server's environment says", () => {
  test("every variable of a session without memory when the flag is set, none otherwise", () => {
    expect(quietLeakVars("PATH=/bin\nCODECAST_NO_MEMORY=1\nHOME=/h\n")).toEqual(NO_MEMORY_VARS);
    expect(quietLeakVars("PATH=/bin\nCLAUDE_CODE_DISABLE_AUTO_MEMORY=1\n")).toEqual([]);
    expect(quietLeakVars("")).toEqual([]);
  });
});

describe.skipIf(!hasTmux)("before a pane opens, on a real tmux server", () => {
  test("a flag left in the server's global environment goes with the switches that came with it, and a new pane starts clean", () => {
    tmux(["new-session", "-d", "-s", "seed"], QUIET_ENV);
    expect(globalEnv()).toContain("CODECAST_NO_MEMORY=1");
    const out = path.join(dir, "pane-env.txt");
    runTmuxSync(["-S", sock, "-f", "/dev/null", "new-session", "-d", "-s", "pane", `env > ${out}`], env(), run, (r) => r.join(""));
    for (let i = 0; i < 50 && !fs.existsSync(out); i++) execFileSync("sleep", ["0.1"]);
    const pane = fs.readFileSync(out, "utf-8");
    for (const v of NO_MEMORY_VARS) expect(pane).not.toContain(`${v}=`);
    expect(globalEnv()).not.toContain("CODECAST_NO_MEMORY");
  });

  test("through the daemon's own call, which discards output unless asked, the look still reads it", () => {
    tmux(["new-session", "-d", "-s", "seed"], QUIET_ENV);
    const out = path.join(dir, "pane-env2.txt");
    tmuxExecSync(["-S", sock, "-f", "/dev/null", "new-session", "-d", "-s", "pane2", `env > ${out}`]);
    for (let i = 0; i < 50 && !fs.existsSync(out); i++) execFileSync("sleep", ["0.1"]);
    expect(fs.readFileSync(out, "utf-8")).not.toContain("CODECAST_NO_MEMORY=");
    expect(globalEnv()).not.toContain("CODECAST_NO_MEMORY");
  });

  test("a person's own switch, with no flag beside it, stays", () => {
    tmux(["new-session", "-d", "-s", "seed"], { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    scrubQuietLeakSync(["-S", sock, "-f", "/dev/null", "new-session", "-d", "-s", "pane"], (a) => run(a));
    expect(globalEnv()).toContain("CLAUDE_CODE_DISABLE_AUTO_MEMORY=1");
  });

  test("the async driver clears it too, and a server that is not running is no error", async () => {
    await scrubQuietLeak(["-S", sock, "new-session", "-d", "-s", "p"], async (a) => run(a));
    tmux(["new-session", "-d", "-s", "seed"], QUIET_ENV);
    forgetQuietChecks();
    await scrubQuietLeak(["-S", sock, "-f", "/dev/null", "new-session", "-d", "-s", "p"], async (a) => run(a));
    expect(globalEnv()).not.toContain("CODECAST_NO_MEMORY");
  });

  test("the look costs one call, once in a while per server, and only before a pane opens", () => {
    const calls: string[] = [];
    const fake = (a: string[]) => { calls.push(a.join(" ")); return "PATH=/bin\n"; };
    const open = ["-S", "/s", "new-session", "-d", "-s", "p"];
    scrubQuietLeakSync(open, fake, 1_000);
    scrubQuietLeakSync(open, fake, 1_000 + QUIET_CHECK_MS - 1);
    scrubQuietLeakSync(["-S", "/s", "list-sessions"], fake, 99_000);
    expect(calls).toEqual(["-S /s show-environment -g"]);
    scrubQuietLeakSync(open, fake, 1_000 + QUIET_CHECK_MS);
    expect(calls).toHaveLength(2);
  });

  test("what the look adds to opening a pane", () => {
    tmux(["new-session", "-d", "-s", "seed"]);
    const N = 30;
    const time = (f: () => void) => { const t = process.hrtime.bigint(); for (let i = 0; i < N; i++) f(); return Number(process.hrtime.bigint() - t) / 1e6 / N; };
    const bare = time(() => run(["-S", sock, "show-environment", "-g"]));
    const open = ["-S", sock, "-f", "/dev/null", "new-session", "-d", "-s", "p"];
    const looked = time(() => { forgetQuietChecks(); scrubQuietLeakSync(open, (a) => run(a)); });
    console.log(`a look at the environment: ${looked.toFixed(1)} ms, a bare show-environment: ${bare.toFixed(1)} ms`);
    expect(looked).toBeLessThan(150);
  });
});
