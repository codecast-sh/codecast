import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-versions-"));
process.env.CODECAST_DIR = dir;
const state = await import("./state.js");
const { PLAN_AUTH_WAIT_MS, PLAN_RETRY_WAITS_MS, adoptOlderPlans, backfillPlanVersions, planBlocksOf, planSourceFile, retryPendingPlans, syncPlanVersions } = await import("./versions.js");
const { AuthExpiredError, PlanDocGoneError } = await import("../syncRefusals.js");

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** The server's side of docs.create for a plan_mode save, as docs.ts does it: a key it knows is an update (no short id), anything else a new doc and plan. */
function fakeServer(conversations: Record<string, string> = {}) {
  const docs = new Map<string, { id: string; text: string; gone?: boolean }>();
  const plans: string[] = [];
  const calls: any[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  let fail: ((n: number) => Error | undefined) | undefined;
  let clock = 1_000_000;
  const save = async (p: any) => {
    calls.push(p);
    const err = fail?.(calls.length);
    if (err) throw err;
    const known = [...docs.values()].find((d) => d.id === p.docId);
    if (p.docId && (!known || known.gone)) throw new PlanDocGoneError();
    const doc = docs.get(p.sourceFile);
    if (doc) { doc.text = p.planContent; p.onDoc(doc.id); return null; }
    docs.set(p.sourceFile, { id: `doc-${docs.size + 1}`, text: p.planContent });
    plans.push(p.sourceFile);
    p.onDoc(docs.get(p.sourceFile)!.id);
    return `plan-${plans.length}`;
  };
  const logs: string[] = [];
  return {
    docs, plans, calls, logs, save, timers, conversations,
    deps: {
      save, log: (m: string) => logs.push(m), now: () => clock, conversationIdOf: (id: string) => conversations[id],
      schedule: (fn: () => void, ms: number) => { const t = { fn: () => { t.cancelled = true; fn(); }, ms, cancelled: false }; timers.push(t); return { cancel: () => { t.cancelled = true; } }; },
    },
    liveTimers: () => timers.filter((t) => !t.cancelled),
    advance: (ms: number) => { clock += ms; },
    failWith: (f: typeof fail) => { fail = f; },
    textOf: (conv: string) => docs.get(planSourceFile(conv))?.text,
  };
}

/** A tool call's block: its id is the tool_use id, the occurrence is what a session id makes of it. */
const block = (plan: string, toolUseId: string, occurrence = `occ-${toolUseId}`) => ({ plan, toolUseId, occurrence });
const cacheFile = () => JSON.parse(fs.readFileSync(path.join(dir, "plan-mode-cache.json"), "utf-8"));
const send = (s: ReturnType<typeof fakeServer>, session: string, conv: string, blocks: any[]) => syncPlanVersions(s.deps, { sessionId: session, conversationId: conv, blocks });

beforeEach(() => {
  fs.rmSync(path.join(dir, "plan-mode-cache.json"), { force: true });
  state.loadPlanModeCache();
});

describe("plan versions", () => {
  test("a first version makes the plan under the conversation's key, and the short id and doc are kept", async () => {
    const s = fakeServer();
    await syncPlanVersions(s.deps, { sessionId: "sess-1", conversationId: "c1", blocks: [block("# One", "t1")], projectPath: "/p" });
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ sessionId: "sess-1", planContent: "# One", projectPath: "/p", sourceFile: "exitplan/c1/" });
    expect(state.planModePlanMap.get("sess-1")).toBe("plan-1");
    expect(state.planModeVersions.get("c1")?.docId).toBe("doc-1");
    expect(state.planModeSynced.has("sess-1")).toBe(true);
  });

  test("the key ends in a slash, so the doc's label falls back to its type", () => {
    expect(planSourceFile("c1").endsWith("/")).toBe(true);
    expect(planSourceFile("c1").split("/").pop()).toBe("");
  });

  test("a later version updates the same doc and plan, and keeps the short id the update does not return", async () => {
    const s = fakeServer();
    await send(s, "sess-1", "c1", [block("# One", "t1")]);
    await send(s, "sess-1", "c1", [block("# Two", "t2")]);
    expect(s.plans).toHaveLength(1);
    expect(s.textOf("c1")).toBe("# Two");
    expect(state.planModeVersions.get("c1")?.short).toBe("plan-1");
    expect(state.planModePlanMap.get("sess-1")).toBe("plan-1");
  });

  test("a session id the plan was not made under reads its short id without a plan block in the pass", async () => {
    const s = fakeServer();
    await send(s, "sess-old", "c1", [block("# One", "t1")]);
    await send(s, "sess-new", "c1", []);
    expect(state.planModePlanMap.get("sess-new")).toBe("plan-1");
  });

  test("two versions in one read send only the newest", async () => {
    const s = fakeServer();
    await send(s, "s", "c1", [block("# One", "t1"), block("# Two", "t2")]);
    expect(s.calls.map((c) => c.planContent)).toEqual(["# Two"]);
  });

  test("a transcript read again sends nothing, in this process and after a restart", async () => {
    const s = fakeServer();
    const blocks = [block("# One", "t1"), block("# Two", "t2")];
    await send(s, "s", "c1", blocks);
    await send(s, "s", "c1", blocks);
    state.loadPlanModeCache();
    await send(s, "s", "c1", blocks);
    expect(s.calls).toHaveLength(1);
  });

  test("a transcript read again under a new session id keeps its tool call ids: nothing is sent, and no read of part of it rewinds the plan", async () => {
    const s = fakeServer();
    await send(s, "s", "c1", [block("# One", "t1"), block("# Two", "t2")]);
    await send(s, "s2", "c1", [block("# One", "t1", "new-1")]);
    await send(s, "s2", "c1", [block("# Two", "t2", "new-2")]);
    expect(s.calls.map((c) => c.planContent)).toEqual(["# Two"]);
  });

  test("an agent that really goes back to an earlier text sends it: a new tool call, equal to the first", async () => {
    const s = fakeServer();
    for (const [i, plan] of ["# One", "# Two", "# One"].entries()) await send(s, "s", "c1", [block(plan, `t${i}`)]);
    expect(s.calls.map((c) => c.planContent)).toEqual(["# One", "# Two", "# One"]);
    expect(s.textOf("c1")).toBe("# One");
  });

  test("a return to the first text, newest of one read, wins", async () => {
    const s = fakeServer();
    await send(s, "s", "c1", [block("# One", "t1"), block("# Two", "t2"), block("# One", "t3")]);
    expect(s.calls.map((c) => c.planContent)).toEqual(["# One"]);
  });

  test("a new tool call is sent even when its text equals the last one sent: the server keeps each call, and may show another", async () => {
    const s = fakeServer();
    await send(s, "s", "c1", [block("# One", "t1")]);
    await send(s, "s", "c1", [block("# One", "t2")]);
    expect(s.calls.map((c) => c.toolUseId)).toEqual(["t1", "t2"]);
  });

  test("a block without a tool call id is known by its occurrence", async () => {
    const s = fakeServer();
    const b = { plan: "# One", occurrence: "abc" };
    await send(s, "s", "c1", [b]);
    await send(s, "s", "c1", [b]);
    expect(s.calls).toHaveLength(1);
  });

  test("a lost cache saves under the same key, so the server finds its doc and makes no second plan", async () => {
    const s = fakeServer();
    await send(s, "s", "c1", [block("# One", "t1")]);
    fs.rmSync(path.join(dir, "plan-mode-cache.json"));
    state.loadPlanModeCache();
    await send(s, "s", "c1", [block("# Two", "t2")]);
    expect(s.plans).toHaveLength(1);
    expect(s.textOf("c1")).toBe("# Two");
  });

  test("the cache file carries the ids, and is replaced whole, not written in place", async () => {
    const s = fakeServer();
    await send(s, "s", "c1", [block("# One", "t1")]);
    expect(cacheFile().versions.c1.ids).toEqual(["t1"]);
    expect(cacheFile().versions.c1.short).toBe("plan-1");
    expect(cacheFile().synced).toContain("s");
    // A reader that had the file open keeps the old text when the file is replaced, and sees the new text when it is written in place.
    const reader = fs.openSync(path.join(dir, "plan-mode-cache.json"), "r");
    const before = fs.readFileSync(reader, "utf-8");
    await send(s, "s", "c1", [block("# Two", "t2")]);
    expect(fs.readFileSync(path.join(dir, "plan-mode-cache.json"), "utf-8")).not.toBe(before);
    expect(fs.readFileSync(reader, "utf-8")).toBe("");
    fs.closeSync(reader);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("a pass with nothing new writes nothing", async () => {
    const s = fakeServer();
    await send(s, "s", "c1", [block("# One", "t1")]);
    fs.rmSync(path.join(dir, "plan-mode-cache.json"));
    await send(s, "s", "c1", [block("# One", "t1")]);
    await send(s, "s", "c1", []);
    expect(fs.existsSync(path.join(dir, "plan-mode-cache.json"))).toBe(false);
  });

  test("an ExitPlanMode without plan text names no version", () => {
    const tools = [
      { name: "ExitPlanMode", input: { planFilePath: "/home/u/.claude/plans/x.md" }, occurrence: "a" },
      { name: "ExitPlanMode", input: { plan: "   " }, occurrence: "b" },
      { name: "TaskCreate", input: { plan: "# no" }, occurrence: "c" },
      { name: "ExitPlanMode", input: { plan: "# Yes" }, occurrence: "d", toolUseId: "toolu_1" },
    ];
    expect(planBlocksOf(tools)).toEqual([{ plan: "# Yes", occurrence: "d", toolUseId: "toolu_1" }]);
    expect(planBlocksOf(undefined)).toEqual([]);
  });
});

describe("a plan an older CLI saved", () => {
  const legacy = (sessions: string[]) => {
    fs.writeFileSync(path.join(dir, "plan-mode-cache.json"), JSON.stringify({ synced: sessions, plans: Object.fromEntries(sessions.map((x) => [x, "plan-9"])), tasks: {} }));
    state.loadPlanModeCache();
  };

  test("is left as it is when a new version comes", async () => {
    legacy(["sess-old"]);
    const s = fakeServer({ "sess-old": "c1" });
    await send(s, "sess-old", "c1", [block("# Newer", "t9")]);
    expect(s.calls).toHaveLength(0);
    expect(state.planModePlanMap.get("sess-old")).toBe("plan-9");
  });

  test("is left as it is when the cache learns the session only after the start", async () => {
    legacy(["sess-old"]);
    const s = fakeServer();
    adoptOlderPlans(s.deps.conversationIdOf);
    expect(state.planModeVersions.size).toBe(0);
    s.conversations["sess-old"] = "c1";
    await send(s, "sess-old", "c1", [block("# Newer", "t9")]);
    expect(s.calls).toHaveLength(0);
    expect(state.planModeVersions.get("c1")?.older).toBe(true);
  });

  test("is left as it is after a session id remap, where the conversation has a new session id", async () => {
    legacy(["sess-old"]);
    const s = fakeServer({ "sess-old": "c1", "sess-new": "c1" });
    await send(s, "sess-new", "c1", [block("# Newer", "t9")]);
    expect(s.calls).toHaveLength(0);
    expect(state.planModeVersions.get("c1")?.older).toBe(true);
  });

  test("is not the plan of a fork that copies its history, once the sweep has read the ids", async () => {
    legacy(["parent"]);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "plan-sweep-legacy-"));
    const projectDir = path.join(home, ".claude", "projects", "-work-app");
    fs.mkdirSync(projectDir, { recursive: true });
    const line = (id: string, plan: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "ExitPlanMode", input: { plan } }] } }) + "\n";
    fs.writeFileSync(path.join(projectDir, "parent.jsonl"), line("tp1", "# P1") + line("tp2", "# P2"));
    const s = fakeServer({ parent: "cp", fork: "cf" });
    await backfillPlanVersions({ ...s.deps, home, decodeProjectDirName: () => "/work/app", extractCwd: () => undefined });
    expect(s.calls).toHaveLength(0);
    expect(state.planModeVersions.get("cp")?.ids).toEqual(["tp1", "tp2"]);
    await send(s, "fork", "cf", [block("# P1", "tp1", "f1"), block("# P2", "tp2", "f2")]);
    expect(s.calls).toHaveLength(0);
    await send(s, "fork", "cf", [block("# Fork", "tf3")]);
    expect(s.textOf("cf")).toBe("# Fork");
    expect(s.textOf("cp")).toBeUndefined();
    fs.rmSync(home, { recursive: true, force: true });
  });

  test("is put on its conversation at the start, before any transcript is read", () => {
    legacy(["a", "b"]);
    adoptOlderPlans((id) => ({ a: "ca" })[id]);
    expect([...state.planModeVersions.keys()]).toEqual(["ca"]);
    expect(cacheFile().versions.ca.older).toBe(true);
  });
});

