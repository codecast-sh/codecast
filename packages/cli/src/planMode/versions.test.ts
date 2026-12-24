import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-versions-"));
process.env.CODECAST_DIR = dir;
const state = await import("./state.js");
const { PLAN_RETRY_WAITS_MS, backfillPlanVersions, planBlocksOf, planSourceFile, syncPlanVersions } = await import("./versions.js");
const { AuthExpiredError } = await import("../syncRefusals.js");

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The server's side of docs.create for a plan_mode save, as docs.ts does it: a key it knows is an update (no short id), anything else a new doc and plan. */
function fakeServer() {
  const docs = new Map<string, string>();
  const plans: string[] = [];
  const calls: any[] = [];
  let fail: ((n: number) => Error | undefined) | undefined;
  let clock = 1_000_000;
  const save = async (p: any) => {
    calls.push(p);
    const err = fail?.(calls.length);
    if (err) throw err;
    if (p.sourceFile && docs.has(p.sourceFile)) { docs.set(p.sourceFile, p.planContent); return null; }
    const key = p.sourceFile ?? `anon-${docs.size}`;
    docs.set(key, p.planContent);
    plans.push(key);
    return `plan-${plans.length}`;
  };
  const logs: string[] = [];
  return {
    docs, plans, calls, logs, save,
    deps: { save, log: (m: string) => logs.push(m), now: () => clock },
    advance: (ms: number) => { clock += ms; },
    failWith: (f: typeof fail) => { fail = f; },
  };
}

const block = (plan: string, occurrence: string) => ({ plan, occurrence });
const cacheFile = () => JSON.parse(fs.readFileSync(path.join(dir, "plan-mode-cache.json"), "utf-8"));

beforeEach(() => {
  fs.rmSync(path.join(dir, "plan-mode-cache.json"), { force: true });
  state.loadPlanModeCache();
});

