// What the CLI sends with each plan version, so the server can decide (docs.create keeps each tool call id
// once and shows the newest call), and how it gives up on a refused token.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-sent-"));
process.env.CODECAST_DIR = dir;
const state = await import("./state.js");
const { PLAN_AUTH_TRIES, PLAN_AUTH_WAIT_MS, backfillPlanVersions, planAnswerOf, planBlocksOf, planCreateArgs, retryPendingPlans, syncPlanVersions } = await import("./versions.js");
const { AuthExpiredError, PlanDocGoneError } = await import("../syncRefusals.js");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "plan-sent-home-"));
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });

function recorder(conversations: Record<string, string> = {}) {
  const calls: any[] = [];
  const logs: string[] = [];
  const timers: { ms: number }[] = [];
  let clock = 1_000_000;
  let fail: (() => Error | undefined) | undefined;
  return {
    calls, logs, timers, conversations,
    failWith: (f: typeof fail) => { fail = f; },
    advance: (ms: number) => { clock += ms; },
    deps: {
      save: async (p: any) => { calls.push(p); const e = fail?.(); if (e) throw e; p.onDoc("doc-1"); return "plan-1"; },
      log: (m: string) => logs.push(m), now: () => clock, conversationIdOf: (id: string) => conversations[id],
      schedule: (_fn: () => void, ms: number) => { timers.push({ ms }); return { cancel: () => {} }; },
    },
  };
}
const block = (plan: string, toolUseId: string, at?: number) => ({ plan, toolUseId, occurrence: `occ-${toolUseId}`, at });
beforeEach(() => { fs.rmSync(path.join(dir, "plan-mode-cache.json"), { force: true }); state.loadPlanModeCache(); });

describe("a version goes with its tool call and the time of the call", () => {
  test("a block carries the call's time from the ingest, and the save gets both", async () => {
    const [b] = planBlocksOf([{ name: "ExitPlanMode", input: { plan: "# One" }, occurrence: "o", toolUseId: "toolu_1", at: 1_700_000_000_000 }]);
    expect(b).toMatchObject({ toolUseId: "toolu_1", at: 1_700_000_000_000 });
    const s = recorder();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [b] });
    expect(s.calls[0]).toMatchObject({ toolUseId: "toolu_1", calledAt: 1_700_000_000_000 });
  });

  test("the sweep reads the time from each transcript entry", async () => {
    const dirPath = path.join(home, ".claude", "projects", "-work-app");
    fs.mkdirSync(dirPath, { recursive: true });
    const entry = (id: string, plan: string, timestamp?: string) => JSON.stringify({ type: "assistant", ...(timestamp ? { timestamp } : {}), message: { role: "assistant", content: [{ type: "tool_use", id, name: "ExitPlanMode", input: { plan } }] } });
    fs.writeFileSync(path.join(dirPath, "a.jsonl"), [entry("toolu_1", "# One", "2026-12-20T10:00:00.000Z"), entry("toolu_2", "# Two", "2026-12-20T10:05:00.000Z")].join("\n") + "\n");
    fs.writeFileSync(path.join(dirPath, "b.jsonl"), entry("toolu_3", "# Three") + "\n");
    const s = recorder({ a: "ca", b: "cb" });
    await backfillPlanVersions({ ...s.deps, home, decodeProjectDirName: () => "/work/app", extractCwd: () => "/work/app" });
    const sent = Object.fromEntries(s.calls.map((c) => [c.toolUseId, c.calledAt]));
    expect(sent).toEqual({ toolu_2: Date.parse("2026-12-20T10:05:00.000Z"), toolu_3: undefined });
  });

  test("a save under a key always names the call and its time, 0 when the transcript gives none, so an older server refuses it", () => {
    const p = { sessionId: "s", planContent: "# One", projectPath: "/p", sourceFile: "exitplan/c1/", toolUseId: "toolu_1", calledAt: 5 };
    expect(planCreateArgs(p)).toMatchObject({ source: "plan_mode", conversation_id: "s", source_file: "exitplan/c1/", tool_use_id: "toolu_1", called_at: 5 });
    expect(planCreateArgs({ ...p, toolUseId: undefined, calledAt: undefined })).toMatchObject({ called_at: 0 });
    const keyless = planCreateArgs({ ...p, sourceFile: undefined });
    for (const field of ["source_file", "tool_use_id", "called_at"]) expect(keyless).not.toHaveProperty(field);
  });

  test("a secret in the plan is taken out before the text is sent, with a key and without", () => {
    const token = ["ghp", "0123456789abcdefghijklmnopqrstuvwxyz"].join("_");
    const p = { sessionId: "s", planContent: `# One\nuse ${token}`, sourceFile: "exitplan/c1/" };
    for (const args of [planCreateArgs(p), planCreateArgs({ ...p, sourceFile: undefined })]) {
      expect(args.content).toContain("# One");
      expect(args.content).not.toContain(token);
    }
  });

  test("the answer gives the plan's short id, an update's too, and a removed plan stops the save", () => {
    const seen: string[] = [];
    expect(planAnswerOf({ id: "d1", plan_short_id: "pl-1" }, (id) => seen.push(id))).toBe("pl-1");
    expect(seen).toEqual(["d1"]);
    expect(planAnswerOf({ id: "d1" })).toBeNull();
    expect(() => planAnswerOf({ gone: true })).toThrow(PlanDocGoneError);
  });

  test("a short id an update returns is kept for the tasks the session makes later", async () => {
    const s = recorder();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "toolu_1", 1)] });
    state.planModeVersions.get("c1")!.short = undefined;
    state.planModePlanMap.clear();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# Two", "toolu_2", 2)] });
    expect(state.planModePlanMap.get("s")).toBe("plan-1");
  });
});

