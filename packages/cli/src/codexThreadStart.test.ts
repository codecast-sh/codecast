import { describe, expect, test } from "bun:test";
import { bindCodexThread, createCodexThread, type CodexThreadBindDeps, type CodexThreadStartDeps } from "./codexThreadStart.js";
import { profileServerMessage } from "./codexProfileServers.js";
import type { ResolvedCodexProfile } from "./codexProfileLaunch.js";
import { gateNoMemory } from "./noMemoryLaunch.js";
import { noMemorySwitches } from "@codecast/shared/contracts/noMemoryLaunch";

const profile: ResolvedCodexProfile = { id: "work", model: "gpt-x", home: "/h/work", homeKind: "profile" };
const gate = (noMemory: boolean) => gateNoMemory(null, "conv1", "codex", () => {}, { known: { no_memory: noMemory } });
const memory = await gate(false);
const base = { memory, conversationId: "conv1", profile: null, cwd: "/repo", sandbox: "danger-full-access", approvalPolicy: "never" } as const;

function harness(over: Partial<CodexThreadStartDeps> & { params?: unknown[]; recorded?: unknown[] } = {}) {
  const logs: string[] = [];
  const params: unknown[] = over.params ?? [];
  const recorded: unknown[] = over.recorded ?? [];
  const deps: CodexThreadStartDeps = {
    log: (l) => logs.push(l),
    ready: async () => ({ threadStart: async (p: unknown) => { params.push(p); return { thread: { id: "thread-1234567890" } } as never; } }),
    buildContext: async () => undefined,
    startThenRecord: async (start, record) => { const r = await start(); record?.(); return r; },
    recordContext: (id, data) => { recorded.push([id, data]); },
    ...over,
  };
  return { deps, logs, params, recorded };
}

describe("createCodexThread", () => {
  test("starts a thread with the launch's cwd, permissions, model and a known effort", async () => {
    const h = harness();
    const out = await createCodexThread(h.deps, { ...base, model: "gpt-x", effort: "high" });
    expect(out).toEqual({ ok: true, threadId: "thread-1234567890" });
    expect(h.params).toEqual([{ cwd: "/repo", sandbox: "danger-full-access", approvalPolicy: "never", model: "gpt-x", config: { model_reasoning_effort: "high" } }]);
  });

  test("leaves out an effort the client does not know and a model nobody named", async () => {
    const h = harness();
    await createCodexThread(h.deps, { ...base, effort: "plaid" });
    expect(h.params).toEqual([{ cwd: "/repo", sandbox: "danger-full-access", approvalPolicy: "never" }]);
  });

  test("a start without memory gets the switches beside its effort, and the context block of a session without memory", async () => {
    const asked: boolean[] = [];
    const h = harness({ buildContext: async (_cwd, _conversation, noMemory) => { asked.push(noMemory); return undefined; } });
    await createCodexThread(h.deps, { ...base, effort: "high", memory: await gate(true) });
    await createCodexThread(h.deps, base);
    const switches = noMemorySwitches("codex").threadConfig;
    expect(Object.keys(switches ?? {}).length).toBeGreaterThan(0);
    expect((h.params as Array<{ config?: unknown }>).map((p) => p.config)).toEqual([{ model_reasoning_effort: "high", ...switches }, undefined]);
    expect(asked).toEqual([true, false]);
  });

  test("the stable context rides the thread and is recorded only after the thread started", async () => {
    const order: string[] = [];
    const h = harness({
      buildContext: async () => ({ text: "ctx", data: { items: 1 } }),
      startThenRecord: async (start, record) => { const r = await start(); order.push("started"); record?.(); return r; },
      recordContext: (id) => { order.push(`recorded ${id}`); },
    });
    await createCodexThread(h.deps, base);
    expect((h.params[0] as { developerInstructions?: string }).developerInstructions).toBe("ctx");
    expect(order).toEqual(["started", "recorded conv1"]);
  });

  test("no context is recorded for a start with no conversation", async () => {
    const h = harness({ buildContext: async () => ({ text: "ctx", data: {} }) });
    await createCodexThread(h.deps, { ...base, conversationId: undefined });
    expect(h.recorded).toEqual([]);
  });

  test("a profile with no server is an error that names no fallback, with the server's own reason when it gave one", async () => {
    const none = await createCodexThread(harness({ ready: async () => null }).deps, { ...base, profile });
    expect(none).toEqual({ ok: false, profileError: profileServerMessage("work") });
    const reason = await createCodexThread(harness({ ready: async () => { throw new Error("home is signed out"); } }).deps, { ...base, profile });
    expect(reason).toEqual({ ok: false, profileError: "home is signed out" });
  });

  test("a start with no profile and no server falls back as before, and a failed login refresh is only logged", async () => {
    const h = harness({ ready: async () => { throw new Error("refresh failed"); } });
    expect(await createCodexThread(h.deps, base)).toEqual({ ok: false });
    expect(h.logs.join("\n")).toContain("login refresh before session start failed: refresh failed");
  });

  test("a thread that cannot start is logged and answered as not started, under a profile too", async () => {
    const ready = async () => ({ threadStart: async () => { throw new Error("boom"); } });
    for (const p of [null, profile]) {
      const h = harness({ ready });
      expect(await createCodexThread(h.deps, { ...base, profile: p })).toEqual({ ok: false });
      expect(h.logs.join("\n")).toContain("thread pre-create failed, falling back: boom");
    }
  });
});