describe("a fork", () => {
  test("its copy of the parent's history, under the tool call ids it keeps, is not a plan of its own and does not touch the parent's", async () => {
    const s = fakeServer();
    await send(s, "parent", "cp", [block("# One", "t1"), block("# Two", "t2")]);
    await send(s, "fork", "cf", [block("# One", "t1", "f1"), block("# Two", "t2", "f2")]);
    expect(s.calls).toHaveLength(1);
    expect(s.textOf("cp")).toBe("# Two");
    expect(s.docs.has(planSourceFile("cf"))).toBe(false);
  });

  test("a version the fork makes itself is its own plan, and the copies stay quiet when read again", async () => {
    const s = fakeServer();
    await send(s, "parent", "cp", [block("# One", "t1")]);
    await send(s, "fork", "cf", [block("# One", "t1", "f1"), block("# Fork", "t7")]);
    expect(s.textOf("cf")).toBe("# Fork");
    expect(s.textOf("cp")).toBe("# One");
    await send(s, "fork", "cf", [block("# One", "t1", "f1"), block("# Fork", "t7")]);
    expect(s.calls).toHaveLength(2);
  });

  test("a fork that makes the same text as its parent does is its own plan: the tool call is new", async () => {
    const s = fakeServer();
    await send(s, "parent", "cp", [block("# One", "t1")]);
    await send(s, "fork", "cf", [block("# One", "t8")]);
    expect(s.textOf("cf")).toBe("# One");
  });
});

