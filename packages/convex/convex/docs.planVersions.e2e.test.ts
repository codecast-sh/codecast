// The cases a maintainer's review found, driven the way the daemon drives them: the CLI's own plan version
// code (cli/src/planMode) against the real docs functions, with the machine's cache lost, stale or shared.
// Each is a way text was lost when a machine's cache decided what was new.
import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { api } from "./_generated/api";
import { TOKEN, plan, world } from "./docs.planVersions.testkit";

setDefaultTimeout(60_000);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-e2e-"));
process.env.CODECAST_DIR = dir;
const state = await import("../../cli/src/planMode/state");
const V = await import("../../cli/src/planMode/versions");
const { PlanDocGoneError } = await import("../../cli/src/syncRefusals");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "plan-e2e-home-"));
const projectDir = path.join(home, ".claude", "projects", "-work-app");
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });

const T0 = 1_700_000_000_000;
const at = (n: number) => new Date(T0 + n * 1000).toISOString();
const cacheFile = path.join(dir, "plan-mode-cache.json");
/** A machine that never saw this plan, or lost its cache. */
const loseCache = () => { fs.rmSync(cacheFile, { force: true }); state.loadPlanModeCache(); };
const text = (n: string) => plan(n);

type World = Awaited<ReturnType<typeof world>>;

/** The daemon's side: what syncService.syncPlanFromPlanMode sends, against the real docs functions. */
function daemon(w: World, conversations: Record<string, string>, opts: { down?: () => boolean } = {}) {
  const logs: string[] = [];
  const calls: any[] = [];
  const deps = {
    log: (m: string) => logs.push(m),
    conversationIdOf: (id: string) => conversations[id],
    now: () => Date.now(),
    schedule: () => ({ cancel: () => {} }),
    save: async (p: any) => {
      calls.push(p);
      if (opts.down?.()) throw new Error("server down");
      if (p.docId) {
        const doc = await w.t.query(api.docs.get, { api_token: TOKEN, id: p.docId }).catch(() => null);
        if (!doc || doc.archived_at) throw new PlanDocGoneError();
      }
      const result = await w.t.mutation(api.docs.create, { api_token: TOKEN, ...V.planCreateArgs(p, true) } as any);
      return V.planAnswerOf(result, p.onDoc);
    },
  };
  return { deps, logs, calls };
}