describe("plan versions", () => {
  test("a first version makes the plan under the conversation's key, and the short id is kept", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "sess-1", conversationId: "c1", blocks: [block("# One", "o1")], projectPath: "/p" });
    expect(s.calls).toEqual([{ sessionId: "sess-1", planContent: "# One", projectPath: "/p", sourceFile: planSourceFile("c1") }]);
    expect(state.planModePlanMap.get("sess-1")).toBe("plan-1");
    expect(state.planModeSynced.has("sess-1")).toBe(true);
  });

  test("a later version updates the same doc and plan, and keeps the short id the update does not return", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "sess-1", conversationId: "c1", blocks: [block("# One", "o1")] });
    await syncPlanVersions(s.deps, { sessionId: "sess-1", conversationId: "c1", blocks: [block("# Two", "o2")] });
    expect(s.plans).toHaveLength(1);
    expect(s.docs.get(planSourceFile("c1"))).toBe("# Two");
    expect(state.planModeVersions.get("c1")?.short).toBe("plan-1");
    expect(state.planModePlanMap.get("sess-1")).toBe("plan-1");
  });

  test("a session id the plan was not made under still finds the short id", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "sess-old", conversationId: "c1", blocks: [block("# One", "o1")] });
    await syncPlanVersions(s.deps, { sessionId: "sess-new", conversationId: "c1", blocks: [block("# Two", "o2")] });
    expect(state.planModePlanMap.get("sess-new")).toBe("plan-1");
    expect(s.plans).toHaveLength(1);
  });

  test("two versions in one read send only the newest", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1"), block("# Two", "o2")] });
    expect(s.calls.map((c) => c.planContent)).toEqual(["# Two"]);
  });

  test("a transcript read again sends nothing, in this process and after a restart", async () => {
    const s = fakeServer();
    const blocks = [block("# One", "o1"), block("# Two", "o2")];
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks });
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks });
    state.loadPlanModeCache();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks });
    expect(s.calls).toHaveLength(1);
  });

  test("a block read again alone does not rewind the plan to an older version", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1"), block("# Two", "o2")] });
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    expect(s.calls.map((c) => c.planContent)).toEqual(["# Two"]);
  });

  test("a session id the plan was not made under reads its short id without a plan block in the pass", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "sess-old", conversationId: "c1", blocks: [block("# One", "o1")] });
    await syncPlanVersions(s.deps, { sessionId: "sess-new", conversationId: "c1", blocks: [] });
    expect(state.planModePlanMap.get("sess-new")).toBe("plan-1");
  });

  test("the whole history seen again in one read under new occurrences sends nothing", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1"), block("# Two", "o2")] });
    await syncPlanVersions(s.deps, { sessionId: "s2", conversationId: "c1", blocks: [block("# One", "n1"), block("# Two", "n2")] });
    expect(s.calls).toHaveLength(1);
  });

  test("a third version equal to the first is a real version and is sent", async () => {
    const s = fakeServer();
    for (const [i, plan] of ["# One", "# Two", "# One"].entries()) await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block(plan, `o${i}`)] });
    expect(s.calls.map((c) => c.planContent)).toEqual(["# One", "# Two", "# One"]);
    expect(s.docs.get(planSourceFile("c1"))).toBe("# One");
  });

  test("a third version equal to the first is the newest of one read too", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1"), block("# Two", "o2"), block("# One", "o3")] });
    expect(s.calls.map((c) => c.planContent)).toEqual(["# One"]);
  });

  test("a version equal to the one the server holds is not sent again", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o2")] });
    expect(s.calls).toHaveLength(1);
  });

  test("a plan an older CLI saved (the synced list only) is left as it is", async () => {
    fs.writeFileSync(path.join(dir, "plan-mode-cache.json"), JSON.stringify({ synced: ["sess-old"], plans: { "sess-old": "plan-9" }, tasks: {} }));
    state.loadPlanModeCache();
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "sess-old", conversationId: "c1", blocks: [block("# Newer", "o9")] });
    expect(s.calls).toHaveLength(0);
    expect(state.planModePlanMap.get("sess-old")).toBe("plan-9");
  });

  test("a lost cache saves under the same key, so the server finds its doc and makes no second plan", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    fs.rmSync(path.join(dir, "plan-mode-cache.json"));
    state.loadPlanModeCache();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# Two", "o2")] });
    expect(s.plans).toHaveLength(1);
    expect(s.docs.get(planSourceFile("c1"))).toBe("# Two");
  });

  test("the cache file carries the versions and the retry", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    expect(cacheFile().versions.c1.occ).toEqual(["o1"]);
    expect(cacheFile().versions.c1.short).toBe("plan-1");
    expect(cacheFile().synced).toContain("s");
  });

  test("a pass with nothing new writes nothing", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    fs.rmSync(path.join(dir, "plan-mode-cache.json"));
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [] });
    expect(fs.existsSync(path.join(dir, "plan-mode-cache.json"))).toBe(false);
  });

  test("an ExitPlanMode without plan text names no version", () => {
    const tools = [
      { name: "ExitPlanMode", input: { planFilePath: "/home/u/.claude/plans/x.md" }, occurrence: "a" },
      { name: "ExitPlanMode", input: { plan: "   " }, occurrence: "b" },
      { name: "TaskCreate", input: { plan: "# no" }, occurrence: "c" },
      { name: "ExitPlanMode", input: { plan: "# Yes" }, occurrence: "d" },
    ];
    expect(planBlocksOf(tools)).toEqual([{ plan: "# Yes", occurrence: "d" }]);
    expect(planBlocksOf(undefined)).toEqual([]);
  });
});

describe("a fork", () => {
  test("its copy of the parent's history is not a plan of its own, and does not touch the parent's", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "parent", conversationId: "cp", blocks: [block("# One", "p1"), block("# Two", "p2")] });
    await syncPlanVersions(s.deps, { sessionId: "fork", conversationId: "cf", blocks: [block("# One", "f1"), block("# Two", "f2")] });
    expect(s.calls).toHaveLength(1);
    expect(s.docs.get(planSourceFile("cp"))).toBe("# Two");
    expect(s.docs.has(planSourceFile("cf"))).toBe(false);
  });

  test("a version the fork makes itself is its own plan, and the copies stay quiet when read again", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "parent", conversationId: "cp", blocks: [block("# One", "p1")] });
    await syncPlanVersions(s.deps, { sessionId: "fork", conversationId: "cf", blocks: [block("# One", "f1"), block("# Fork", "f2")] });
    expect(s.docs.get(planSourceFile("cf"))).toBe("# Fork");
    expect(s.docs.get(planSourceFile("cp"))).toBe("# One");
    await syncPlanVersions(s.deps, { sessionId: "fork", conversationId: "cf", blocks: [block("# One", "f1"), block("# Fork", "f2")] });
    expect(s.calls).toHaveLength(2);
  });
});