function bindHarness(withSync = true) {
  const calls: string[] = [];
  const ok = (name: string) => async (...args: unknown[]) => { calls.push(`${name} ${args.map((a) => (typeof a === "number" ? "pid" : String(a))).join(" ")}`); };
  const failures: unknown[] = [];
  const deps: CodexThreadBindDeps = {
    log: () => {},
    register: (c, t, o) => { calls.push(`register ${c} ${t} ${o.cwd} ${o.approvalPolicy} ${o.sandbox} ${o.persist}`); },
    sync: withSync ? { claimSession: ok("claim"), markSessionActive: ok("active"), registerManagedSession: ok("managed"), updateSessionAgentStatus: ok("status") } as never : undefined,
    heartbeat: (id) => { calls.push(`heartbeat ${id}`); },
    onFailure: (e) => { failures.push(e); },
  };
  return { deps, calls, failures };
}

describe("bindCodexThread", () => {
  test("registers the thread, claims the session and starts a managed session's heartbeat", () => {
    const h = bindHarness();
    bindCodexThread(h.deps, { conversationId: "conv1", threadId: "t1", cwd: "/repo", approvalPolicy: "never", sandbox: "danger-full-access", managedSessionId: "t1" });
    expect(h.calls).toEqual([
      "register conv1 t1 /repo never danger-full-access true",
      "claim conv1",
      "active conv1",
      "managed t1 pid undefined conv1",
      "status conv1 connected",
      "heartbeat t1",
    ]);
  });

  test("a start with no managed session id only registers and claims", () => {
    const h = bindHarness();
    bindCodexThread(h.deps, { conversationId: "conv1", threadId: "t1", approvalPolicy: "never", sandbox: "danger-full-access" });
    expect(h.calls).toEqual(["register conv1 t1 undefined never danger-full-access true", "claim conv1"]);
  });

  test("with no server connection it still registers, and a refused write goes to onFailure", async () => {
    const none = bindHarness(false);
    bindCodexThread(none.deps, { conversationId: "conv1", threadId: "t1", approvalPolicy: "never", sandbox: "danger-full-access", managedSessionId: "t1" });
    expect(none.calls).toEqual(["register conv1 t1 undefined never danger-full-access true"]);
    const h = bindHarness();
    h.deps.sync!.claimSession = async () => { throw new Error("offline"); };
    bindCodexThread(h.deps, { conversationId: "conv1", threadId: "t1", approvalPolicy: "never", sandbox: "danger-full-access" });
    await Promise.resolve();
    await Promise.resolve();
    expect((h.failures[0] as Error).message).toBe("offline");
  });
});
