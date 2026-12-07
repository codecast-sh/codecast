import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const TOKEN = "dead-fork-point-token";

// ct-106659: daemons before the fix read a SessionStart hook's attachment as
// every fresh `claude -p` run's fork point, so the run stayed an inbox card
// and the server refused the subagent mark a repair later asked for.
async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const me = await ctx.db.insert("users", { name: "Me", emailVerificationTime: 1 } as any);
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    const origin = await ctx.db.insert("conversations", {
      user_id: me, agent_type: "claude_code", session_id: "origin", project_path: "/tmp/p",
      started_at: now, updated_at: now, message_count: 1, status: "active",
    } as any);
    await ctx.db.insert("messages", { conversation_id: origin, message_uuid: "real-fork-point", role: "user", content: "hi", timestamp: now } as any);
    return { me };
  });
  const create = async (args: Record<string, unknown>) => {
    const id = await t.mutation(api.conversations.createConversation, { user_id: ids.me, project_path: "/tmp/p", agent_type: "claude_code", api_token: TOKEN, ...args } as any);
    return (await t.run((ctx) => ctx.db.get(id as any))) as any;
  };
  return { create };
}

describe("a repair's subagent mark on a row with a fork point", () => {
  test("a fork point no stored message holds is cleared and the run leaves the inbox", async () => {
    const { create } = await world();
    const leaked = await create({ session_id: "ok-run", cli_flags: "--print", parent_message_uuid: "hook-attachment-uuid" });
    expect(leaked.is_subagent).toBeFalsy();
    const repaired = await create({ session_id: "ok-run", is_subagent: true });
    expect(repaired.is_subagent).toBe(true);
    expect(repaired.parent_message_uuid).toBeUndefined();
  });

  test("a real fork keeps its fork point and stays top-level", async () => {
    const { create } = await world();
    await create({ session_id: "fork", parent_message_uuid: "real-fork-point" });
    const after = await create({ session_id: "fork", is_subagent: true });
    expect(after.parent_message_uuid).toBe("real-fork-point");
    expect(after.is_subagent).toBeFalsy();
  });
});
