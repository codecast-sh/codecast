// A person whose display name was her address (or the part before the @) when she turned the setting on has it replaced
// there (lib/personNaming.settleName), so the three places that send the raw name out, the push title, the context line
// of a call ring and the hand-off roster, carry the name now stored.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { dmRoomKey } from "@codecast/shared/contracts";

setDefaultTimeout(60_000);
const LEAK = /mia\.cole/i;

async function world(name: string) {
  const w = await hideWorld(false);
  await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.mia, { name });
    await ctx.db.patch(w.team, { features: { calls: true } });
    await ctx.db.patch(w.max, { push_token: "ExponentPushToken[old-rows-max]", notifications_enabled: true });
  });
  await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
  return w;
}

for (const name of [MIA, "mia.cole"]) {
  describe(`the name is ${name}`, () => {
    test("the push title of a notification is not it, the name was replaced", async () => {
      const w = await world(name);
      const task = await w.t.run((ctx: any) => ctx.db.insert("tasks", { team_id: w.team, workspace: `team:${w.team}`, user_id: w.ada, creator_user_id: w.ada, title: "T", short_id: "sh-1", task_type: "task", priority: "medium", source: "human", status: "open", created_at: 1, updated_at: 1 }));
      await w.t.mutation(internal.notificationRouter.emit, { event_type: "task_commented", actor_user_id: w.mia, entity_type: "task", entity_id: String(task), message: "left a note", recipient_ids: [w.max] });
      const outbox = await w.t.run((ctx: any) => ctx.db.query("push_outbox").collect());
      expect(outbox.length).toBeGreaterThan(0);
      expect(JSON.stringify(outbox)).not.toMatch(LEAK);
      expect(outbox.map((r: any) => r.title)).toContain("Teammate");
    });

    test("the context line of a call ring is not it, the name was replaced", async () => {
      const w = await world(name);
      await w.as(w.ada).mutation(api.calls.invite, { room_key: dmRoomKey(String(w.ada), String(w.mia)), to_users: [w.max] });
      const invites = await w.t.run((ctx: any) => ctx.db.query("call_invites").collect());
      expect(invites.some((i: any) => /^with /.test(i.anchor_title ?? ""))).toBe(true);
      expect(JSON.stringify(invites)).not.toMatch(LEAK);
    });

    test("the hand-off roster is not it, the name was replaced", async () => {
      const w = await world(name);
      const conv = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ada, team_id: w.team, workspace: `team:${w.team}`, session_id: "s-old", agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 1, is_private: false, status: "active" }));
      const decision = await w.t.run((ctx: any) => ctx.db.insert("session_decisions", { conversation_id: conv, team_id: w.team, short_id: "sd-1", status: "pending", question: "ok?", created_at: 1, updated_at: 1 } as any));
      const read: any = await w.as(w.max).query(api.decisionHandoff.handoffParty, { decision_id: String(decision) });
      expect(read?.people?.length ?? 0).toBeGreaterThan(0);
      expect(JSON.stringify(read)).not.toMatch(LEAK);
    });
  });
}
