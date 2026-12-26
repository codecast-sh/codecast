import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SESSION_NAMING_ENV_VARS, dropSessionNames, AGENT_SCRUBBED_ENV_VARS } from "./agentEnv.js";
import { callerHeaders } from "@codecast/shared/contracts/memoryCaller";
import { sessionIdFromEnv, SESSION_ID_KEYS } from "./sessionIdentity.js";

// The daemon belongs to no session: started from inside a Codex or managed
// session it would otherwise name that agent in every call it makes.

describe("what the daemon drops from its own environment", () => {
  const env = () => ({
    CODEX_THREAD_ID: "codex-1", CODEX_SESSION_ID: "codex-2", GROK_SESSION_ID: "grok-1", ANTIGRAVITY_CONVERSATION_ID: "ag-1",
    CODECAST_SESSION_ID: "cc-1", CODECAST_MANAGED_SESSION: "cc-2", CODECAST_CONVERSATION_ID: "conv-1", CODECAST_RUN_CONVERSATION_ID: "run-1",
    CODECAST_LAUNCH_TOKEN: "tok", CODECAST_CLOUD: "1", PATH: "/usr/bin", HOME: "/home/x",
  } as Record<string, string | undefined>);

  test("every variable that names a session, and nothing else", () => {
    const out = dropSessionNames(env());
    expect(Object.keys(out).sort()).toEqual(["CODECAST_CLOUD", "CODECAST_LAUNCH_TOKEN", "HOME", "PATH"]);
  });

  test("the flag and switches of a session without memory whose shell started the daemon", () => {
    const from = { CODECAST_NO_MEMORY: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", GROK_MEMORY: "0", PATH: "/usr/bin" } as Record<string, string | undefined>;
    expect(dropSessionNames(from)).toEqual({ PATH: "/usr/bin" });
    // Without the flag the switch is the person's own setting.
    expect(dropSessionNames({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" })).toEqual({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
  });

  test("after it the daemon's own calls name no session", () => {
    const out = dropSessionNames(env());
    expect(sessionIdFromEnv(out as NodeJS.ProcessEnv)).toBeNull();
    expect(callerHeaders({ session: sessionIdFromEnv(out as NodeJS.ProcessEnv), conversation: out.CODECAST_CONVERSATION_ID })).toEqual({});
  });

  test("it covers each key the CLI reads a session from", () => {
    for (const key of SESSION_ID_KEYS) expect(SESSION_NAMING_ENV_VARS).toContain(key);
  });

  test("it is not among the markers `cast doctor` reports as leaks", () => {
    for (const key of SESSION_NAMING_ENV_VARS) expect((AGENT_SCRUBBED_ENV_VARS as readonly string[]).includes(key) && key !== "CLAUDE_CODE_SESSION_ID").toBe(false);
  });

  test("the daemon drops them where it cleans its own process environment", () => {
    const source = readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
    expect(source).toContain("nameUser(dropSessionNames(scrubAgentEnv(process.env)));");
  });
});
