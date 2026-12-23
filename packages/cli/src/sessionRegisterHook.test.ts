import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SESSION_REGISTER_HOOK } from "./sessionRegisterHook.js";
import { declareSpawnParent, declaredSpawnParent } from "./spawnParents.js";

let home: string;
let hookFile: string;
let bin: string;

function run(payload: Record<string, unknown>, extraEnv: Record<string, string> = {}): void {
  execFileSync("bash", [hookFile], {
    input: JSON.stringify(payload),
    env: { ...process.env, CODECAST_SDK_SESSION: "", HOME: home, CODECAST_DIR: path.join(home, ".codecast"), PATH: `${bin}:${process.env.PATH}`, ...extraEnv },
  });
}

function claim(sessionId: string): { pid: number; tty: string; launch_token: string } {
  return JSON.parse(fs.readFileSync(path.join(home, ".codecast", "session-registry", `${sessionId}.json`), "utf-8"));
}

beforeAll(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-session-register-"));
  hookFile = path.join(home, "session-register.sh");
  fs.writeFileSync(hookFile, SESSION_REGISTER_HOOK, { mode: 0o755 });
  bin = path.join(home, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "python3"), "#!/bin/sh\necho PYTHON_CALLED >&2\nexit 1\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh
if [ "$1" = "-o" ] && [ "$2" = "comm=" ]; then echo claude; exit 0; fi
if [ "$1" = "-o" ] && [ "$2" = "ppid=" ]; then echo 1; exit 0; fi
if [ "$1" = "-o" ] && [ "$2" = "tty=" ]; then echo ttys001; exit 0; fi
exit 0
`, { mode: 0o755 });
});

test("a session on the SDK backend writes no claim: it has no terminal", () => {
  run({ session_id: "sdk-sess", hook_event_name: "SessionStart" }, { CODECAST_SDK_SESSION: "1" });
  expect(fs.existsSync(path.join(home, ".codecast", "session-registry", "sdk-sess.json"))).toBe(false);
  run({ session_id: "tty-sess", hook_event_name: "SessionStart" });
  expect(claim("tty-sess").tty).toBe("ttys001");
});

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("session-register hook", () => {
  test("writes a claim from session_id without python3", () => {
    run({ session_id: "reg-1", hook_event_name: "UserPromptSubmit" });
    const c = claim("reg-1");
    expect(c.tty).toBe("ttys001");
    expect(typeof c.pid).toBe("number");
    expect(c.pid).toBeGreaterThan(0);
  });

  test("a hook killed mid-write leaves the claim before it whole", () => {
    run({ session_id: "reg-killed", hook_event_name: "SessionStart" });
    const before = claim("reg-killed");
    // No file may grow: the shell opens its target, then dies on the first byte it writes.
    const killed = spawnSync("bash", ["-c", 'ulimit -f 0; exec bash "$0"', hookFile], {
      input: JSON.stringify({ session_id: "reg-killed", hook_event_name: "SessionStart" }),
      env: { ...process.env, CODECAST_SDK_SESSION: "", HOME: home, CODECAST_DIR: path.join(home, ".codecast"), PATH: `${bin}:${process.env.PATH}` },
    });
    expect(killed.status).not.toBe(0);
    expect(claim("reg-killed")).toEqual(before);
  });

  test("accepts grok camelCase sessionId", () => {
    run({ sessionId: "reg-camel", hook_event_name: "SessionStart" });
    expect(claim("reg-camel").tty).toBe("ttys001");
  });

  test("GROK_SESSION_ID fills in when the payload has no id", () => {
    run({ hook_event_name: "SessionStart" }, { GROK_SESSION_ID: "reg-env" });
    expect(claim("reg-env").tty).toBe("ttys001");
  });

  test("forwards the launch token", () => {
    run({ session_id: "reg-tok", hook_event_name: "SessionStart" }, { CODECAST_LAUNCH_TOKEN: "tok-abc" });
    expect(claim("reg-tok").launch_token).toBe("tok-abc");
  });

  test("a live claim is left alone on UserPromptSubmit", () => {
    const id = "reg-live";
    const dir = path.join(home, ".codecast", "session-registry");
    fs.mkdirSync(dir, { recursive: true });
    const existing = { pid: process.pid, tty: "ttys999", ts: 1, term: "test", launch_token: "old" };
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(existing));
    run({ session_id: id, hook_event_name: "UserPromptSubmit" });
    expect(claim(id)).toEqual(existing);
  });

  test("SessionStart takes the claim from a live older copy of the same session", () => {
    // A second `cast resume` of a session on a machine where yesterday's copy
    // still runs: the new process is the one deliveries must reach.
    const id = "reg-relaunch";
    const dir = path.join(home, ".codecast", "session-registry");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ pid: process.pid, tty: "ttys999", ts: 1, term: "test", launch_token: "" }));
    run({ session_id: id, hook_event_name: "SessionStart", source: "resume" });
    expect(claim(id).tty).toBe("ttys001");
  });

  test("a dead-pid claim is rewritten", () => {
    const id = "reg-dead";
    const dir = path.join(home, ".codecast", "session-registry");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ pid: 99999999, tty: "ttys000", ts: 1, term: "test", launch_token: "" }));
    run({ session_id: id, hook_event_name: "UserPromptSubmit" });
    expect(claim(id).tty).toBe("ttys001");
    expect(claim(id).pid).not.toBe(99999999);
  });

  test("keeps the session's own entrypoint out of the commands it runs", () => {
    const envFile = path.join(home, "session-env.sh");
    fs.writeFileSync(envFile, "");
    run({ session_id: "ep-1", hook_event_name: "SessionStart", source: "startup" }, { CLAUDE_ENV_FILE: envFile, CLAUDE_CODE_ENTRYPOINT: "sdk-ts" });
    const seen = execFileSync("bash", ["-c", `. "${envFile}"; echo "[\${CLAUDE_CODE_ENTRYPOINT:-}]"`], {
      env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: "sdk-ts" },
    }).toString().trim();
    expect(seen).toBe("[]");
  });

  test("Claude commands keep login setup without expanding aliases into function names", () => {
    const envFile = path.join(home, "alias-env.sh");
    run({ session_id: "alias-1", hook_event_name: "SessionStart", source: "resume" }, { CLAUDE_ENV_FILE: envFile, CODECAST_SDK_SESSION: "1" });
    const seen = execFileSync("bash", ["--noprofile", "--norc", "-c", `
      shopt -s expand_aliases
      alias g=git
      alias unalias=false
      export KEPT=ok PATH="/probe:$PATH"
      helper() { echo "$KEPT \${PATH%%:*}"; }
      (
        . "$1"
        eval 'g(){ git --version; }'
        type -t g
        type -t git
        helper
      )
      type -t g
    `, "bash", envFile], { encoding: "utf8" });
    expect(seen.trim()).toBe("function\nfile\nok /probe\nalias");
  });

  describe("headless run parent declaration", () => {
    const configDir = () => path.join(home, ".codecast");
    const headless = (id: string, env: Record<string, string>) =>
      run({ session_id: id, hook_event_name: "SessionStart", source: "startup" }, { CODECAST_DIR: "", CODECAST_CONVERSATION_ID: "", CLAUDE_CODE_ENTRYPOINT: "", ...env });

    test("names the conversation the run inherited", () => {
      headless("hl-1", { CODECAST_CONVERSATION_ID: "jx7parent", CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
      expect(declaredSpawnParent(configDir(), "hl-1")).toEqual({ conversationId: "jx7parent" });
    });

    test("an interactive session declares nothing, even with a conversation id of its own", () => {
      headless("hl-2", { CODECAST_CONVERSATION_ID: "jx7self", CLAUDE_CODE_ENTRYPOINT: "cli" });
      expect(declaredSpawnParent(configDir(), "hl-2")).toBeNull();
    });

    test("a run started outside any codecast session declares nothing", () => {
      headless("hl-3", { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
      expect(declaredSpawnParent(configDir(), "hl-3")).toBeNull();
    });

    test("an Agent SDK run declares too", () => {
      headless("hl-5", { CODECAST_CONVERSATION_ID: "jx7parent", CLAUDE_CODE_ENTRYPOINT: "sdk-py" });
      expect(declaredSpawnParent(configDir(), "hl-5")).toEqual({ conversationId: "jx7parent" });
    });

    test("a resumed headless run declares nothing", () => {
      run({ session_id: "hl-6", hook_event_name: "SessionStart", source: "resume" }, { CODECAST_CONVERSATION_ID: "jx7parent", CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
      expect(declaredSpawnParent(configDir(), "hl-6")).toBeNull();
    });

    test("a declaration cast exec wrote first wins", () => {
      declareSpawnParent(configDir(), "hl-4", "caller-session");
      headless("hl-4", { CODECAST_CONVERSATION_ID: "jx7parent", CLAUDE_CODE_ENTRYPOINT: "sdk-cli" });
      expect(declaredSpawnParent(configDir(), "hl-4")).toEqual({ sessionId: "caller-session" });
    });
  });
});
