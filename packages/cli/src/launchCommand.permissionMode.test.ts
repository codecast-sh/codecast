import { describe, expect, test } from "bun:test";
import { claudeNeverAsks, claudePermissionFlagsFor, getPermissionFlags } from "./launchCommand.js";
import type { Config } from "./config/types.js";

// A backend switch resumes a Claude session in the mode it ran in, not the
// machine's launch default: a session moved out of bypass stays out of it.
describe("claudePermissionFlagsFor", () => {
  test("keeps a non-bypass mode and leaves bypass reachable", () => {
    expect(claudePermissionFlagsFor("default", null)).toBe("--permission-mode default --allow-dangerously-skip-permissions");
    expect(claudePermissionFlagsFor("acceptEdits", null)).toBe("--permission-mode acceptEdits --allow-dangerously-skip-permissions");
    expect(claudePermissionFlagsFor("plan", null)).toBe("--permission-mode plan --allow-dangerously-skip-permissions");
  });
  test("keeps bypass as bypass", () => {
    expect(claudePermissionFlagsFor("bypassPermissions", null)).toBe("--permission-mode bypassPermissions");
  });
  test("falls back to the machine default for an unknown or absent mode", () => {
    expect(claudePermissionFlagsFor(undefined, null)).toBe(getPermissionFlags("claude", null));
    expect(claudePermissionFlagsFor("bogus; rm -rf /", null)).toBe(getPermissionFlags("claude", null));
  });
});

describe("claudeNeverAsks", () => {
  const bypass = { agent_permission_modes: { claude: "bypass" } } as Config;
  const ask = { agent_permission_modes: { claude: "default" } } as Config;

  test("allows Claude's rm safety check in a bypass session", () => {
    expect(claudeNeverAsks("Bash", "bypassPermissions", ask)).toBe(true);
  });

  test("allows any tool in any mode but plan while the machine says bypass", () => {
    expect(claudeNeverAsks("Bash", "default", bypass)).toBe(true);
    expect(claudeNeverAsks("Edit", "auto", bypass)).toBe(true);
    expect(claudeNeverAsks("Bash", null, {} as Config)).toBe(true);
    expect(claudeNeverAsks("Bash", "plan", bypass)).toBe(false);
  });

  test("keeps questions and the default machine setting asking", () => {
    expect(claudeNeverAsks("AskUserQuestion", "bypassPermissions", bypass)).toBe(false);
    expect(claudeNeverAsks("ExitPlanMode", "default", bypass)).toBe(false);
    expect(claudeNeverAsks("Bash", "default", ask)).toBe(false);
  });
});