describe("the boot sweep", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "plan-sweep-"));
  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
  const projectDir = path.join(home, ".claude", "projects", "-work-app");
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = (id: string, plans: [string, string][], at: number) => {
    const file = path.join(projectDir, `${id}.jsonl`);
    const lines = plans.map(([toolId, plan], i) => JSON.stringify({ type: "assistant", uuid: `${id}-${i}`, message: { role: "assistant", content: [{ type: "tool_use", id: toolId, name: "ExitPlanMode", input: { plan } }] } }));
    fs.writeFileSync(file, lines.join("\n") + "\n");
    fs.utimesSync(file, at, at);
  };
  const sweep = (s: ReturnType<typeof fakeServer>, limit?: number) => backfillPlanVersions({ ...s.deps, limit, home, decodeProjectDirName: () => "/work/app", extractCwd: () => "/work/app" });
  beforeEach(() => { for (const f of fs.readdirSync(projectDir)) fs.rmSync(path.join(projectDir, f)); });

  test("saves the newest version of a session with no plan, and stays quiet the second time", async () => {
    transcript("a", [["ta1", "# A1"], ["ta2", "# A2"]], 1000);
    const s = fakeServer({ a: "ca" });
    await sweep(s);
    expect(s.calls.map((c) => [c.planContent, c.sourceFile])).toEqual([["# A2", "exitplan/ca/"]]);
    await sweep(s);
    expect(s.calls).toHaveLength(1);
  });

  test("leaves a session with no conversation yet, and one that already has its plan", async () => {
    transcript("b", [["tb1", "# B1"]], 1001);
    transcript("c", [["tc1", "# C1"]], 1002);
    const s = fakeServer({ b: "cb" });
    state.planModeVersions.set("cb", { ids: ["tb1"] });
    await sweep(s);
    expect(s.calls).toHaveLength(0);
  });

  test("a sweep that saved A then B, and an agent that then really goes back to A, sends A", async () => {
    transcript("d", [["td1", "# A"], ["td2", "# B"]], 1003);
    const s = fakeServer({ d: "cd" });
    await sweep(s);
    expect(s.textOf("cd")).toBe("# B");
    await send(s, "d", "cd", [block("# A", "td3")]);
    expect(s.textOf("cd")).toBe("# A");
  });

  test("a sweep's versions, read by the ingest later under new occurrences, send nothing", async () => {
    transcript("e", [["te1", "# E1"], ["te2", "# E2"], ["te3", "# E3"]], 1004);
    const s = fakeServer({ e: "ce" });
    await sweep(s);
    for (const [i, plan] of ["# E1", "# E2", "# E3"].entries()) await send(s, "e", "ce", [block(plan, `te${i + 1}`, `y${i}`)]);
    expect(s.calls.filter((c) => c.sessionId === "e").map((c) => c.planContent)).toEqual(["# E3"]);
  });

  test("a fork's file, newer than its parent's, does not make a plan of the parent's history", async () => {
    transcript("p-fork", [["tp1", "# P1"], ["tp2", "# P2"]], 2000);
    transcript("a-fork", [["tp1", "# P1"], ["tp2", "# P2"]], 2001);
    const s = fakeServer({ "p-fork": "cpf", "a-fork": "caf" });
    await sweep(s);
    expect(s.calls.map((c) => c.sessionId)).toEqual(["p-fork"]);
  });

  test("stops at its limit and goes on at the next start", async () => {
    for (let i = 0; i < 3; i++) transcript(`lim${i}`, [[`tl${i}`, `# L${i}`]], 3000 + i);
    const s = fakeServer({ lim0: "cl0", lim1: "cl1", lim2: "cl2" });
    await sweep(s, 2);
    expect(s.calls).toHaveLength(2);
    await sweep(s, 2);
    expect(s.calls.map((c) => c.sessionId)).toEqual(["lim0", "lim1", "lim2"]);
  });
});

