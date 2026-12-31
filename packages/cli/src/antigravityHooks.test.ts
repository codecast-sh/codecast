import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  ANTIGRAVITY_STATUS_HOOK,
  ANTIGRAVITY_STATUS_HOOK_NAME,
  ANTIGRAVITY_TRAILER_HOOK,
  ANTIGRAVITY_TRAILER_HOOK_NAME,
  installAntigravitySessionTrailerHook,
  installAntigravityStatusHook,
  removeAntigravitySessionTrailerHook,
  removeAntigravityStatusHook,
} from "./antigravityHooks.js";
import { sessionTrailerHookOutput } from "./sessionTrailer.js";
import {
  installStableHookAntigravity,
  removeStableHookAntigravity,
  wrapForClient,
} from "./stableContextHooks.js";
import { readInventory } from "./capabilities/inventory.js";

const temps: string[] = [];
const tempDir = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
const origHome = process.env.HOME;
const origConfigDir = process.env.CODECAST_CONFIG_DIR;
afterEach(() => {
  process.env.HOME = origHome;
  if (origConfigDir === undefined) delete process.env.CODECAST_CONFIG_DIR;
  else process.env.CODECAST_CONFIG_DIR = origConfigDir;
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("antigravity hooks", () => {
  test("wrapForClient formats antigravity SessionStart injectSteps protojson", () => {
    const out = JSON.parse(wrapForClient("antigravity", "hello context"));
    expect(out).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: "hello context" } }],
    });
  });

  test("installers no-op without ~/.gemini/antigravity-cli and merge/clean hooks.json when present", () => {
    const home = tempDir("agy-hooks-");
    process.env.HOME = home;
    process.env.CODECAST_CONFIG_DIR = path.join(home, ".codecast");

    installStableHookAntigravity();
    installAntigravityStatusHook(home);
    installAntigravitySessionTrailerHook(home);
    expect(fs.existsSync(path.join(home, ".gemini", "config", "hooks.json"))).toBe(false);

    fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".gemini", "config", "hooks.json"),
      JSON.stringify({ "user-hook": { Stop: [{ type: "command", command: "./keep.sh" }] } }, null, 2),
    );

    installStableHookAntigravity();
    installAntigravityStatusHook(home);
    installAntigravitySessionTrailerHook(home);

    const hooks = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "config", "hooks.json"), "utf-8"));
    expect(hooks["user-hook"]).toBeDefined();
    expect(hooks["codecast-stable"].SessionStart[0].command).toContain("stable-feed-antigravity.sh");
    expect(hooks[ANTIGRAVITY_STATUS_HOOK_NAME].PreInvocation[0].command).toContain("antigravity-status.sh");
    expect(hooks[ANTIGRAVITY_STATUS_HOOK_NAME].Stop[0].command).toContain("antigravity-status.sh");
    expect(hooks[ANTIGRAVITY_TRAILER_HOOK_NAME].PreToolUse[0].matcher).toBe("run_command");

    // Capability inventory reads Antigravity hooks, skills, and MCP servers.
    fs.mkdirSync(path.join(home, ".gemini", "skills", "demo-skill"), { recursive: true });
    fs.writeFileSync(path.join(home, ".gemini", "skills", "demo-skill", "SKILL.md"), "---\nname: demo-skill\ndescription: demo\n---\n");
    fs.writeFileSync(
      path.join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { docs: { command: "npx", args: ["docs-mcp"] } } }),
    );
    const inv = readInventory(home);
    const agyItems = inv.items.filter((i) => i.client === "antigravity");
    expect(agyItems.some((i) => i.kind === "skill" && i.name === "demo-skill")).toBe(true);
    expect(agyItems.some((i) => i.kind === "mcp" && i.name === "docs")).toBe(true);
    expect(agyItems.some((i) => i.kind === "hook" && i.name.startsWith("SessionStart "))).toBe(true);
    expect(agyItems.some((i) => i.kind === "hook" && i.name.startsWith("PreInvocation "))).toBe(true);
    expect(agyItems.some((i) => i.kind === "hook" && i.name.startsWith("PreToolUse "))).toBe(true);

    removeStableHookAntigravity();
    removeAntigravityStatusHook(home);
    removeAntigravitySessionTrailerHook(home);
    const cleaned = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "config", "hooks.json"), "utf-8"));
    expect(cleaned).toEqual({ "user-hook": { Stop: [{ type: "command", command: "./keep.sh" }] } });
  });

  test("status hook script writes working on PreInvocation and idle on Stop with valid JSON stdout", () => {
    const home = tempDir("agy-status-run-");
    const ccDir = path.join(home, ".codecast");
    fs.mkdirSync(ccDir, { recursive: true });
    const script = path.join(home, "antigravity-status.sh");
    fs.writeFileSync(script, ANTIGRAVITY_STATUS_HOOK, { mode: 0o755 });
    const sid = "c0188cfd-10da-44b7-b9f6-9ae9115065d0";

    const out1 = execFileSync("bash", [script], {
      input: JSON.stringify({ conversationId: sid, hookEventName: "PreInvocation", invocationNum: 0 }),
      env: { ...process.env, HOME: home, CODECAST_DIR: ccDir, CODECAST_CONFIG_DIR: ccDir },
      encoding: "utf-8",
    });
    expect(JSON.parse(out1)).toEqual({});
    expect(JSON.parse(fs.readFileSync(path.join(ccDir, "agent-status", `${sid}.json`), "utf-8")).status).toBe("working");

    const out2 = execFileSync("bash", [script], {
      input: JSON.stringify({ conversationId: sid, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }),
      env: { ...process.env, HOME: home, CODECAST_DIR: ccDir, CODECAST_CONFIG_DIR: ccDir },
      encoding: "utf-8",
    });
    expect(JSON.parse(out2)).toEqual({});
    const stop2 = JSON.parse(fs.readFileSync(path.join(ccDir, "agent-status", `${sid}.json`), "utf-8"));
    expect(stop2.status).toBe("idle");
    expect(stop2.message).toBeUndefined();

    // fullyIdle: true tags antigravity:fully_idle so the daemon doesn't invent waiting from the lagging DB row.
    const out3 = execFileSync("bash", [script], {
      input: JSON.stringify({ conversationId: sid, hookEventName: "Stop", fullyIdle: true, terminationReason: "NO_TOOL_CALL" }),
      env: { ...process.env, HOME: home, CODECAST_DIR: ccDir, CODECAST_CONFIG_DIR: ccDir },
      encoding: "utf-8",
    });
    expect(JSON.parse(out3)).toEqual({});
    const stop3 = JSON.parse(fs.readFileSync(path.join(ccDir, "agent-status", `${sid}.json`), "utf-8"));
    expect(stop3.status).toBe("idle");
    expect(stop3.message).toBe("antigravity:fully_idle");

    // fullyIdle: false leaves message unset so the daemon resolves open tasks -> waiting.
    const out4 = execFileSync("bash", [script], {
      input: JSON.stringify({ conversationId: sid, hookEventName: "Stop", fullyIdle: false, terminationReason: "NO_TOOL_CALL" }),
      env: { ...process.env, HOME: home, CODECAST_DIR: ccDir, CODECAST_CONFIG_DIR: ccDir },
      encoding: "utf-8",
    });
    expect(JSON.parse(out4)).toEqual({});
    const stop4 = JSON.parse(fs.readFileSync(path.join(ccDir, "agent-status", `${sid}.json`), "utf-8"));
    expect(stop4.status).toBe("idle");
    expect(stop4.message).toBeUndefined();

    // USER_CANCELED tags antigravity:user_canceled even if fullyIdle is false.
    const out5 = execFileSync("bash", [script], {
      input: JSON.stringify({ conversationId: sid, hookEventName: "Stop", fullyIdle: false, terminationReason: "USER_CANCELED" }),
      env: { ...process.env, HOME: home, CODECAST_DIR: ccDir, CODECAST_CONFIG_DIR: ccDir },
      encoding: "utf-8",
    });
    expect(JSON.parse(out5)).toEqual({});
    const stop5 = JSON.parse(fs.readFileSync(path.join(ccDir, "agent-status", `${sid}.json`), "utf-8"));
    expect(stop5.status).toBe("idle");
    expect(stop5.message).toBe("antigravity:user_canceled");
  });

  test("sessionTrailerHookOutput rewrites agy PreToolUse run_command git commit into overwrite.CommandLine", async () => {
    const convId = "jx79m4hgj42800000000000000000000";
    const payload = JSON.stringify({
      conversationId: "c0188cfd-10da-44b7-b9f6-9ae9115065d0",
      cwd: "/repo",
      hookEventName: "PreToolUse",
      toolCall: { id: "t1", name: "run_command", args: { CommandLine: 'git commit -m "fix bug"' } },
    });
    const out = await sessionTrailerHookOutput(payload, {
      env: {},
      configEnabled: () => true,
      repoSetting: () => null,
      gitTakesTrailer: () => true,
      conversationFor: async () => convId,
      teamVisible: async () => true,
      webUrl: "https://codecast.sh",
      log: () => {},
    });
    const parsed = JSON.parse(out);
    expect(parsed.decision).toBe("allow");
    expect(parsed.overwrite.CommandLine).toContain("--trailer 'Codecast-Session:");
    expect(parsed.overwrite.CommandLine).toContain(convId);
  });

  test("trailer hook script prints {} and exits 0 for non-commit run_command", () => {
    const home = tempDir("agy-trailer-run-");
    const script = path.join(home, "antigravity-session-trailer.sh");
    fs.writeFileSync(script, ANTIGRAVITY_TRAILER_HOOK, { mode: 0o755 });
    const out = execFileSync("bash", [script], {
      input: JSON.stringify({ toolCall: { args: { CommandLine: "git status" }, id: "t1", name: "run_command" } }),
      env: { ...process.env, HOME: home },
      encoding: "utf-8",
    });
    expect(JSON.parse(out)).toEqual({});
  });

  test("trailer hook script delegates to cast _session-trailer on agy's alphabetical key order", () => {
    const home = tempDir("agy-trailer-commit-");
    const binDir = path.join(home, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const script = path.join(home, "antigravity-session-trailer.sh");
    fs.writeFileSync(script, ANTIGRAVITY_TRAILER_HOOK, { mode: 0o755 });
    const stubCast = path.join(binDir, "cast");
    fs.writeFileSync(
      stubCast,
      `#!/bin/bash\n[ "$1" = "_session-trailer" ] && printf '{"decision":"allow","overwrite":{"CommandLine":"git commit --trailer Codecast-Session:test -m fix"}}\\n'\n`,
      { mode: 0o755 },
    );
    // agy emits protojson keys alphabetically: args comes BEFORE name.
    const payload = JSON.stringify({
      conversationId: "c0188cfd-10da-44b7-b9f6-9ae9115065d0",
      cwd: "/repo",
      hookEventName: "PreToolUse",
      toolCall: { args: { CommandLine: 'git commit -m "fix"' }, id: "t1", name: "run_command" },
    });
    const out = execFileSync("bash", [script], {
      input: payload,
      env: { ...process.env, HOME: home, PATH: `${binDir}:${process.env.PATH ?? ""}` },
      encoding: "utf-8",
    });
    const parsed = JSON.parse(out);
    expect(parsed.decision).toBe("allow");
    expect(parsed.overwrite.CommandLine).toContain("Codecast-Session:test");
  });
});
