import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { matchStartedConversation } from "./sessionProcessMatcher";
import { functionBlock } from "./test-helpers/sourceRegion";

const source = readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");

function fixture(triggerRuns: string[] = []) {
  const startedSessionTmux = new Map([
    ["call", { agentType: "claude", sessionId: "assigned", tmuxSession: "call-pane", projectPath: "/repo", startedAt: 0 }],
    ["other", { agentType: "claude", sessionId: "other-session", tmuxSession: "other-pane", projectPath: "/repo", startedAt: 0 }],
  ]);
  const bindings: unknown[][] = [];
  const cache: Record<string, string> = {};
  let probes = 0;
  const deps = {
    startedSessionTmux,
    matchStartedConversation,
    triggerRunTaskId: (id: string) => triggerRuns.includes(id) ? "task" : undefined,
    findSessionProcess: async () => { probes++; throw new Error("ETIMEDOUT"); },
    sessionProcessCache: new Map(),
    findTmuxPaneForTty: async () => { probes++; throw new Error("ETIMEDOUT"); },
    cacheSessionProcess: () => {},
    log: () => {},
    saveConversationCache: (value: Record<string, string>) => Object.assign(cache, value),
    getGitInfo: async () => undefined,
    pushSessionIdBinding: async (...args: unknown[]) => { bindings.push(args); },
    registerManagedStartedSession: () => {},
    stopManagedSessionHeartbeat: () => {},
    deleteStartedSession: (id: string) => startedSessionTmux.delete(id),
  };
  const code = ["matchStartedStub", "adoptStartedStub"].map(name => functionBlock(source, name).text.replace(/^export /, "")).join("\n");
  const api = new Function(...Object.keys(deps), new Bun.Transpiler({ loader: "ts" }).transformSync(code) + "\nreturn { matchStartedStub, adoptStartedStub };")(...Object.values(deps));
  return { ...api, startedSessionTmux, cache, bindings, probes: () => probes };
}

describe("started transcript binding", () => {
  test("a delayed transcript binds to its original call without any terminal probe", async () => {
    const f = fixture();
    const match = await f.matchStartedStub("claude", "assigned", "/repo");
    expect(match).toEqual({ conversationId: "call" });
    const id = await f.adoptStartedStub("claude", match.conversationId, "assigned", "/repo", f.cache);
    expect(id).toBe("call");
    expect(f.cache.assigned).toBe("call");
    expect(f.bindings).toEqual([["call", "assigned", "/repo", undefined, undefined]]);
    expect(f.startedSessionTmux.has("call")).toBe(false);
    expect(f.startedSessionTmux.has("other")).toBe(true);
    expect(f.probes()).toBe(0);
  });

  test("other clients still discover a launch whose expected id was only a placeholder", async () => {
    const f = fixture();
    f.startedSessionTmux.clear();
    f.startedSessionTmux.set("codex-call", { agentType: "codex", sessionId: "placeholder", tmuxSession: "codex-pane", projectPath: "/repo", startedAt: Date.now() });
    expect(await f.matchStartedStub("codex", "real-thread", "/repo")).toEqual({ conversationId: "codex-call" });
  });

  // jx74a13, 2026-12-21: a tr-14185 run whose process probe failed under load took a person's session by cwd.
  test("a trigger run never takes a waiting session in the same checkout", async () => {
    const f = fixture(["run"]);
    f.startedSessionTmux.clear();
    f.startedSessionTmux.set("persons", { agentType: "claude", tmuxSession: "their-pane", projectPath: "/repo", startedAt: Date.now() } as any);
    expect(await f.matchStartedStub("claude", "someone-else", "/repo")).toEqual({ conversationId: "persons" });
    expect(await f.matchStartedStub("claude", "run", "/repo")).toBeNull();
  });

  test("a transcript from another client cannot take the assigned call", async () => {
    const f = fixture();
    expect(await f.matchStartedStub("codex", "assigned", "/repo")).toBeNull();
    expect(f.bindings).toEqual([]);
  });
});
