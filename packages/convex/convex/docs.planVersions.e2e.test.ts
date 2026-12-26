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
const { SyncService } = await import("../../cli/src/syncService");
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

/** The daemon's side: the CLI's own save (SyncService.syncPlanFromPlanMode) against the real docs functions. `older` is a server from before the version fields: its validator refuses them. */
function daemon(w: World, conversations: Record<string, string>, opts: { down?: () => boolean; older?: () => boolean } = {}) {
  const logs: string[] = [];
  const calls: any[] = [];
  const service: any = {
    apiToken: TOKEN,
    throttle: async () => {},
    guarded: (run: () => Promise<unknown>) => run(),
    client: { query: (_name: string, args: any) => w.t.query(api.docs.get, args) },
    mutate: async (_name: string, args: any) => {
      if (opts.older?.() && (args.tool_use_id !== undefined || args.called_at !== undefined)) throw new Error("[CONVEX M(docs:create)] ArgumentValidationError: Object contains extra field `called_at` that is not in the validator.");
      return w.t.mutation(api.docs.create, args);
    },
  };
  const deps = {
    log: (m: string) => logs.push(m),
    conversationIdOf: (id: string) => conversations[id],
    now: () => Date.now(),
    schedule: () => ({ cancel: () => {} }),
    save: async (p: any) => {
      calls.push(p);
      if (opts.down?.()) throw new Error("server down");
      return SyncService.prototype.syncPlanFromPlanMode.call(service, p);
    },
  };
  /** What daemon.ts saves on the parent session when it starts a Plan subagent. */
  const planSubagent = (session: string) => SyncService.prototype.syncPlanFromPlanMode.call(service, { sessionId: session, planContent: "# Look at the login code" });
  return { deps, logs, calls, planSubagent };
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
  test("the server's answer for a removed doc says gone, and no later version makes it again", async () => {
    const w = await world(SHARED);
    const d = daemon(w, { "conv-1": "conv-1" });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    await w.t.mutation(api.docs.remove, { api_token: TOKEN, id: (await w.rows("docs"))[0]._id });
    loseCache();
    await live(d, "conv-1", "conv-1", [blk("Two", "toolu_2", 2)]);
    expect(await w.rows("docs")).toHaveLength(0);
    expect(state.planModeVersions.get("conv-1")?.gone).toBe(true);
    await live(d, "conv-1", "conv-1", [blk("Three", "toolu_3", 3)]);
    expect(await w.rows("docs")).toHaveLength(0);
    expect(await w.rows("plans")).toHaveLength(1);
  });

  test("an archived doc a person takes out again gets the next version", async () => {
    const w = await world(SHARED);
    const d = daemon(w, { "conv-1": "conv-1" });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    const archive = (archived_at: number | undefined) => w.t.run(async (ctx) => { const [doc] = await ctx.db.query("docs").collect(); await ctx.db.patch(doc._id, { archived_at }); });
    await archive(5);
    await live(d, "conv-1", "conv-1", [blk("Two", "toolu_2", 2)]);
    expect(await shown(w)).toBe("One");
    await archive(undefined);
    await live(d, "conv-1", "conv-1", [blk("Three", "toolu_3", 3)]);
    expect(await shown(w)).toBe("Three");
  });
});

describe("a Plan subagent's plan is not the session's own", () => {
  for (const removed of [false, true]) {
    test(`the session's first ExitPlanMode is saved after a Plan subagent${removed ? " whose doc a person deleted" : ""}`, async () => {
      const w = await world(SHARED);
      const d = daemon(w, { "conv-1": "conv-1" });
      await d.planSubagent("conv-1");
      if (removed) await w.t.mutation(api.docs.remove, { api_token: TOKEN, id: (await w.rows("docs"))[0]._id });
      await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
      await live(d, "conv-1", "conv-1", [blk("Two", "toolu_2", 2)]);
      expect((await w.rows("docs")).map((r) => r.content.split("\n")[0])).toEqual([...(removed ? [] : ["# Look at the login code"]), "# Plan Two"]);
      expect(await w.rows("plans")).toHaveLength(2);
      expect(state.planModeVersions.get("conv-1")?.gone).toBeUndefined();
    });
  }

  test("the session's own plan is still known as removed among many subagents' plans", async () => {
    const w = await world(SHARED);
    const d = daemon(w, { "conv-1": "conv-1" });
    for (let i = 0; i < 21; i++) await d.planSubagent("conv-1");
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    await w.t.mutation(api.docs.remove, { api_token: TOKEN, id: state.planModeVersions.get("conv-1")!.docId as any });
    loseCache();
    await live(d, "conv-1", "conv-1", [blk("Two", "toolu_2", 2)]);
    expect(state.planModeVersions.get("conv-1")?.gone).toBe(true);
    expect(await w.rows("plans")).toHaveLength(22);
  });
});

