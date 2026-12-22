// A run records the repository its folder holds (workflow_runs.repository), so a workspace whose repositories each have
// their own `change` counts each run on its own flow (web lib/line/flowPool.ts flowOfRun).
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

const api = anyApi as any;
const TOKEN = "p".repeat(64);

async function setup() {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const u = await ctx.db.insert("users", { name: "Ana" } as any);
    await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    await ctx.db.insert("conversations", { user_id: u, session_id: "s1", agent_type: "claude_code", status: "active", message_count: 0, is_private: true, started_at: now, updated_at: now, project_path: "/code/um", git_root: "/code/um", git_remote_url: "git@github.com:Union-AI/union-mobile.git" } as any);
  });
  const start = async (project_path?: string) => (await t.mutation(api.workflow_runs.createFromCli, { api_token: TOKEN, workflow_name: "change", ...(project_path ? { project_path } : {}) })).run_id;
  const repo = (id: string) => t.run(async (ctx) => ((await ctx.db.get(id as any)) as any).repository ?? null);
  return { t, start, repo };
}

test("a run started in a checkout, or a worktree inside it, records that repository; one elsewhere records none", async () => {
  const s = await setup();
  expect(await s.repo(await s.start("/code/um"))).toBe("union-ai/union-mobile");
  expect(await s.repo(await s.start("/code/um/.codecast/worktrees/x"))).toBe("union-ai/union-mobile");
  expect(await s.repo(await s.start("/code/other"))).toBeNull();
  expect(await s.repo(await s.start())).toBeNull();
});

test("the backfill stamps what it can, writes nothing dry, and a second run changes nothing", async () => {
  const s = await setup();
  const [um, other] = [await s.start("/code/um"), await s.start("/code/other")];
  await s.t.run((ctx) => ctx.db.patch(um as any, { repository: undefined }));
  const pass = (args = {}) => s.t.mutation((anyApi as any).workflow_runs.backfillRepository, args);
  expect(await pass()).toMatchObject({ dry: true, scanned: 2, stamped: 1, unknown: 1, cursor: null });
  expect(await s.repo(um)).toBeNull();
  await pass({ dry: false });
  expect([await s.repo(um), await s.repo(other)]).toEqual(["union-ai/union-mobile", null]);
  expect(await pass({ dry: false })).toMatchObject({ stamped: 0 });
});
