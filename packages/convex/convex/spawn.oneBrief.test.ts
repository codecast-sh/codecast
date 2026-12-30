// `cast spawn --one-brief` and a one_brief=true station mark their session at launch; nothing else does.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

setDefaultTimeout(120_000);
const TOKEN = "one-brief-token";

test("only a launch that asks for it is held to its brief", async () => {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "Riley" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: "box-1", label: "buildbox", platform: "linux", last_seen: now, local_project_roots: ["/repo"] } as any);
  });
  const spawn = async (extra: Record<string, unknown>) => {
    const { conversation_id } = await t.mutation((api as any).spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: "/repo", git_root: "/repo", device: "box-1", prompt: "review it", ...extra });
    return (await t.run((ctx) => ctx.db.get(conversation_id))) as any;
  };
  expect((await spawn({ one_brief: true })).one_brief).toBe(true);
  expect((await spawn({})).one_brief).toBeUndefined();
});
