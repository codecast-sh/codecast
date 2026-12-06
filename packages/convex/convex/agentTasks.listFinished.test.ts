// The trigger list a current CLI asks for is the armed ones, and finished
// history comes only on request (or to a CLI from before the flag), capped: one account's 4,830 completed triggers pushed the
// whole list past Convex's 16 MiB return limit (2026-12-04).
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { presentToken } from "@platform/auth/convex";
import { FINISHED_LIST_CAP } from "./agentTasks";

setDefaultTimeout(120_000);

test("finished triggers stay out of the default list and come back capped, newest first kept", async () => {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx: any) => {
    const me = await ctx.db.insert("users", { name: "Ada", email: "ada@x.dev" });
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken("cli_secret"), name: "mac", created_at: 1, last_used_at: 1, device_id: "dev-1" });
    const task = (title: string, status: string) => ctx.db.insert("agent_tasks", { user_id: me, title, prompt: title, status, schedule_type: "once", run_at: 1, created_at: 1, updated_at: 1 });
    await task("armed", "scheduled");
    await task("held", "paused");
    await task("broke", "failed");
    for (let i = 0; i < FINISHED_LIST_CAP + 3; i++) await task(`done-${i}`, "completed");
  });
  const api_token = presentToken("cli_secret", "dev-1");

  const armed = await t.query(api.agentTasks.listTasks, { api_token, include_finished: false });
  expect(armed.map((r: any) => r.title)).toEqual(["armed", "held"]);

  // A CLI from before the flag sends none and filters finished rows itself, so
  // it still gets the capped history its `--all` shows.
  const legacy = await t.query(api.agentTasks.listTasks, { api_token });
  expect(legacy.filter((r: any) => r.status === "completed").length).toBe(FINISHED_LIST_CAP);
  expect(legacy.map((r: any) => r.title)).toContain("broke");

  const all = await t.query(api.agentTasks.listTasks, { api_token, include_finished: true });
  const done = all.filter((r: any) => r.status === "completed").map((r: any) => r.title);
  expect(done.length).toBe(FINISHED_LIST_CAP);
  expect(done).not.toContain("done-0");
  expect(done.at(-1)).toBe(`done-${FINISHED_LIST_CAP + 2}`);
  expect(all.map((r: any) => r.title)).toContain("broke");
  expect(all[0].title).toBe("armed");

  const completed = await t.query(api.agentTasks.listTasks, { api_token, status: "completed" });
  expect(completed.length).toBe(FINISHED_LIST_CAP);
});