describe("a save that fails", () => {
  test("is tried again after its wait, without throwing and without the transcript's other blocks waiting", async () => {
    const s = fakeServer();
    s.failWith((n) => (n === 1 ? new Error("[Request ID: x] Server Error\nUncaught ConvexError: boom") : undefined));
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    expect(state.planModeSynced.has("s")).toBe(false);
    expect(state.planModeVersions.get("c1")?.pending?.attempts).toBe(1);
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [] });
    expect(s.calls).toHaveLength(1);
    s.advance(PLAN_RETRY_WAITS_MS[0]);
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [] });
    expect(s.calls).toHaveLength(2);
    expect(s.docs.get(planSourceFile("c1"))).toBe("# One");
    expect(state.planModeVersions.get("c1")?.pending).toBeUndefined();
    expect(state.planModeSynced.has("s")).toBe(true);
  });

  test("is kept across a restart", async () => {
    const s = fakeServer();
    s.failWith((n) => (n === 1 ? new Error("down") : undefined));
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    state.loadPlanModeCache();
    s.advance(PLAN_RETRY_WAITS_MS[0]);
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [] });
    expect(s.docs.get(planSourceFile("c1"))).toBe("# One");
  });

  test("is replaced by a newer version, which goes at once", async () => {
    const s = fakeServer();
    s.failWith((n) => (n === 1 ? new Error("down") : undefined));
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# Two", "o2")] });
    expect(s.calls.map((c) => c.planContent)).toEqual(["# One", "# Two"]);
    s.advance(PLAN_RETRY_WAITS_MS[0] * 10);
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [] });
    expect(s.calls).toHaveLength(2);
  });

  test("is dropped when the version it waits for comes round again as the newest, equal to what the server holds", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    s.failWith(() => new Error("down"));
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# Two", "o2")] });
    expect(state.planModeVersions.get("c1")?.pending).toBeDefined();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o3")] });
    expect(state.planModeVersions.get("c1")?.pending).toBeUndefined();
    expect(s.calls).toHaveLength(2);
  });

  test("is given up after the last wait, and a later version still goes", async () => {
    const s = fakeServer();
    s.failWith(() => new Error("down"));
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    for (const wait of PLAN_RETRY_WAITS_MS) {
      s.advance(wait);
      await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [] });
    }
    expect(s.calls).toHaveLength(PLAN_RETRY_WAITS_MS.length + 1);
    expect(state.planModeVersions.get("c1")?.pending).toBeUndefined();
    expect(s.logs.some((l) => l.startsWith("Gave up"))).toBe(true);
    s.advance(1e9);
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [] });
    expect(s.calls).toHaveLength(PLAN_RETRY_WAITS_MS.length + 1);
    s.failWith(() => undefined);
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# Two", "o2")] });
    expect(s.docs.get(planSourceFile("c1"))).toBe("# Two");
  });

  test("a refused token is not counted as a try", async () => {
    const s = fakeServer();
    s.failWith(() => new AuthExpiredError());
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    expect(state.planModeVersions.get("c1")?.pending?.attempts).toBe(0);
    s.failWith(() => undefined);
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [] });
    expect(s.docs.get(planSourceFile("c1"))).toBe("# One");
  });

  test("a doc a person is typing in refuses the write, and the version goes in once they stop", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# One", "o1")] });
    const live = Object.assign(new Error("Uncaught ConvexError: Ann is editing it in the editor right now. Nothing was written."), { data: { code: "CONFLICT", reason: "live_edit" } });
    s.failWith((n) => (n === 2 ? live : undefined));
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [block("# Two", "o2")] });
    expect(s.docs.get(planSourceFile("c1"))).toBe("# One");
    s.advance(PLAN_RETRY_WAITS_MS[0]);
    await syncPlanVersions(s.deps, { sessionId: "s", conversationId: "c1", blocks: [] });
    expect(s.docs.get(planSourceFile("c1"))).toBe("# Two");
  });
});

