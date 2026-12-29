// A trigger edited hundreds of times holds more history than one query may
// return (16 MiB) or one mutation may read. `cast trigger history tr-34385`
// failed at 26 MiB on Dec 25. One that fires often gathers thousands of
// skipped firings the same way. Both are read and erased in pages, checked
// here under Convex's own transaction limits.
// Run: bun test convex/agentTasks.longHistory.test.ts
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { getConvexSize } from "convex/values";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { deleteTaskCascade } from "./agentTasks";

const PROMPT = "x".repeat(50_000);

async function world(has: { edits?: number; prompt?: string; skips?: number; output?: string }) {
  const { edits = 0, prompt = PROMPT, skips = 0, output = "" } = has;
  const t = convexTest({ schema, modules: allModules, transactionLimits: true });
  const { task, other, owner } = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Owner" });
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken("owner-token"), name: "t", created_at: 1, last_used_at: 1 });
    const insert = (title: string) => ctx.db.insert("agent_tasks", { title, prompt, schedule_type: "recurring", interval_ms: 60_000, mode: "apply", user_id: owner, short_id: `tr-${title}`, status: "paused", retry_count: 0, max_retries: 3, run_count: 0, created_at: 1 } as any);
    return { task: await insert("now"), other: await insert("other"), owner };
  });
  // Seeded in batches, since a seeding transaction has the same limits.
  const seed = async (count: number, batch: number, insert: (ctx: any, n: number) => Promise<unknown>) => {
    for (let from = 1; from <= count; from += batch) {
      await t.run(async (ctx) => { for (let n = from; n < Math.min(from + batch, count + 1); n++) await insert(ctx, n); });
    }
  };
  const edit = (task_id: any) => (ctx: any, revision: number) => ctx.db.insert("agent_task_revisions", {
    task_id, revision, actor_user_id: owner, source: "cli", changed_fields: ["title"], created_at: revision,
    before: { title: `title ${revision}`, prompt, schedule_type: "recurring", interval_ms: 60_000, mode: "apply" },
  });
  const skip = (task_id: any) => (ctx: any, n: number) => ctx.db.insert("agent_task_precheck_skips", { task_id, user_id: owner, command: "true", timed_out: false, duration_ms: 1, output, reason: "nothing new", created_at: n });
  await seed(edits, 100, edit(task));
  await seed(skips, 1000, skip(task));
  await seed(1, 1, edit(other));
  await seed(1, 1, skip(other));

  const history = (before?: number) => t.query(anyApi.agentTasks.listRevisions, { api_token: "owner-token", task_id: task, ...(before === undefined ? {} : { before }) });
  const left = async (table: "agent_task_revisions" | "agent_task_precheck_skips", id: any) => {
    let count = 0;
    for (let cursor: string | null = null, done = false; !done; ) {
      const page: any = await t.run((ctx) => ctx.db.query(table).withIndex("by_task", (q: any) => q.eq("task_id", id)).paginate({ cursor, numItems: 100 }));
      count += page.page.length;
      cursor = page.continueCursor;
      done = page.isDone;
    }
    return count;
  };
  const of = async (id: any) => ({ edits: await left("agent_task_revisions", id), skips: await left("agent_task_precheck_skips", id) });
  /** Delete the trigger, then run the batches it leaves, as the scheduler would. Returns how many there were. */
  const erase = async () => {
    const asked: any[] = [];
    await t.run(async (ctx) => {
      await deleteTaskCascade({ db: ctx.db, scheduler: { runAfter: async (_ms, _fn, args) => asked.push(args) } }, (await ctx.db.get(task))!);
    });
    expect(await t.run((ctx) => ctx.db.get(task))).toBeNull();
    let batches = 0;
    for (; asked.length && Object.values(await of(task)).some((n) => n > 0); batches++) {
      expect(asked).toEqual([{ task_id: task }]);
      await t.mutation(anyApi.agentTasks.eraseHistoryRest, { task_id: task });
    }
    return batches;
  };
  return { t, task, other, history, of, erase };
}

test("a long history comes in pages that fit, each edit once, none left out", async () => {
  const w = await world({ edits: 300 });
  const seen: number[] = [];
  let pages = 0;
  for (let before: number | undefined; ; ) {
    const page: any = await w.history(before);
    pages++;
    expect(getConvexSize(page)).toBeLessThan(8 * 2 ** 20);
    if (before === undefined) expect(page.edit_count).toBe(300);
    else expect(page.edit_count).toBeUndefined();
    const revisions = page.revisions.map((r: any) => r.revision);
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
    seen.unshift(...revisions);
    before = page.next_before;
    if (before === undefined) break;
  }
  expect(pages).toBeGreaterThan(1);
  expect(seen).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
}, 60_000);

test("a short history is one page, and an unedited trigger has none", async () => {
  const page: any = await (await world({ edits: 3, prompt: "short" })).history();
  expect(page.revisions.map((r: any) => r.before.title)).toEqual(["title 1", "title 2", "title 3"]);
  expect(page).toMatchObject({ edit_count: 3, current: { title: "now" } });
  expect(page.next_before).toBeUndefined();
  expect(await (await world({})).history()).toMatchObject({ edit_count: 0, revisions: [] });
}, 60_000);

const DELETES: Array<[string, Parameters<typeof world>[0]]> = [
  ["many edits", { edits: 400 }],
  ["many skipped firings", { prompt: "short", skips: 17_000 }],
  ["skipped firings with long output", { prompt: "short", skips: 8_000, output: "y".repeat(2_000) }],
  ["both", { edits: 150, skips: 3_000 }],
];
for (const [what, has] of DELETES) {
  test(`deleting a trigger with ${what} erases it all in batches, and only its own`, async () => {
    const w = await world(has);
    expect(await w.erase()).toBeGreaterThan(0);
    expect(await w.of(w.task)).toEqual({ edits: 0, skips: 0 });
    expect(await w.of(w.other)).toEqual({ edits: 1, skips: 1 });
  }, 60_000);
}

test("a short history goes with its trigger at once", async () => {
  const w = await world({ edits: 3, prompt: "short", skips: 3 });
  expect(await w.erase()).toBe(0);
  expect(await w.of(w.task)).toEqual({ edits: 0, skips: 0 });
}, 60_000);

test("a trigger that still exists keeps its history", async () => {
  const w = await world({ edits: 3, prompt: "short", skips: 3 });
  await w.t.mutation(anyApi.agentTasks.eraseHistoryRest, { task_id: w.task });
  expect(await w.of(w.task)).toEqual({ edits: 3, skips: 3 });
}, 60_000);