describe("a fork on a machine that never saw its parent", () => {
  for (const removal of ["archived", "deleted"] as const) {
    test(`keeps its own plan after the parent's doc is ${removal}`, async () => {
      const w = await world(SHARED);
      await live(daemon(w, { "conv-1": "conv-1" }), "conv-1", "conv-1", [blk("Parent", "toolu_1", 1)]);
      const parentDoc = (await w.rows("docs"))[0]._id;
      const fork = await w.mkConv(SHARED);
      loseCache();
      const d = daemon(w, { [fork.session_id]: fork.session_id });
      await live(d, fork.session_id, fork.session_id, [blk("Parent", "toolu_1", 1)]);
      expect(state.planModeVersions.get(fork.session_id)?.docId).toBeUndefined();
      expect(state.planModePlanMap.get(fork.session_id)).toBeUndefined();
      if (removal === "deleted") await w.t.mutation(api.docs.remove, { api_token: TOKEN, id: parentDoc });
      else await w.t.run(async (ctx) => { await ctx.db.patch(parentDoc, { archived_at: 5 }); });
      await live(d, fork.session_id, fork.session_id, [blk("Own", "toolu_2", 2)]);
      const own = (await w.rows("docs")).filter((r) => r.source_file === `exitplan/${fork.session_id}/`);
      expect(own.map((r) => r.content)).toEqual([text("Own")]);
      expect(state.planModeVersions.get(fork.session_id)?.docId).toBe(own[0]._id);
    });
  }
});

describe("a server older than the CLI, which writes over a doc by its key and keeps no copy", () => {
  const MINE = "# Plan One\n\nGoal: mine.\n\n- my step\n";
  const texts = async (w: World) => (await w.rows("docs")).map((r) => r.content);

  test("a first version is saved, an edit made in the app is not written over, and the version goes in once the server is newer", async () => {
    const w = await world(SHARED);
    let older = true;
    const d = daemon(w, { "conv-1": "conv-1" }, { older: () => older });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    expect(await texts(w)).toEqual([text("One")]);
    await edit(w, MINE);
    await live(d, "conv-1", "conv-1", [blk("Two", "toolu_2", 2)]);
    expect(await texts(w)).toEqual([MINE]);
    const waiting = state.planModeVersions.get("conv-1")!.pending!;
    expect(waiting.plan).toBe(text("Two"));
    older = false;
    waiting.notBefore = 0;
    await V.retryPendingPlans(d.deps);
    expect((await texts(w)).sort()).toEqual([MINE, text("Two")].sort());
  });

  test("a server rolled back under a saved plan: the version waits, and the edit stays", async () => {
    const w = await world(SHARED);
    let older = false;
    const d = daemon(w, { "conv-1": "conv-1" }, { older: () => older });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    await edit(w, MINE);
    older = true;
    await live(d, "conv-1", "conv-1", [blk("Two", "toolu_2", 2)]);
    expect(await texts(w)).toEqual([MINE]);
    older = false;
    state.planModeVersions.get("conv-1")!.pending!.notBefore = 0;
    await V.retryPendingPlans(d.deps);
    expect(await texts(w)).toEqual([text("Two")]);
    expect((await w.rows("plan_versions")).filter((r) => r.kind === "edit").map((r) => r.content)).toEqual([MINE]);
  });

  test("after a lost cache the version makes a doc of its own and never writes to the one that exists", async () => {
    const w = await world(SHARED);
    let older = false;
    const d = daemon(w, { "conv-1": "conv-1" }, { older: () => older });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    await edit(w, MINE);
    older = true;
    loseCache();
    await live(d, "conv-1", "conv-1", [blk("Two", "toolu_2", 2)]);
    expect((await texts(w)).sort()).toEqual([MINE, text("Two")].sort());
  });

  test("a version whose transcript gives no tool call and no time does not write over the doc either", async () => {
    const w = await world(SHARED);
    let older = false;
    const d = daemon(w, { "conv-1": "conv-1" }, { older: () => older });
    await live(d, "conv-1", "conv-1", [blk("One", "toolu_1", 1)]);
    await edit(w, MINE);
    older = true;
    await live(d, "conv-1", "conv-1", [{ plan: text("Two"), occurrence: "occ-x" }]);
    expect(await texts(w)).toEqual([MINE]);
  });
});