describe("the boot sweep", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "plan-sweep-"));
  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
  const projectDir = path.join(home, ".claude", "projects", "-work-app");
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = (id: string, plans: string[], at: number) => {
    const file = path.join(projectDir, `${id}.jsonl`);
    const lines = plans.map((plan, i) => JSON.stringify({ type: "assistant", uuid: `${id}-${i}`, message: { role: "assistant", content: [{ type: "tool_use", id: `${id}-t${i}`, name: "ExitPlanMode", input: { plan } }] } }));
    fs.writeFileSync(file, lines.join("\n") + "\n");
    fs.utimesSync(file, at, at);
  };
  const conv: Record<string, string> = {};
  const sweep = (s: ReturnType<typeof fakeServer>) => backfillPlanVersions({ ...s.deps, home, conversationIdOf: (id) => conv[id], decodeProjectDirName: () => "/work/app", extractCwd: () => "/work/app" });

  test("saves the newest version of a session with no plan, and stays quiet the second time", async () => {
    transcript("a", ["# A1", "# A2"], 1000);
    conv.a = "ca";
    const s = fakeServer();
    await sweep(s);
    expect(s.calls.map((c) => [c.planContent, c.sourceFile])).toEqual([["# A2", planSourceFile("ca")]]);
    await sweep(s);
    expect(s.calls).toHaveLength(1);
  });

  test("leaves a session an older CLI saved, and one with no conversation yet", async () => {
    transcript("b", ["# B1"], 1001);
    transcript("c", ["# C1"], 1002);
    conv.b = "cb";
    state.planModeSynced.add("b");
    const s = fakeServer();
    await sweep(s);
    expect(s.calls.map((c) => c.sessionId)).not.toContain("b");
    expect(s.calls.map((c) => c.sessionId)).not.toContain("c");
  });

  test("a transcript read by the ingest after the sweep sends nothing for the versions the sweep saw", async () => {
    transcript("d", ["# D1", "# D2", "# D3"], 1003);
    conv.d = "cd";
    const s = fakeServer();
    await sweep(s);
    await syncPlanVersions(s.deps, { sessionId: "d", conversationId: "cd", blocks: [block("# D1", "x1"), block("# D2", "x2"), block("# D3", "x3")] });
    expect(s.calls.filter((c) => c.sessionId === "d").map((c) => c.planContent)).toEqual(["# D3"]);
  });

  test("a sweep's versions, read by the ingest one at a time under new occurrences, do not rewind the plan", async () => {
    transcript("e", ["# E1", "# E2", "# E3"], 1004);
    conv.e = "ce";
    const s = fakeServer();
    await sweep(s);
    for (const [i, plan] of ["# E1", "# E2", "# E3"].entries()) await syncPlanVersions(s.deps, { sessionId: "e", conversationId: "ce", blocks: [block(plan, `y${i}`)] });
    expect(s.calls.filter((c) => c.sessionId === "e").map((c) => c.planContent)).toEqual(["# E3"]);
  });

  test("a fork's file, newer than its parent's, does not make a plan of the parent's history", async () => {
    transcript("p-fork", ["# P1", "# P2"], 2000);
    transcript("a-fork", ["# P1", "# P2"], 2001);
    conv["p-fork"] = "cpf";
    conv["a-fork"] = "caf";
    const s = fakeServer();
    await sweep(s);
    expect(s.calls.filter((c) => c.sessionId.endsWith("fork")).map((c) => c.sessionId)).toEqual(["p-fork"]);
  });

  test("stops at its limit and goes on at the next start", async () => {
    for (const f of fs.readdirSync(projectDir)) fs.rmSync(path.join(projectDir, f));
    for (let i = 0; i < 3; i++) { transcript(`lim${i}`, [`# L${i}`], 3000 + i); conv[`lim${i}`] = `clim${i}`; }
    const s = fakeServer();
    const limited = () => backfillPlanVersions({ ...s.deps, limit: 2, home, conversationIdOf: (id) => conv[id], decodeProjectDirName: () => "/work/app", extractCwd: () => "/work/app" });
    await limited();
    expect(s.calls.filter((c) => c.sessionId.startsWith("lim"))).toHaveLength(2);
    await limited();
    expect(s.calls.filter((c) => c.sessionId.startsWith("lim")).map((c) => c.sessionId)).toEqual(["lim0", "lim1", "lim2"]);
  });
});
