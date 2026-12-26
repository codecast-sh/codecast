// `cast task show` reads a task through /cli/work/get (tasks.get): a synced task carries its tracker's own fields
// with it (issue-sync.md S14), a task nobody synced carries none, and a person who cannot open the task gets nothing.
// An older CLI ignores the extra key and a newer CLI against an older server finds none, so neither needs a release.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";

const TOKEN = "t".repeat(64);
const OTHER_TOKEN = "u".repeat(64);
setDefaultTimeout(30_000);

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./tasks.ts": () => import("./tasks"),
  "./sessionOwnership.ts": () => import("./sessionOwnership"),
  "./notificationRouter.ts": () => import("./notificationRouter"),
};

async function setup() {
  const t = convexTest(schema, modules);
  const now = Date.now();
  await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Owner" } as any);
    const stranger = await ctx.db.insert("users", { name: "Stranger" } as any);
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    await ctx.db.insert("api_tokens", { user_id: stranger, token_hash: await hashToken(OTHER_TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const task = (shortId: string, over: Record<string, unknown> = {}) => ctx.db.insert("tasks", {
      user_id: owner, workspace: `user:${owner}`, short_id: shortId, title: `task ${shortId}`, task_type: "task", status: "open", priority: "medium",
      blocks: [], source: "human", attempt_count: 0, retry_count: 0, max_retries: 3, created_at: now, updated_at: now, ...over,
    } as any);
    const synced = await task("ct-1", { external: { provider: "linear", identifier: "ENG-1", url: "https://linear.app/acme/issue/ENG-1" } });
    await task("ct-2");
    await ctx.db.insert("task_tracker_fields", { task_id: synced, fields: [{ key: "estimate", type: "number", number: 5 }], remote_updated_at: now } as any);
  });
  return t;
}

const get = (t: any, short_id: string, api_token = TOKEN) => t.query(api.tasks.get, { api_token, short_id });

describe("tracker fields on /cli/work/get", () => {
  test("a synced task carries the fields held for it", async () => {
    const t = await setup();
    expect((await get(t, "ct-1"))?.tracker_fields).toEqual([{ key: "estimate", type: "number", number: 5 }]);
  });

  test("a task nobody synced carries none", async () => {
    const t = await setup();
    expect((await get(t, "ct-2"))?.tracker_fields).toBeUndefined();
  });

  test("a synced task with no row yet carries an empty list", async () => {
    const t = await setup();
    await t.run(async (ctx: any) => { for (const row of await ctx.db.query("task_tracker_fields").collect()) await ctx.db.delete(row._id); });
    expect((await get(t, "ct-1"))?.tracker_fields).toEqual([]);
  });

  test("a person who cannot open the task gets nothing at all", async () => {
    const t = await setup();
    expect(await get(t, "ct-1", OTHER_TOKEN)).toBeNull();
  });
});