/** A transcript file the sweep reads: one ExitPlanMode per entry, each with its tool call id and its time. */
function transcript(session: string, versions: [id: string, name: string, atN: number][], mtime: number) {
  fs.mkdirSync(projectDir, { recursive: true });
  const file = path.join(projectDir, `${session}.jsonl`);
  fs.writeFileSync(file, versions.map(([id, name, n], i) => JSON.stringify({ type: "assistant", uuid: `${session}-${i}`, timestamp: at(n), message: { role: "assistant", content: [{ type: "tool_use", id, name: "ExitPlanMode", input: { plan: text(name) } }] } })).join("\n") + "\n");
  fs.utimesSync(file, mtime, mtime);
}
const blk = (name: string, id: string, n: number) => ({ plan: text(name), toolUseId: id, at: T0 + n * 1000, occurrence: `occ-${id}` });
const sweep = (d: ReturnType<typeof daemon>) => V.backfillPlanVersions({ ...d.deps, home, decodeProjectDirName: () => "/work/app", extractCwd: () => "/work/app" });
const live = (d: ReturnType<typeof daemon>, session: string, conv: string, blocks: any[], sweepRead = false) => V.syncPlanVersions(d.deps, { sessionId: session, conversationId: conv, blocks, sweep: sweepRead });
/** Two ids a session answers to: its own and the conversation's (a session id change leaves both in use). */
const sessionIds = (w: World): [string, string] => [w.first.session_id, String(w.first.id)];
const shown = async (w: World) => ((await w.rows("docs"))[0]?.content as string | undefined)?.match(/# Plan (\w+)/)?.[1];
const SHARED = { is_private: false, auto_shared: true };
/** A person's edit, as the editor saves it back to the doc. */
const edit = (w: World, body: string) => w.t.run(async (ctx) => { const [doc] = await ctx.db.query("docs").collect(); await ctx.db.patch(doc._id, { content: body, updated_at: Date.now() }); });

beforeEach(() => { loseCache(); fs.rmSync(projectDir, { recursive: true, force: true }); });

describe("1. an edit made in the app", () => {
  test("is kept when the agent sends its next version", async () => {
    const w = await world(SHARED);
    const d = daemon(w, { "conv-1": "conv-1" });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    await edit(w, "# Plan One\n\nGoal: my words.\n");
    await live(d, "conv-1", "conv-1", [blk("Two", "toolu_2", 2)]);
    expect(await shown(w)).toBe("Two");
    expect((await w.rows("plan_versions")).filter((r) => r.kind === "edit").map((r) => r.content)).toEqual(["# Plan One\n\nGoal: my words.\n"]);
  });

  test("survives a start after a lost cache, with no new version from the agent", async () => {
    const w = await world(SHARED);
    const d = daemon(w, { "conv-1": "conv-1" });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    await edit(w, "# Plan One\n\nGoal: my words.\n");
    loseCache();
    transcript("conv-1", [["toolu_1", "One", 1]], 1000);
    await sweep(d);
    expect((await w.rows("docs"))[0].content).toBe("# Plan One\n\nGoal: my words.\n");
    expect(await w.rows("plan_versions")).toHaveLength(1);
  });
});

describe("2. an older version does not replace a newer one", () => {
  test("a lost cache after a session id change: the sweep reads both files and v2 is shown", async () => {
    const w = await world(SHARED);
    const [oldId, newId] = sessionIds(w);
    const d = daemon(w, { [oldId]: "conv-1", [newId]: "conv-1" });
    transcript(oldId, [["toolu_1", "One", 1]], 1000);
    transcript(newId, [["toolu_2", "Two", 2]], 2000);
    await sweep(d);
    expect(await shown(w)).toBe("Two");
    expect(await w.rows("plans")).toHaveLength(1);
  });

  test("the files read in the other order show v2 as well", async () => {
    const w = await world(SHARED);
    const [oldId, newId] = sessionIds(w);
    const d = daemon(w, { [oldId]: "conv-1", [newId]: "conv-1" });
    transcript(newId, [["toolu_2", "Two", 2]], 1000);
    transcript(oldId, [["toolu_1", "One", 1]], 2000);
    await sweep(d);
    expect(await shown(w)).toBe("Two");
  });

  test("v2 given up after its retries, with the same two files: the next start saves it", async () => {
    const w = await world(SHARED);
    const [oldId, newId] = sessionIds(w);
    let down = false;
    const d = daemon(w, { [oldId]: "conv-1", [newId]: "conv-1" }, { down: () => down });
    await live(d, oldId, "conv-1", [blk("One", "toolu_1", 1)]);
    down = true;
    await live(d, newId, "conv-1", [blk("Two", "toolu_2", 2)]);
    const st = state.planModeVersions.get("conv-1")!;
    for (const wait of V.PLAN_RETRY_WAITS_MS) { st.pending!.notBefore = 0; await V.retryPendingPlans(d.deps); void wait; }
    expect(st.unsaved).toBe(true);
    down = false;
    transcript(oldId, [["toolu_1", "One", 1]], 1000);
    transcript(newId, [["toolu_2", "Two", 2]], 2000);
    state.loadPlanModeCache();
    await sweep(d);
    expect(await shown(w)).toBe("Two");
    expect(state.planModeVersions.get("conv-1")?.unsaved).toBeUndefined();
  });

  test("a cache that knows only v2, with the transcript read again from the start: v1 is not sent, and when it is (no cache at all) it is stored and not shown", async () => {
    const w = await world(SHARED);
    const d = daemon(w, { "conv-1": "conv-1" });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1), blk("Two", "toolu_2", 2)]);
    loseCache();
    state.planModeVersions.set("conv-1", { ids: ["toolu_2"], short: "x" });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1), blk("Two", "toolu_2", 2)]);
    expect(await shown(w)).toBe("Two");
    expect((await w.rows("plan_versions")).map((r) => r.tool_use_id)).toEqual(["toolu_2"]);
    loseCache();
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    expect(await shown(w)).toBe("Two");
    expect((await w.rows("plan_versions")).map((r) => r.tool_use_id).sort()).toEqual(["toolu_1", "toolu_2"]);
  });

  test("a sweep reads a file, a live v2 is saved, then the sweep sends v1: v2 stays", async () => {
    const w = await world(SHARED);
    const d = daemon(w, { "conv-1": "conv-1" });
    const read = [blk("One", "toolu_1", 1)];
    await live(d, "conv-1", "conv-1", [blk("Two", "toolu_2", 2)]);
    await live(d, "conv-1", "conv-1", read, true);
    expect(await shown(w)).toBe("Two");
    expect((await w.rows("plan_versions")).map((r) => r.tool_use_id).sort()).toEqual(["toolu_1", "toolu_2"]);
  });

  test("two daemons: A has v1 waiting for a retry, B saves v2, then A sends v1: v2 stays", async () => {
    const w = await world(SHARED);
    let down = true;
    const a = daemon(w, { "conv-1": "conv-1" }, { down: () => down });
    await live(a, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    expect(state.planModeVersions.get("conv-1")?.pending?.toolUseId).toBe("toolu_1");
    const aCache = fs.readFileSync(cacheFile, "utf-8");
    loseCache();
    down = false;
    const b = daemon(w, { "conv-1": "conv-1" });
    await live(b, "conv-1", "conv-1", [blk("Two", "toolu_2", 2)]);
    expect(await shown(w)).toBe("Two");
    fs.writeFileSync(cacheFile, aCache);
    state.loadPlanModeCache();
    state.planModeVersions.get("conv-1")!.pending!.notBefore = 0;
    await V.retryPendingPlans(a.deps);
    expect(await shown(w)).toBe("Two");
    expect(await w.rows("plans")).toHaveLength(1);
  });
});