describe("a save that fails", () => {
  test("is tried again by a timer when the session is idle and no pass comes, without throwing", async () => {
    const s = fakeServer();
    s.failWith((n) => (n === 1 ? new Error("[Request ID: x] Server Error\nUncaught ConvexError: boom") : undefined));
    await send(s, "s", "c1", [block("# One", "t1")]);
    expect(state.planModeSynced.has("s")).toBe(false);
    expect(state.planModeVersions.get("c1")?.pending?.attempts).toBe(1);
    expect(s.liveTimers().map((t) => t.ms)).toEqual([PLAN_RETRY_WAITS_MS[0]]);
    s.advance(PLAN_RETRY_WAITS_MS[0]);
    s.liveTimers()[0].fn();
    await new Promise((r) => setTimeout(r, 5));
    expect(s.textOf("c1")).toBe("# One");
    expect(state.planModeVersions.get("c1")?.pending).toBeUndefined();
    expect(s.liveTimers()).toHaveLength(0);
  });

  test("the timer is set again after a restart, by the sweep", async () => {
    const s = fakeServer();
    s.failWith(() => new Error("down"));
    await send(s, "s", "c1", [block("# One", "t1")]);
    state.loadPlanModeCache();
    s.timers.length = 0;
    await retryPendingPlans(s.deps);
    expect(s.liveTimers().map((t) => t.ms)).toEqual([PLAN_RETRY_WAITS_MS[0]]);
  });

  test("a version that waits for a later try is replaced by a newer one, which goes at once", async () => {
    const s = fakeServer();
    s.failWith((n) => (n === 1 ? new Error("down") : undefined));
    await send(s, "s", "c1", [block("# One", "t1")]);
    await send(s, "s", "c1", [block("# Two", "t2")]);
    expect(s.calls.map((c) => c.planContent)).toEqual(["# One", "# Two"]);
    expect(s.liveTimers()).toHaveLength(0);
  });

  test("is replaced by a newer call even when that one reads like what was sent before", async () => {
    const s = fakeServer();
    await send(s, "s", "c1", [block("# One", "t1")]);
    s.failWith(() => new Error("down"));
    await send(s, "s", "c1", [block("# Two", "t2")]);
    expect(state.planModeVersions.get("c1")?.pending?.toolUseId).toBe("t2");
    await send(s, "s", "c1", [block("# One", "t3")]);
    expect(state.planModeVersions.get("c1")?.pending).toMatchObject({ toolUseId: "t3", plan: "# One", attempts: 1 });
  });

  test("is given up after the last wait, and a later version still goes", async () => {
    const s = fakeServer();
    s.failWith(() => new Error("down"));
    await send(s, "s", "c1", [block("# One", "t1")]);
    for (const wait of PLAN_RETRY_WAITS_MS) {
      s.advance(wait);
      await retryPendingPlans(s.deps);
    }
    expect(s.calls).toHaveLength(PLAN_RETRY_WAITS_MS.length + 1);
    expect(state.planModeVersions.get("c1")?.pending).toBeUndefined();
    expect(s.logs.some((l) => l.startsWith("Gave up"))).toBe(true);
    expect(s.liveTimers()).toHaveLength(0);
    s.failWith(() => undefined);
    await send(s, "s", "c1", [block("# Two", "t2")]);
    expect(s.textOf("c1")).toBe("# Two");
  });

  test("a refused token waits and is tried again by the timer, without counting a try and without a tight loop", async () => {
    const s = fakeServer();
    s.failWith(() => new AuthExpiredError());
    await send(s, "s", "c1", [block("# One", "t1")]);
    expect(state.planModeVersions.get("c1")?.pending?.attempts).toBe(0);
    expect(s.liveTimers().map((t) => t.ms)).toEqual([PLAN_AUTH_WAIT_MS]);
    s.advance(PLAN_AUTH_WAIT_MS);
    s.liveTimers()[0].fn();
    await new Promise((r) => setTimeout(r, 5));
    expect(s.calls).toHaveLength(2);
    expect(s.liveTimers().map((t) => t.ms)).toEqual([PLAN_AUTH_WAIT_MS]);
    s.failWith(() => undefined);
    s.advance(PLAN_AUTH_WAIT_MS);
    s.liveTimers()[0].fn();
    await new Promise((r) => setTimeout(r, 5));
    expect(s.textOf("c1")).toBe("# One");
  });

  test("a refusal that will not pass stops at once and says why, and the next version tries once", async () => {
    const s = fakeServer();
    const forbidden = Object.assign(new Error("Uncaught ConvexError: nope"), { data: { code: "FORBIDDEN", message: "Not your doc" } });
    s.failWith(() => forbidden);
    await send(s, "s", "c1", [block("# One", "t1")]);
    expect(s.calls).toHaveLength(1);
    expect(state.planModeVersions.get("c1")?.pending).toBeUndefined();
    expect(s.logs.some((l) => l.includes("FORBIDDEN") && l.includes("Not your doc"))).toBe(true);
    expect(s.liveTimers()).toHaveLength(0);
    await send(s, "s", "c1", [block("# Two", "t2")]);
    expect(s.calls).toHaveLength(2);
    expect(state.planModeVersions.get("c1")?.pending).toBeUndefined();
  });

  test("a doc a person is typing in refuses the write with a conflict, and the version waits and goes in once they stop", async () => {
    const s = fakeServer();
    await send(s, "s", "c1", [block("# One", "t1")]);
    const live = Object.assign(new Error("Uncaught ConvexError: Ann is editing it in the editor right now."), { data: { code: "CONFLICT", reason: "live_edit", message: "Ann is editing it" } });
    s.failWith((n) => (n === 2 ? live : undefined));
    await send(s, "s", "c1", [block("# Two", "t2")]);
    expect(s.textOf("c1")).toBe("# One");
    expect(state.planModeVersions.get("c1")?.pending?.attempts).toBe(1);
    s.advance(PLAN_RETRY_WAITS_MS[0]);
    await retryPendingPlans(s.deps);
    expect(s.textOf("c1")).toBe("# Two");
  });
});

