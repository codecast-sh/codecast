import { NO_MEMORY_VARS } from "@codecast/shared/contracts/noMemoryLaunch";
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  AGENT_ENV_SCRUB,
  agentEnvScrub,
  AGENT_ENV_UNSET_SH,
  ensureClaudeSettingsPersistence,
  leakedTmuxGlobalMarkers,
  planClaudeSettingsPersistence,
  scrubAgentEnv,
  AGENT_SCRUBBED_ENV_VARS,
  cleanTmuxGlobalEnv,
  nameUser,
  osUserName,
  osUserHome,
  passwdHome,
  passwdName,
} from "./agentEnv.js";
import { buildWatchdogShellScript } from "./supervision.js";

// 2026-08-27: the tmux server and the launchd watchdog carried
// CLAUDE_CODE_CHILD_SESSION=1 from the Claude session that started them. Every
// daemon-launched claude inherited it, treated itself as a subagent and turned
// transcript saving off — no JSONL, discovery timed out, six threads stuck at
// 0 messages. Each consumer of the scrub list is pinned here.
describe("agent env scrub", () => {
  test("launch prefix drops every marker and pins persistence on", () => {
    for (const v of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID"]) {
      expect(AGENT_ENV_SCRUB).toContain(`-u ${v}`);
    }
    expect(AGENT_ENV_SCRUB).toContain("CLAUDE_CODE_FORCE_SESSION_PERSISTENCE=1");
    // Pane-content detection keys off this literal head (daemon.ts findLaunchLine).
    expect(AGENT_ENV_SCRUB.startsWith("env -u CLAUDECODE")).toBe(true);
  });

  test("scrubAgentEnv strips the markers and keeps the rest", () => {
    const env: Record<string, string | undefined> = { PATH: "/bin", CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_SESSION_ID: "abc", HOME: "/h" };
    scrubAgentEnv(env);
    expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
  });

  test("scrubAgentEnv drops another agent's delivery target: PASEO_AGENT_ID and every HERDR_ variable, not PASEO_HOME", () => {
    const env: Record<string, string | undefined> = { PATH: "/bin", PASEO_AGENT_ID: "a", PASEO_HOME: "/p", PASEO_CLI: "/x", HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: "/s", CODECAST_LAUNCH_TOKEN: "t" };
    scrubAgentEnv(env);
    expect(env).toEqual({ PATH: "/bin", PASEO_HOME: "/p", PASEO_CLI: "/x", CODECAST_LAUNCH_TOKEN: "t" });
  });

  test("watchdog script unsets the markers before anything else runs", () => {
    for (const isBinary of [true, false]) {
      const script = buildWatchdogShellScript({ isBinary, watchdogCommand: "cast _watchdog" });
      const lines = script.split("\n").filter((l) => l && !l.startsWith("#"));
      expect(lines[0]).toBe(AGENT_ENV_UNSET_SH);
    }
  });

  test("leakedTmuxGlobalMarkers reads `tmux show-environment -g` output", () => {
    expect(leakedTmuxGlobalMarkers("PATH=/bin\nCLAUDE_CODE_CHILD_SESSION=1\n-DISPLAY\n")).toEqual(["CLAUDE_CODE_CHILD_SESSION"]);
    expect(leakedTmuxGlobalMarkers("PATH=/bin\n")).toEqual([]);
  });
});

