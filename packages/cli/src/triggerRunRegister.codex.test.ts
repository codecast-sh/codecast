import { describe, expect, test } from "bun:test";
import { triggerRunRegistrar } from "./triggerRunRegister.js";

// A run under a Codex profile has a Codex session (its thread) that carries the profile it started under.
function registrar() {
  const created: any[] = [];
  const register = triggerRunRegistrar({
    syncService: { createConversation: async (p: any) => { created.push(structuredClone(p)); return "conv-1"; } } as any,
    config: () => ({ user_id: "users_owner" }) as any,
    gitInfo: async () => undefined,
    log: () => {},
  });
  return { register, created };
}

describe("registering a run", () => {
  test("a Codex profile run is a codex session carrying its profile and model, and no Claude flags", async () => {
    const { register, created } = registrar();
    expect(await register({ taskId: "task1", sessionId: "thread-1", cwd: "/tmp/repo", prompt: "do it", codex: { profile: "work", model: "gpt-x" } })).toBe("conv-1");
    expect(created[0]).toMatchObject({ agentType: "codex", sessionId: "thread-1", agentTaskId: "task1", codexProfile: "work", codexProfileModel: "gpt-x", runsInParent: false });
    expect(created[0].cliFlags).toBeUndefined();
  });

  test("a pane run is still a claude session with the print flags, and no profile", async () => {
    const { register, created } = registrar();
    await register({ taskId: "task1", sessionId: "uuid-1", cwd: "/tmp/repo", prompt: "do it" });
    expect(created[0]).toMatchObject({ agentType: "claude_code", cliFlags: "--dangerously-skip-permissions --print" });
    expect(created[0].codexProfile).toBeUndefined();
  });
});
