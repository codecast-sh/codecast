import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { hashToken } from "@platform/auth/convex";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { computeProjectContext } from "./projectContext";
import { sessionCardFor } from "./lib/sessionCard";
import { noMemoryFor } from "./lib/sessionStarts";

// THE rule for staying out of memory (lib/searchSelf.ts leavesNoMemory): what an
// agent's search, feed, similar and blame leave out, what the MCP read tools
// do not offer, and what a session started without memory is not told of the
// project. What the person sees (a call that names no session) never changes.

const token = "n".repeat(64);

async function seed() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "Viewer", email: "v@x.com" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "cli", created_at: now, last_used_at: now } as any);
    const conv = (session_id: string, title: string, extra: Record<string, unknown> = {}) =>
      ctx.db.insert("conversations", {
        user_id: user, agent_type: "claude_code", status: "active", message_count: 1, is_private: true,
        session_id, short_id: session_id.slice(0, 7), title, subtitle: "", idle_summary: "",
        started_at: now - 10_000, updated_at: now - 1000, ...extra,
      } as any);
    const quiet = await conv("quietsess", "quiet session", { no_memory: true });
    const plain = await conv("plainsess", "plain session");
    const say = (conversation_id: any, content: string) => ctx.db.insert("messages", { conversation_id, role: "assistant", content, timestamp: now - 2000 } as any);
    await say(quiet, "the zebra migration plan");
    await say(plain, "an older zebra migration attempt");
    for (const c of [quiet, plain]) await ctx.db.insert("file_touches", { user_id: user, conversation_id: c, file_path: "src/zebra.ts", operation: "edit", timestamp: now - 1500, message_index: 0 } as any);
    return { user, quiet, plain };
  });
  return { t, ...ids };
}

const titles = (r: any) => (r.conversations ?? r.sessions ?? []).map((c: any) => c.title).sort();

describe("what an agent's reads leave out", () => {
  test("search", async () => {
    const { t } = await seed();
    const ask = (extra: Record<string, unknown>) => t.query(anyApi.conversations.searchForCLI, { api_token: token, query: "zebra", ...extra }) as Promise<any>;
    expect(titles(await ask({ agent_read: true }))).toEqual(["plain session"]);
    expect(titles(await ask({}))).toEqual(["plain session", "quiet session"]);
  });

  test("the feed, and so the recent sessions list", async () => {
    const { t } = await seed();
    const ask = (extra: Record<string, unknown>) => t.query(anyApi.conversations.feedForCLI, { api_token: token, ...extra }) as Promise<any>;
    expect(titles(await ask({ agent_read: true }))).toEqual(["plain session"]);
    expect(titles(await ask({}))).toEqual(["plain session", "quiet session"]);
  });

  test("similar sessions and blame by file", async () => {
    const { t } = await seed();
    const similar = (extra: Record<string, unknown>) => t.mutation(anyApi.fileTouches.findSimilar, { api_token: token, file_path: "src/zebra.ts", ...extra }) as Promise<any>;
    expect(titles(await similar({ agent_read: true }))).toEqual(["plain session"]);
    expect(titles(await similar({}))).toEqual(["plain session", "quiet session"]);
    const blame = async (extra: Record<string, unknown>) =>
      ((await t.mutation(anyApi.fileTouches.findByFile, { api_token: token, file_path: "src/zebra.ts", ...extra })) as any).touches.map((x: any) => x.title).sort();
    expect(await blame({ agent_read: true })).toEqual(["plain session"]);
    expect(await blame({})).toEqual(["plain session", "quiet session"]);
  });

  test("the MCP session cards an outside agent reads", async () => {
    const { t, user, quiet, plain } = await seed();
    await t.run(async (ctx: any) => {
      expect(await sessionCardFor(ctx, user, await ctx.db.get(quiet))).toBeNull();
      expect((await sessionCardFor(ctx, user, await ctx.db.get(plain)))?.title).toBe("plain session");
    });
  });
});

describe("what a session without memory is told of its project", () => {
  test("the goal and instructions stay, the pinned docs go", async () => {
    const { t, user, quiet, plain } = await seed();
    await t.run(async (ctx: any) => {
      const project = await ctx.db.insert("projects", { user_id: user, title: "Zebra", goal: "ship it", instructions: "use bun", created_at: 1, updated_at: 1 } as any);
      await ctx.db.insert("docs", { user_id: user, project_id: project, title: "Why bun", content: "faster", pinned: true, doc_type: "note", source: "human", created_at: 1, updated_at: 1 } as any);
      const row = await ctx.db.get(project);
      const withMemory = await computeProjectContext(ctx, user, row, await ctx.db.get(plain));
      expect(withMemory?.memory.map((m) => m.title)).toEqual(["Why bun"]);
      const without = await computeProjectContext(ctx, user, row, await ctx.db.get(quiet));
      expect(without?.memory).toEqual([]);
      expect(without?.goal).toBe("ship it");
      expect(without?.instructions).toBe("use bun");
    });
  });
});

describe("what a new session starts with", () => {
  test("its own flag, or any parent's, never lost", async () => {
    const { t, quiet, plain } = await seed();
    await t.run(async (ctx: any) => {
      expect(await noMemoryFor(ctx, undefined)).toEqual({});
      expect(await noMemoryFor(ctx, undefined, plain)).toEqual({});
      expect(await noMemoryFor(ctx, true)).toEqual({ no_memory: true });
      expect(await noMemoryFor(ctx, undefined, quiet)).toEqual({ no_memory: true });
      expect(await noMemoryFor(ctx, undefined, plain, await ctx.db.get(quiet))).toEqual({ no_memory: true });
      // Asking for it off cannot undo a parent's.
      expect(await noMemoryFor(ctx, false, quiet)).toEqual({ no_memory: true });
    });
  });
});