// The settings-level pin: ~/.claude/settings.json `env` applies to every
// claude on the machine (verified live 2026-08-28: an inherited
// CLAUDE_CODE_CHILD_SESSION no longer disables transcript saving). The daemon
// asserts it on boot, `cast doctor` re-asserts and reports it.
describe("claude settings persistence pin", () => {
  const PIN = '"CLAUDE_CODE_FORCE_SESSION_PERSISTENCE": "1"';

  test("no file: plans a fresh settings.json with just the pin", () => {
    const text = planClaudeSettingsPersistence(null)!;
    expect(JSON.parse(text)).toEqual({ env: { CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "1" } });
  });

  test("adds the pin to an existing env block, keeping the file's indent", () => {
    const text = planClaudeSettingsPersistence('{\n    "env": {\n        "A": "b"\n    },\n    "model": "opus"\n}\n')!;
    expect(JSON.parse(text)).toEqual({ env: { A: "b", CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "1" }, model: "opus" });
    expect(text).toContain('\n    "env"'); // 4-space indent preserved
    expect(text.endsWith("\n")).toBe(true);
  });

  test("creates the env block when the file has none", () => {
    const text = planClaudeSettingsPersistence('{\n  "model": "opus"\n}')!;
    expect(JSON.parse(text)).toEqual({ model: "opus", env: { CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "1" } });
    expect(text).toContain('\n  "env"'); // 2-space indent preserved
  });

  test("no-op when pinned, when authored to another value, and on junk", () => {
    expect(planClaudeSettingsPersistence(`{"env": {${PIN}}}`)).toBeNull();
    // An existing value — even an opt-out — is the user's, not ours to rewrite.
    expect(planClaudeSettingsPersistence('{"env": {"CLAUDE_CODE_FORCE_SESSION_PERSISTENCE": "0"}}')).toBeNull();
    expect(planClaudeSettingsPersistence("not json")).toBeNull();
    expect(planClaudeSettingsPersistence("[1,2]")).toBeNull();
  });

  test("ensureClaudeSettingsPersistence creates, then converges", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-pin-"));
    try {
      expect(ensureClaudeSettingsPersistence(home)).toBe("wrote");
      const file = path.join(home, ".claude", "settings.json");
      expect(JSON.parse(fs.readFileSync(file, "utf-8")).env.CLAUDE_CODE_FORCE_SESSION_PERSISTENCE).toBe("1");
      expect(ensureClaudeSettingsPersistence(home)).toBe("already-pinned");
      fs.writeFileSync(file, '{"env": {"CLAUDE_CODE_FORCE_SESSION_PERSISTENCE": ""}}');
      expect(ensureClaudeSettingsPersistence(home)).toBe("left-alone");
      fs.writeFileSync(file, "{broken");
      expect(ensureClaudeSettingsPersistence(home)).toBe("unparseable");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

test("a cloud host names itself in every agent launch; the laptop's launch line is unchanged", () => {
  expect(agentEnvScrub(true)).toBe(`${agentEnvScrub(false)} CODECAST_CLOUD=1`);
  expect(agentEnvScrub(true).startsWith("env -u CLAUDECODE")).toBe(true);
  // A precheck may be what started the tmux server: its trigger is not the pane's.
  expect(agentEnvScrub(false)).toContain(" -u CODECAST_TRIGGER_ID ");
  expect(agentEnvScrub(false)).not.toContain("CODECAST_CLOUD");
});

const me = execFileSync("id", ["-un"], { encoding: "utf-8" }).trim();

/** What `body` prints in a fresh process whose USER is `user`, unset when null, as cron starts one. */
function under(user: string | null, body: string): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.USER;
  if (user) env.USER = user;
  return execFileSync(process.execPath, ["-e", body], { cwd: import.meta.dir, env, encoding: "utf-8" }).trim();
}

describe.skipIf(process.platform === "win32")("osUserName", () => {
  test("names the user by uid, whatever USER says", () => {
    expect(osUserName()).toBe(me);
    const print = `console.log(require("./agentEnv.ts").osUserName())`;
    expect(under(null, print)).toBe(me);
    expect(under("someone-else", print)).toBe(me);
  });

  test("the user's home is the machine's answer, whatever HOME says", () => {
    const home = osUserHome();
    expect(home).toStartWith("/");
    const made = execFileSync(process.execPath, ["-e", `console.log(require("./agentEnv.ts").osUserHome())`], { cwd: import.meta.dir, encoding: "utf-8", env: { ...process.env, HOME: "/tmp/made-up" } });
    expect(made.trim()).toBe(home!);
  });

  test("a passwd line is matched on its uid alone, the first one winning", () => {
    const passwd = "root:x:0:0::/root:/bin/sh\nann:x:1000:1000::/home/ann:/bin/sh\nann2:x:1000:1000::/:/bin/sh\nbob:x:10:1000::/:/bin/sh\n";
    expect(passwdName(passwd, 1000)).toBe("ann");
    expect(passwdName(passwd, 10)).toBe("bob");
    expect(passwdName(passwd, 7)).toBeNull();
    expect(passwdHome("ann:x:1000:1000:Ann:/home/ann:/bin/bash\n", 1000)).toBe("/home/ann");
    expect(passwdHome("ann:********:501:20::0:0:Ann:/Users/ann:/bin/zsh\n", 501)).toBe("/Users/ann");
    expect(passwdHome("", 501)).toBeNull();
  });

  // A cast run from cron missed the unit and started a second daemon beside it, outside systemd and its memory limits (ct-116562).
  test.skipIf(process.platform !== "linux")("a command with no USER finds the system unit that runs this user's daemon", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-"));
    try {
      fs.writeFileSync(path.join(dir, "codecast-daemon.service"), `[Service]\nUser=${me}\nExecStart=/usr/local/bin/cast _daemon\n`);
      expect(under(null, `console.log(require("./systemdUnits.ts").findSystemDaemonUnit(undefined, ${JSON.stringify(dir)}))`)).toBe("codecast-daemon.service");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "linux")("a command with no USER reads linger for this user, so its agents keep their memory limits", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "linger-"));
    try {
      const read = `console.log(require("./memoryScope.ts").managerProblem(${JSON.stringify(dir)}))`;
      fs.writeFileSync(path.join(dir, me), "");
      expect(under(null, read)).toBe(under(me, read));
      expect(under(null, read)).not.toContain("Linger is off");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ccKeychain.ts repeats Claude Code's own rule for the keychain account, $USER first.
  test("nothing else in the CLI asks Bun for the username", () => {
    const reads = [...new Bun.Glob("**/*.ts").scanSync(import.meta.dir)]
      .filter((f) => !f.endsWith(".test.ts") && /userInfo\([^)]*\)\??\.username/.test(fs.readFileSync(path.join(import.meta.dir, f), "utf-8")));
    expect(reads.sort()).toEqual(["agentEnv.ts", "ccKeychain.ts"]);
  });

  // The daemon's tmux calls start the server, and its panes keep the environment they were started from.
  test("a daemon started with no USER names the user in every tmux call", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tmux-user-"));
    try {
      const log = path.join(dir, "calls");
      fs.writeFileSync(path.join(dir, "tmux"), `#!/bin/sh\necho "USER=$USER" >> ${log}\nexit 1\n`, { mode: 0o755 });
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, PATH: `${dir}:${process.env.PATH}` };
      delete env.USER;
      execFileSync(process.execPath, ["-e", `await require("./daemon.ts").tmuxSessionReapPlan("no-such-session"); process.exit(0)`], { cwd: import.meta.dir, env, encoding: "utf-8" });
      const calls = fs.readFileSync(log, "utf-8").trim().split("\n");
      expect(new Set(calls)).toEqual(new Set([`USER=${me}`]));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a tmux server already running gets the user's name, and loses every session marker, though each call may fail", () => {
    const calls: string[] = [];
    cleanTmuxGlobalEnv((args) => { calls.push(args.join(" ")); throw new Error("unknown variable"); }, "ann");
    expect(calls).toEqual(["show-environment -g", ...[...AGENT_SCRUBBED_ENV_VARS, "CODECAST_NO_MEMORY", "CODECAST_TRIGGER_ID"].map((v) => `set-environment -gu ${v}`), "set-environment -g USER ann"]);
  });

  test("a server that holds the flag of a session without memory loses it and the agents' switches, one that holds only a switch keeps it", () => {
    const run = (shown: string) => { const calls: string[] = []; cleanTmuxGlobalEnv((args) => { calls.push(args.join(" ")); return args[0] === "show-environment" ? shown : ""; }, "ann"); return calls; };
    const withFlag = run("USER=x\nCODECAST_NO_MEMORY=1\nCLAUDE_CODE_DISABLE_AUTO_MEMORY=1\n");
    for (const v of NO_MEMORY_VARS) expect(withFlag).toContain(`set-environment -gu ${v}`);
    expect(withFlag.filter((c) => c === "set-environment -gu CODECAST_NO_MEMORY")).toHaveLength(1);
    const own = run("CLAUDE_CODE_DISABLE_AUTO_MEMORY=1\n");
    expect(own).not.toContain("set-environment -gu CLAUDE_CODE_DISABLE_AUTO_MEMORY");
  });

  test("a USER already set is kept", () => {
    expect(nameUser({ USER: "someone-else" }).USER).toBe("someone-else");
    expect(nameUser<Record<string, string | undefined>>({}).USER).toBe(me);
  });
});
