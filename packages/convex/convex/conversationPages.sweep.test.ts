import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

const api = anyApi as any;

// A thread's pages are every page its messages link to, wherever they were
// published: a page an earlier part of the thread linked stays in the header
// gallery no matter which window of the transcript is loaded.
describe("conversation_pages", () => {
  test("the sweep indexes every real page the history links to, once", async () => {
    const t = convexTest(schema, allModules);
    const { owner, conv } = await t.run(async (ctx) => {
      const owner = await ctx.db.insert("users", { name: "Ana" } as any);
      const conv = await ctx.db.insert("conversations", { user_id: owner, is_private: true, agent_type: "claude_code", status: "active", started_at: 0, updated_at: 1, message_count: 3 } as any);
      const elsewhere = await ctx.db.insert("conversations", { user_id: owner, is_private: true, agent_type: "claude_code", status: "active", started_at: 0, updated_at: 1, message_count: 0 } as any);
      for (const slug of ["workerPage123", "republished99"]) {
        await ctx.db.insert("artifacts", { slug, user_id: owner, session_conversation_id: elsewhere, created_at: 5, updated_at: 5, title: slug } as any);
      }
      const msg = (timestamp: number, content: string) =>
        ctx.db.insert("messages", { conversation_id: conv, role: "assistant", timestamp, content } as any);
      await msg(10, "The worker published https://codecast.sh/a/workerPage123.");
      await msg(20, "Example only: https://codecast.sh/a/notARealPage1");
      await msg(30, "[again](https://codecast.sh/a/workerPage123) and\nhttps://codecast.sh/a/republished99");
      return { owner, conv };
    });

    const asOwner = t.withIdentity({ subject: `${owner}|session` });
    await asOwner.mutation(api.messages.backfillConversationImages, { conversation_id: conv });
    // convex-test runs a runAfter(0) job on its own: wait for the sweep to
    // stamp the conversation rather than catching the job while it is pending.
    const sweeps = () => t.run(async (ctx) =>
      (await ctx.db.system.query("_scheduled_functions").collect())
        .filter((f: any) => f.name.includes("backfillConversationImagesPage")));
    for (let i = 0; i < 200; i++) {
      await t.finishInProgressScheduledFunctions();
      const row = (await t.run((ctx) => ctx.db.get(conv))) as any;
      if (row.pages_backfilled_at !== undefined) break;
      await new Promise((r) => setTimeout(r, 5));
    }
    const [job] = await sweeps();
    expect(job.args[0]).toEqual({ conversation_id: conv, images: true, pages: true });

    const list = await asOwner.query(api.conversationPages.list, { conversation_id: conv });
    expect(list.pages).toEqual([{ slug: "workerPage123", created_at: 10 }, { slug: "republished99", created_at: 30 }]);
    const stamped = (await t.run((ctx) => ctx.db.get(conv))) as any;
    expect(typeof stamped.pages_backfilled_at).toBe("number");
    expect(typeof stamped.images_backfilled_at).toBe("number");
    // Once both are stamped, another open schedules nothing.
    await asOwner.mutation(api.messages.backfillConversationImages, { conversation_id: conv });
    expect(await sweeps()).toHaveLength(1);
    const rows = await t.run((ctx) => ctx.db.query("conversation_pages").collect());
    expect(rows.length).toBe(2);
  });
});