describe("a plan doc a person deleted or archived", () => {
  test("stays that way: no second plan, and each new version is only asked about", async () => {
    const s = fakeServer();
    await send(s, "s", "c1", [block("# One", "t1")]);
    s.docs.get(planSourceFile("c1"))!.gone = true;
    await send(s, "s", "c1", [block("# Two", "t2")]);
    expect(state.planModeVersions.get("c1")?.gone).toBe(true);
    expect(s.plans).toHaveLength(1);
    await send(s, "s", "c1", [block("# Three", "t3")]);
    expect(s.plans).toHaveLength(1);
    expect(s.textOf("c1")).toBe("# One");
    expect(state.planModeVersions.get("c1")?.pending).toBeUndefined();
    expect(s.logs.some((l) => l.includes("deleted or archived"))).toBe(true);
  });

  test("a doc taken out of the archive gets the next version, after a restart too", async () => {
    const s = fakeServer();
    await send(s, "s", "c1", [block("# One", "t1")]);
    s.docs.get(planSourceFile("c1"))!.gone = true;
    await send(s, "s", "c1", [block("# Two", "t2")]);
    state.loadPlanModeCache();
    expect(state.planModeVersions.get("c1")?.gone).toBe(true);
    s.docs.get(planSourceFile("c1"))!.gone = undefined;
    await send(s, "s", "c1", [block("# Three", "t3")]);
    expect(s.textOf("c1")).toBe("# Three");
    expect(s.plans).toHaveLength(1);
    expect(state.planModeVersions.get("c1")?.gone).toBeUndefined();
  });
});

