// The line a fork or a backend switch writes into a running conversation (cli claudeSdk/forkNotice.ts):
// a system row, subtype "informational". It tells the person something about how the session opened,
// so it is no error on the session (session_error would mark a healthy session failed), no turn of the
// agent and none of the person's, and a later fork leaves it behind.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { forkNoticeUuid } from "@codecast/shared/contracts";

const TEXT = "The original session is pinned to a Claude account. This fork runs on this machine's default account.";

async function running() {
  const t = convexTest(schema, allModules);
  const { user, conv } = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    const conv = await ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", session_id: "s1", project_path: "/p", started_at: now - 5000, updated_at: now - 1000,
      message_count: 2, is_private: true, status: "active", owner_device_id: "laptop", title: "t", skip_title_generation: true,
    } as any);
    await ctx.db.insert("messages", { conversation_id: conv, message_uuid: "m0", role: "user", content: "hello", timestamp: now - 3000 });
    await ctx.db.insert("messages", { conversation_id: conv, message_uuid: "m1", role: "assistant", content: "hi", timestamp: now - 2000 });
    await ctx.db.insert("managed_sessions", { session_id: "s1", user_id: user, pid: 1, conversation_id: conv, started_at: now - 4000, last_heartbeat: now, agent_status: "working", agent_status_updated_at: now } as any);
    return { user, conv };
  });
  const authed = t.withIdentity({ subject: `${user}|session` });
  const write = (uuid: string, content = TEXT) => authed.mutation(api.messages.addMessages, {
    conversation_id: conv,
    messages: [{ message_uuid: uuid, role: "system", subtype: "informational", content, timestamp: Date.now() }],
  } as any);
  const snapshot = () => t.run(async (ctx) => ({
    conv: await ctx.db.get(conv) as any,
    session: (await ctx.db.query("managed_sessions").collect())[0] as any,
    notifications: (await ctx.db.query("notifications").collect()).length,
    messages: (await ctx.db.query("messages").collect()).filter((m: any) => m.conversation_id === conv),
  }));
  return { t, conv, write, snapshot };
}

describe("a notice in a running conversation", () => {
  test("is no error, no agent turn and no person's message", async () => {
    const { write, snapshot } = await running();
    const before = await snapshot();
    await write(forkNoticeUuid("c1"));
    const after = await snapshot();
    // Nothing a status, a bucket, an unread mark, a title or a push reads moved: only the row's own count and clock.
    const moved = Object.keys({ ...before.conv, ...after.conv }).filter((k) => JSON.stringify(before.conv[k]) !== JSON.stringify(after.conv[k])).sort();
    expect(moved.filter((k) => !["message_count", "updated_at", "transcript_revision"].includes(k))).toEqual([]);
    expect(after.conv.session_error).toBeUndefined();
    expect(after.conv.pending_api_error).toBeFalsy();
    expect(after.session.agent_status).toBe(before.session.agent_status);
    expect(after.notifications).toBe(before.notifications);
    const row = after.messages.find((m: any) => m.message_uuid === forkNoticeUuid("c1"));
    expect(row).toMatchObject({ role: "system", subtype: "informational", content: TEXT });
  });

  test("ends no wait: a question up with the person and a dialog open in the terminal both stay", async () => {
    const { t, conv, write, snapshot } = await running();
    const open = { wait_up_at: 5, wait_up_count: 2, dialog_count: 2, dialog_key: "d1", dialog_at: 5 };
    await t.run(async (ctx) => { await ctx.db.patch(conv, open as any); });
    await write(forkNoticeUuid("c1"));
    // The counts follow the row, so "no message since" still holds.
    expect((await snapshot()).conv).toMatchObject({ ...open, wait_up_count: 3, dialog_count: 3, message_count: 3 });
  });

  test("written twice under its fixed uuid is one row", async () => {
    const { write, snapshot } = await running();
    await write(forkNoticeUuid("c1"));
    await write(forkNoticeUuid("c1"));
    const after = await snapshot();
    expect(after.messages.filter((m: any) => m.message_uuid === forkNoticeUuid("c1"))).toHaveLength(1);
    expect(after.conv.message_count).toBe(3);
  });
});