describe("3. a second plan, or a removed doc written again", () => {
  test("a deleted doc, a lost cache and a daemon start make no new doc and no second plan", async () => {
    const w = await world(SHARED);
    const d = daemon(w, { "conv-1": "conv-1" });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    await w.t.mutation(api.docs.remove, { api_token: TOKEN, id: (await w.rows("docs"))[0]._id });
    loseCache();
    transcript("conv-1", [["toolu_1", "One", 1], ["toolu_2", "Two", 2]], 1000);
    await sweep(d);
    expect(await w.rows("docs")).toHaveLength(0);
    expect(await w.rows("plans")).toHaveLength(1);
    expect(state.planModeVersions.get("conv-1")?.gone).toBe(true);
  });

  test("an archived doc is not overwritten by the start", async () => {
    const w = await world(SHARED);
    const d = daemon(w, { "conv-1": "conv-1" });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    await w.t.run(async (ctx) => { const [doc] = await ctx.db.query("docs").collect(); await ctx.db.patch(doc._id, { archived_at: 5 }); });
    loseCache();
    transcript("conv-1", [["toolu_1", "One", 1], ["toolu_2", "Two", 2]], 1000);
    await sweep(d);
    expect(await shown(w)).toBe("One");
    expect((await w.rows("docs"))[0].archived_at).toBe(5);
  });

  test("a fork's transcript swept on a machine that never saw the parent does not save the parent's plan as the fork's", async () => {
    const w = await world(SHARED);
    const parent = daemon(w, { "conv-1": "conv-1" });
    await live(parent, "conv-1", "conv-1", [blk("One", "toolu_1", 1), blk("Two", "toolu_2", 2)]);
    const fork = await w.mkConv(SHARED);
    loseCache();
    transcript("fork-sess", [["toolu_1", "One", 1], ["toolu_2", "Two", 2]], 3000);
    const other = daemon(w, { "fork-sess": fork.session_id });
    await sweep(other);
    expect(await w.rows("docs")).toHaveLength(1);
    expect(await w.rows("plans")).toHaveLength(1);
    expect((await w.rows("plan_versions")).map((r) => r.tool_use_id)).toEqual(["toolu_2"]);
  });
});

describe("a plan a person removed is known to the server, not to the cache", () => {
  test("the server's answer for a removed doc says gone, and the CLI stops saving for it", async () => {
    const w = await world(SHARED);
    const d = daemon(w, { "conv-1": "conv-1" });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    await w.t.mutation(api.docs.remove, { api_token: TOKEN, id: (await w.rows("docs"))[0]._id });
    loseCache();
    await live(d, "conv-1", "conv-1", [blk("Two", "toolu_2", 2)]);
    expect(await w.rows("docs")).toHaveLength(0);
    expect(state.planModeVersions.get("conv-1")?.gone).toBe(true);
    const before = d.calls.length;
    await live(d, "conv-1", "conv-1", [blk("Three", "toolu_3", 3)]);
    expect(d.calls.length).toBe(before);
  });
});
