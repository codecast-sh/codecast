// A person who hides their address and whose display name is still it (a row written before the setting, or before a
// writer refused it) reads as a name that is not it in the four places that sent the raw name out: the push title, the
// last comment author on a session, the context line of a call ring and the hand-off roster.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { dmRoomKey } from "@codecast/shared/contracts";
import { makeFakeDb } from "./testDb";
import { refreshCommentSignal } from "./comments";
import { commentRow } from "./testComments";

setDefaultTimeout(60_000);
const LEAK = /mia\.cole/i;

async function world(name: string) {
  const w = await hideWorld(true);
  await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.mia, { name });
    await ctx.db.patch(w.team, { features: { calls: true } });
    await ctx.db.patch(w.max, { push_token: "ExponentPushToken[old-rows-max]", notifications_enabled: true });
  });
  return w;
}

for (const name of [MIA, "mia.cole"]) {
  describe(`the name is ${name}`, () => {
    test("the push title of a notification is not it", async () => {
      const w = await world(name);
      const task = await w.t.run((ctx: any) => ctx.db.insert("tasks", { team_id: w.team, workspace: `team:${w.team}`, user_id: w.ada, creator_user_id: w.ada, title: "T", short_id: "sh-1", task_type: "task", priority: "medium", source: "human", status: "open", created_at: 1, updated_at: 1 }));
      await w.t.mutation(internal.notificationRouter.emit, { event_type: "task_commented", actor_user_id: w.mia, entity_type: "task", entity_id: String(task), message: "left a note", recipient_ids: [w.max] });
      const outbox = await w.t.run((ctx: any) => ctx.db.query("push_outbox").collect());
      expect(outbox.length).toBeGreaterThan(0);
      expect(JSON.stringify(outbox)).not.toMatch(LEAK);
      expect(outbox.map((r: any) => r.title)).toContain("Someone");
    });

    test("the last comment author on a session is not it", async () => {
      const MIA_ID = "user-mia" as any;
      const CONV = "conv-1" as any;
      const db = makeFakeDb({
        users: [{ _id: MIA_ID, name, email: MIA, hide_email: true }],
        conversations: [{ _id: CONV, user_id: MIA_ID, title: "Session" }],
        review_comments: [commentRow({ _id: "c1", conversation_id: CONV, user_id: MIA_ID, content: "note", created_at: 5 })],
      });
      const c = { db } as any;
      await refreshCommentSignal(c, CONV);
      const patch = c.db._patched.find((p: any) => p._id === CONV)!.patch;
      expect(patch.last_comment_author).toBe("Someone");
      expect(JSON.stringify(patch)).not.toMatch(LEAK);
    });

    test("the context line of a call ring is not it", async () => {
      const w = await world(name);
      await w.as(w.ada).mutation(api.calls.invite, { room_key: dmRoomKey(String(w.ada), String(w.mia)), to_users: [w.max] });
      const invites = await w.t.run((ctx: any) => ctx.db.query("call_invites").collect());
      expect(invites.some((i: any) => /^with /.test(i.anchor_title ?? ""))).toBe(true);
      expect(JSON.stringify(invites)).not.toMatch(LEAK);
    });

    test("the hand-off roster is not it", async () => {
      const w = await world(name);
      const conv = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ada, team_id: w.team, workspace: `team:${w.team}`, session_id: "s-old", agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 1, is_private: false, status: "active" }));
      const decision = await w.t.run((ctx: any) => ctx.db.insert("session_decisions", { conversation_id: conv, team_id: w.team, short_id: "sd-1", status: "pending", question: "ok?", created_at: 1, updated_at: 1 } as any));
      const read: any = await w.as(w.max).query(api.decisionHandoff.handoffParty, { decision_id: String(decision) });
      expect(read?.people?.length ?? 0).toBeGreaterThan(0);
      expect(JSON.stringify(read)).not.toMatch(LEAK);
    });
  });
}
