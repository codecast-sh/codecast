// ct-109029: a watched session's flush replaces the bell's session_activity row
// every batch, so a click on the row the bell painted a moment ago names a row
// that is gone. The click must go through quietly (no "Mark notification read
// didn't go through" toast) and leave the session read in the bell.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

test("clicking a bell row a later flush replaced: no error, and the session reads as seen", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const { ben, conv } = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana", notifications_enabled: true } as any);
    const ben = await ctx.db.insert("users", { name: "Ben", notifications_enabled: true } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ben, team_id: team, role: "member", joined_at: 2 } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ana, agent_type: "claude_code", session_id: "sess-1", started_at: now - 600_000,
      updated_at: now - 1_000, message_count: 2, is_private: false, status: "active", team_id: team,
      title: "Fix billing", project_path: "/repo/billing", git_root: "/repo/billing",
    } as any);
    return { ben, conv };
  });
  const asBen = t.withIdentity({ subject: `${ben}|session` });
  await asBen.mutation(api.sessionWatch.setLevel, { conversation_id: conv, level: "all" });
  const benActivity = () =>
    t.run(async (ctx) =>
      (await ctx.db.query("notifications").collect()).filter(
        (n) => n.recipient_user_id === ben && n.conversation_id === conv && n.type === "session_activity",
      ),
    );
  const reply = (content: string, at: number) =>
    t.run(async (ctx) => {
      await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content, timestamp: at } as any);
    });

  // First batch: the bell paints this row.
  await t.run((ctx) => ctx.db.patch(conv, { watch_flushed_at: now - 10_000 }));
  await reply("Reading the invoice code", now - 5_000);
  await t.mutation(internal.sessionWatch.flushWatchedActivity, { conversation_id: conv });
  const [painted] = await benActivity();
  expect(painted).toBeDefined();

  // The session keeps working: the next batch replaces the row before Ben clicks.
  await reply("Found the rounding bug", now - 1_000);
  await t.mutation(internal.sessionWatch.flushWatchedActivity, { conversation_id: conv });
  expect((await benActivity()).length).toBe(1);

  // Ben clicks the row the bell painted. The read mark must not fail…
  let failure: string | null = null;
  try {
    await asBen.mutation(api.dispatch.dispatch, { action: "markNotificationRead", args: [painted._id] });
  } catch (e) {
    failure = e instanceof Error ? e.message.split("\n")[0] : String(e);
  }
  expect(failure).toBeNull();

  // …and the bell no longer counts the session he just opened.
  expect((await benActivity()).filter((n) => !n.read)).toEqual([]);

  // A batch landing after the click still rings once, unread.
  await reply("Pushed the fix", Date.now() + 1);
  await t.mutation(internal.sessionWatch.flushWatchedActivity, { conversation_id: conv });
  const after = await benActivity();
  expect(after.length).toBe(1);
  expect(after[0].read).toBe(false);
});