describe("a refused token", () => {
  test("is looked at again a limited number of times, then the conversation is flagged for the next start", async () => {
    const s = recorder();
    s.failWith(() => new AuthExpiredError());
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "toolu_1", 1)] });
    for (let i = 0; i < PLAN_AUTH_TRIES + 5; i++) { s.advance(PLAN_AUTH_WAIT_MS); await retryPendingPlans(s.deps); }
    const st = state.planModeVersions.get("c1")!;
    expect(s.calls).toHaveLength(PLAN_AUTH_TRIES + 1);
    expect(st.pending).toBeUndefined();
    expect(st).toMatchObject({ unsaved: true, unsavedId: "toolu_1" });
    expect(s.logs.some((l) => l.startsWith("Gave up") && l.includes("refusals of the token"))).toBe(true);
    const timersBefore = s.timers.length;
    s.advance(PLAN_AUTH_WAIT_MS);
    await retryPendingPlans(s.deps);
    expect(s.timers).toHaveLength(timersBefore);
    expect(s.calls).toHaveLength(PLAN_AUTH_TRIES + 1);
  });

  test("a version that goes through before the limit is saved, and the count starts again for the next one", async () => {
    const s = recorder();
    let refusals = 0;
    s.failWith(() => (refusals++ < PLAN_AUTH_TRIES - 1 ? new AuthExpiredError() : undefined));
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "toolu_1", 1)] });
    for (let i = 0; i < PLAN_AUTH_TRIES; i++) { s.advance(PLAN_AUTH_WAIT_MS); await retryPendingPlans(s.deps); }
    expect(state.planModeVersions.get("c1")).toMatchObject({ short: "plan-1" });
    expect(state.planModeVersions.get("c1")?.unsaved).toBeUndefined();
  });
});

describe("the flag a version that never arrived leaves", () => {
  test("is cleared only by a save of that version, not by an older one of the same conversation read from another file", async () => {
    const s = recorder();
    s.failWith(() => new Error("down"));
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# Two", "toolu_2", 2)], sweep: true });
    expect(state.planModeVersions.get("c1")).toMatchObject({ unsaved: true, unsavedId: "toolu_2" });
    s.failWith(() => undefined);
    await syncPlanVersions(s.deps, { sessionId: "s-old", conversationId: "c1", blocks: [block("# Zero", "toolu_0", 0)], sweep: true });
    expect(s.calls.map((c) => c.toolUseId)).toEqual(["toolu_2", "toolu_0"]);
    expect(state.planModeVersions.get("c1")).toMatchObject({ unsaved: true, unsavedId: "toolu_2" });
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# Two", "toolu_2", 2)], sweep: true });
    expect(s.calls.map((c) => c.toolUseId)).toEqual(["toolu_2", "toolu_0", "toolu_2"]);
    expect(state.planModeVersions.get("c1")?.unsaved).toBeUndefined();
  });

  test("a version older than one already handled is recorded and not sent", async () => {
    const s = recorder();
    state.planModeVersions.set("c1", { ids: ["toolu_2"], short: "plan-1" });
    state.planIdOwner.set("toolu_2", "c1");
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "toolu_1", 1), block("# Two", "toolu_2", 2)] });
    expect(s.calls).toHaveLength(0);
    expect(state.planModeVersions.get("c1")?.ids).toEqual(["toolu_2", "toolu_1"]);
  });
});
