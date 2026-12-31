// The daemon reads this answer at every launch of a session (start, resume, revive,
// account or agent switch, fork), so the flag a session was born with reaches the
// agent it starts without a new function (docs/architecture/no-memory.md).
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

test("getProjectInfo says whether the session runs without memory, and a person with no access to the session gets no row", async () => {
  const t = convexTest(schema, allModules);
  const [me, other] = await t.run(async (ctx: any) => [
    await ctx.db.insert("users", { name: "D", email: "d@x.dev" }),
    await ctx.db.insert("users", { name: "O", email: "o@x.dev" }),
  ]);
  const conv = (fields: Record<string, unknown>) => t.run((ctx: any) => ctx.db.insert("conversations", {
    user_id: me, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1,
    message_count: 0, is_private: true, status: "active", project_path: "/work/app", ...fields,
  })) as Promise<Id<"conversations">>;
  const quiet = await conv({ no_memory: true });
  const plain = await conv({});
  const as = (user: Id<"users">) => t.withIdentity({ subject: `${user}|session` });
  const info = (user: Id<"users">, id: Id<"conversations">) => as(user).query(api.conversations.getProjectInfo, { conversation_id: id });

  expect(await info(me, quiet)).toMatchObject({ no_memory: true });
  expect(await info(me, plain)).toMatchObject({ no_memory: false });
  expect(await info(other, quiet)).toBeNull();
});
