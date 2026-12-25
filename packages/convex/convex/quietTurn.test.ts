import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { allModules } from "./testModules.testkit";
import { internal } from "./_generated/api";
import schema from "./schema";

for (const status of ["idle", "dormant", "hibernated"] as const) {
  test(`a ${status} turn resumes once, only while its request is current and has no wake`, async () => {
    const t = convexTest(schema, allModules);
    const now = Date.now();
    const at = now - 3 * 60 * 60_000;
    const conversation_id = await t.run(async ctx => {
      const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
      const id = await ctx.db.insert("conversations", {
        user_id, agent_type: "claude_code", session_id: "quiet", started_at: at, updated_at: at,
        message_count: 2, is_private: true, status: "active", last_person_turn_at: at,
      } as any);
      await ctx.db.insert("managed_sessions", {
        session_id: "quiet", user_id, pid: 1, started_at: at, last_heartbeat: now,
        conversation_id: id, agent_status: status, agent_status_updated_at: at,
      } as any);
      for (const [role, content] of [["user", "Fix the test"], ["assistant", "Checking the failure"]]) {
        await ctx.db.insert("messages", { conversation_id: id, timestamp: at + (role === "user" ? 0 : 1), role, content } as any);
      }
      return id;
    });
    const snapshot = await t.query(internal.idleSummary.getMessagesForSummary, { conversation_id });
    const apply = (revision = snapshot!.revision) => t.mutation(internal.idleSummary.setIdleSummary,
      { conversation_id, revision, status_ts: at, settle_verdict: "stalled" });
    const queued = () => t.run(ctx => ctx.db.query("pending_messages").collect());
    for (const status_ts of [undefined, at - 1]) {
      await t.mutation(internal.idleSummary.setIdleSummary,
        { conversation_id, revision: snapshot!.revision, status_ts, settle_verdict: "stalled" });
    }
    expect(await queued()).toHaveLength(0);
    await t.run(ctx => ctx.db.patch(conversation_id, { transcript_revision: 1 }));
    await apply();
    await t.run(ctx => ctx.db.patch(conversation_id, { transcript_revision: undefined }));
    expect(await queued()).toHaveLength(0);
    await t.run(ctx => ctx.db.patch(conversation_id, { armed_trigger_kind: "once" }));
    await apply();
    expect(await queued()).toHaveLength(0);
    await t.run(ctx => ctx.db.patch(conversation_id, { armed_trigger_kind: undefined }));
    await t.run(ctx => ctx.db.patch(conversation_id, { thread_state_status: "blocked" }));
    await apply();
    expect(await queued()).toHaveLength(0);
    await t.run(ctx => ctx.db.patch(conversation_id, { thread_state_status: undefined }));
    await apply();
    await apply();
    expect(await queued()).toHaveLength(1);
  }, 30_000);
}
