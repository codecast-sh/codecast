// A waiting flow run asks /cli/work/get where its task stands over and over: `standing` answers that off the task's own
// row, with every field the runner's reads name, and opens to nobody the whole task is closed to.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";

const TOKEN = "t".repeat(64);
const OTHER_TOKEN = "u".repeat(64);
setDefaultTimeout(30_000);

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./tasks.ts": () => import("./tasks"),
};

const wait = { id: "w1", kind: "time", state: "waiting", until: 5_000, created_at: 1 };
const verdict = { verdict: "changes", at: 7, note: "fix the count" };

async function setup() {
  const t = convexTest(schema, modules);
  const now = Date.now();
  await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Owner" } as any);
    const stranger = await ctx.db.insert("users", { name: "Stranger" } as any);
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    await ctx.db.insert("api_tokens", { user_id: stranger, token_hash: await hashToken(OTHER_TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const task = await ctx.db.insert("tasks", {
      user_id: owner, workspace: `user:${owner}`, short_id: "ct-1", title: "task", description: "long ".repeat(200), task_type: "task", status: "in_review", execution_status: "done", priority: "medium",
      blocks: [], blocked_by: ["ct-8"], waiting_since: 3, waits: [wait], review_verdict: verdict, source: "human", attempt_count: 0, retry_count: 0, max_retries: 3, created_at: now, updated_at: now,
    } as any);
    await ctx.db.insert("task_comments", { task_id: task, author: "a", text: "a comment", comment_type: "note", created_at: now } as any);
  });
  return t;
}

const get = (t: any, over: Record<string, unknown> = {}) => t.query(api.tasks.get, { api_token: TOKEN, short_id: "ct-1", ...over });

test("standing answers what a waiting run reads, and nothing else", async () => {
  const t = await setup();
  const whole = await get(t);
  const { _id, ...standing } = await get(t, { standing: true });
  expect(_id).toBe(whole._id);
  expect(standing).toEqual({ short_id: "ct-1", status: "in_review", execution_status: "done", blocked_by: ["ct-8"], waiting_since: 3, waits: [wait], review_verdict: verdict });
  for (const [field, value] of Object.entries(standing)) expect(whole[field]).toEqual(value);
  expect(whole.comments).toHaveLength(1);
});

test("a person who cannot open the task gets nothing", async () => {
  const t = await setup();
  expect(await get(t, { standing: true, api_token: OTHER_TOKEN })).toBeNull();
});