describe("a start with the server out of reach", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "plan-offline-"));
  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
  const projectDir = path.join(home, ".claude", "projects", "-work-app");
  fs.mkdirSync(projectDir, { recursive: true });
  const transcript = (id: string, plans: [string, string][], at: number) => {
    const file = path.join(projectDir, `${id}.jsonl`);
    fs.writeFileSync(file, plans.map(([toolId, plan], i) => JSON.stringify({ type: "assistant", uuid: `${id}-${i}`, message: { role: "assistant", content: [{ type: "tool_use", id: toolId, name: "ExitPlanMode", input: { plan } }] } })).join("\n") + "\n");
    fs.utimesSync(file, at, at);
  };
  const sweep = (s: ReturnType<typeof fakeServer>, limit?: number) => backfillPlanVersions({ ...s.deps, limit, home, decodeProjectDirName: () => "/work/app", extractCwd: () => "/work/app" });
  const many = (n: number, prefix = "o") => {
    const conversations: Record<string, string> = {};
    for (let i = 0; i < n; i++) { transcript(`${prefix}${i}`, [[`t${prefix}${i}`, `# Plan ${prefix}${i} with some text`]], 5000 + i); conversations[`${prefix}${i}`] = `c${prefix}${i}`; }
    return conversations;
  };
  const down = () => new Error("fetch failed");
  const forbidden = () => Object.assign(new Error("Uncaught ConvexError"), { data: { code: "FORBIDDEN", message: "Not yours" } });
  const cacheText = () => fs.readFileSync(path.join(dir, "plan-mode-cache.json"), "utf-8");
  beforeEach(() => { for (const f of fs.readdirSync(projectDir)) fs.rmSync(path.join(projectDir, f)); });

  test("a sweep over many transcripts stops after three failures, keeps no plan text and sets no timer", async () => {
    const s = fakeServer(many(8));
    s.failWith(down);
    await sweep(s, 5);
    expect(s.calls).toHaveLength(3);
    expect([...state.planModeVersions.values()].filter((v) => v.pending)).toHaveLength(0);
    expect(cacheText()).not.toContain("with some text");
    expect(s.liveTimers()).toHaveLength(0);
    expect(s.logs.filter((l) => l.startsWith("Failed to sync plan_mode"))).toHaveLength(0);
  });

  test("a sweep counts every attempt, a failed one too, against its limit", async () => {
    const s = fakeServer(many(8));
    s.failWith((n) => (n % 2 ? down() : undefined));
    await sweep(s, 4);
    expect(s.calls).toHaveLength(4);
  });

  test("a failed save leaves its conversation's ids and a flag, and the next start saves it", async () => {
    const conversations = many(5);
    const s = fakeServer(conversations);
    s.failWith(down);
    await sweep(s, 5);
    const failed = [...state.planModeVersions.entries()].filter(([, v]) => v.unsaved);
    expect(failed).toHaveLength(3);
    for (const [, v] of failed) expect(v.ids).toHaveLength(1);
    state.loadPlanModeCache();
    s.failWith(() => undefined);
    await sweep(s, 5);
    expect(Object.keys(conversations).every((id) => s.textOf(conversations[id]) !== undefined)).toBe(true);
    expect(s.plans).toHaveLength(5);
    expect([...state.planModeVersions.values()].some((v) => v.unsaved)).toBe(false);
    const calls = s.calls.length;
    await sweep(s, 5);
    expect(s.calls).toHaveLength(calls);
  });

  test("a fork's copy of a parent's history is still a copy while the parent is unsaved", async () => {
    transcript("parent", [["tp1", "# Parent plan"]], 6000);
    const s = fakeServer({ parent: "cparent", fork: "cfork" });
    s.failWith(down);
    await sweep(s);
    expect(state.planModeVersions.get("cparent")).toMatchObject({ unsaved: true, ids: ["tp1"] });
    transcript("fork", [["tp1", "# Parent plan"]], 6001);
    state.loadPlanModeCache();
    s.failWith(() => undefined);
    await sweep(s);
    expect(s.calls.map((c) => c.sessionId)).toEqual(["parent", "parent"]);
    expect(s.textOf("cparent")).toBe("# Parent plan");
    expect(s.textOf("cfork")).toBeUndefined();
  });

  test("a version given up after the last wait is saved by the next start", async () => {
    const s = fakeServer({ live: "clive" });
    s.failWith(down);
    await send(s, "live", "clive", [block("# Live plan with text", "tl1")]);
    for (const wait of PLAN_RETRY_WAITS_MS) { s.advance(wait); await retryPendingPlans(s.deps); }
    expect(state.planModeVersions.get("clive")).toMatchObject({ unsaved: true, pending: undefined });
    expect(cacheText()).not.toContain("Live plan with text");
    transcript("live", [["tl1", "# Live plan with text"]], 6100);
    state.loadPlanModeCache();
    s.failWith(() => undefined);
    await sweep(s);
    expect(s.textOf("clive")).toBe("# Live plan with text");
    expect(state.planModeVersions.get("clive")?.unsaved).toBeUndefined();
  });

  test("a new live version on a flagged conversation goes as usual, and its success clears the flag", async () => {
    const s = fakeServer({ live: "clive" });
    state.planModeVersions.set("clive", { ids: ["tl1"], unsaved: true });
    await send(s, "live", "clive", [block("# Newer", "tl2")]);
    expect(s.textOf("clive")).toBe("# Newer");
    expect(state.planModeVersions.get("clive")?.unsaved).toBeUndefined();
  });

  test("a refusal that will not pass sets no flag, is not retried by the next start and does not count toward stopping", async () => {
    const s = fakeServer(many(5, "r"));
    s.failWith(forbidden);
    await sweep(s, 10);
    expect(s.calls).toHaveLength(5);
    expect([...state.planModeVersions.values()].some((v) => v.unsaved)).toBe(false);
    state.loadPlanModeCache();
    s.failWith(() => undefined);
    await sweep(s, 10);
    expect(s.calls).toHaveLength(5);
  });

  test("a plan doc that is gone sets no flag", async () => {
    const s = fakeServer({ g: "cg" });
    await send(s, "g", "cg", [block("# One", "tg1")]);
    s.docs.get(planSourceFile("cg"))!.gone = true;
    await send(s, "g", "cg", [block("# Two", "tg2")]);
    expect(state.planModeVersions.get("cg")).toMatchObject({ gone: true });
    expect(state.planModeVersions.get("cg")?.unsaved).toBeUndefined();
  });

  test("the cache is written at most once for each transcript the sweep saves or fails", async () => {
    const s = fakeServer(many(3, "w"));
    s.failWith(down);
    const renames = spyOn(fs, "renameSync");
    try {
      await sweep(s, 5);
      expect(renames.mock.calls.length).toBeLessThanOrEqual(3);
    } finally { renames.mockRestore(); }
  });
});
