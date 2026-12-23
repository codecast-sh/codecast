// A task comment is stored with its author's name for every reader. A person whose display name is her address
// (sign-in fills some with it) or the part before the @ has it replaced when she turns the setting on, so the author
// lines of the retry, the execution status and the board's comment never carry it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { hideWorld, MIA } from "./hideEmail.testkit";

setDefaultTimeout(60_000);
const TOKEN = "t".repeat(64);

async function world(name: string | undefined, over: Record<string, unknown> = {}) {
  const w = await hideWorld(false);
  const task = await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.mia, { name });
    await ctx.db.insert("api_tokens", { user_id: w.mia, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 } as any);
    return ctx.db.insert("tasks", { team_id: w.team, workspace: `team:${w.team}`, user_id: w.mia, creator_user_id: w.mia, title: "T", short_id: "ta-1", task_type: "task", priority: "medium", source: "human", status: "open", created_at: 1, updated_at: 1, ...over } as any);
  });
  await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
  const authors = async () => w.t.run(async (ctx: any) => (await ctx.db.query("task_comments").collect()).map((c: any) => c.author));
  return { ...w, task, authors };
}

for (const name of [MIA, "mia.cole"]) {
  describe(`the name is ${name}`, () => {
    test("the execution comment is signed by the neutral word", async () => {
      const w = await world(name);
      await w.t.mutation(api.tasks.updateExecutionStatus, { api_token: TOKEN, short_id: "ta-1", execution_status: "done", execution_comment: "finished" });
      expect(await w.authors()).toEqual(["Teammate"]);
    });

    test("the retry that blocks a task is signed by the neutral word", async () => {
      const w = await world(name, { retry_count: 2, max_retries: 3 });
      await w.t.mutation(api.tasks.incrementRetryCount, { api_token: TOKEN, short_id: "ta-1" });
      expect(await w.authors()).toEqual(["Teammate"]);
    });

    test("the scheduled retry is signed by the neutral word", async () => {
      const w = await world(name);
      await w.t.mutation(api.tasks.scheduleRetry, { api_token: TOKEN, short_id: "ta-1" });
      expect(await w.authors()).toEqual(["Teammate"]);
    });

    test("the board's comment is signed by the neutral word", async () => {
      const w = await world(name);
      await w.as(w.mia).mutation(api.tasks.webAddComment, { short_id: "ta-1", text: "hello", comment_type: "note" } as any);
      expect(await w.authors()).toEqual(["Teammate"]);
    });
  });
}

test("a plain name stays the author", async () => {
  const w = await world("Mia");
  await w.t.mutation(api.tasks.updateExecutionStatus, { api_token: TOKEN, short_id: "ta-1", execution_status: "done", execution_comment: "finished" });
  expect(await w.authors()).toEqual(["Mia"]);
});
