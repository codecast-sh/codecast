import { describe, expect, test } from "bun:test";
import { setup } from "./dispatch.close.testkit";
import { killConversation } from "./conversations";
import { performProvisionRole, performRestartRole, performRetireRole } from "./orgRoles";

// Exercise the real stop entry points against an in-memory Convex DB.
describe("released children survive their lead's retirement", () => {
  for (const action of ["kill", "retire", "fresh restart"] as const) {
    test(action, async () => {
      const s = await setup();
      if (action !== "kill") await s.t.run((ctx) => performProvisionRole(ctx, s.ids.user, {
        role_id: String(s.ids.role), adopt_conversation_id: String(s.ids.conv),
      }));
      const kids = await s.t.run(async (ctx) => {
        const owner = await ctx.db.insert("users", { name: "Worker owner" } as any);
        const ids = [];
        for (const [name, released, inProcess] of [["released", true, false], ["attached", false, false], ["in-process", true, true]] as const) {
          ids.push(await ctx.db.insert("conversations", {
            user_id: s.ids.user, owner_user_id: owner, session_id: `worker-${name}`, agent_type: "claude_code",
            status: "active", message_count: 4, started_at: 1, updated_at: 1,
            parent_conversation_id: s.ids.conv, is_subagent: true, runs_in_parent: inProcess,
            ...(released ? { parent_released_at: 1 } : {}),
          } as any));
        }
        return ids;
      });
      const before = await s.t.run((ctx) => ctx.db.get(kids[0]));
      await s.t.run(async (ctx) => {
        if (action === "kill") await killConversation(ctx, s.ids.user, { conversation_id: s.ids.conv, mark_completed: true });
        else if (action === "retire") await performRetireRole(ctx, s.ids.user, { role_id: String(s.ids.role), standing_session: "retire" });
        else await performRestartRole(ctx, s.ids.user, { role_id: String(s.ids.role), fresh: true });
      });
      await s.t.run(async (ctx) => {
        // No hide, completion, owner or release change: it remains their live card.
        expect(await ctx.db.get(kids[0])).toEqual(before);
        const kills = (await ctx.db.query("daemon_commands").collect())
          .filter((c) => c.command === "kill_session").map((c) => JSON.parse(c.args).conversation_id);
        expect(kills).not.toContain(String(kids[0]));
        expect(kills).toContain(String(s.ids.conv));
        const [, attached, inProcess] = kids;
        if (action === "fresh restart") {
          // Still running and still the role's, so it goes on under the new seat (orgRoles.seatWorkers.test.ts).
          const moved = (await ctx.db.get(attached))!;
          const seat = (await ctx.db.query("conversations").collect()).find((c) => String(c.standing_role_id) === String(s.ids.role))!;
          expect(String(seat._id)).not.toBe(String(s.ids.conv));
          expect(String(moved.parent_conversation_id)).toBe(String(seat._id));
          expect(moved.inbox_dismissed_at).toBeUndefined();
          expect(kills).not.toContain(String(attached));
        }
        for (const id of action === "fresh restart" ? [inProcess] : [attached, inProcess]) {
          expect((await ctx.db.get(id))!.inbox_dismissed_at).toBeGreaterThan(0);
          expect(kills).toContain(String(id));
        }
      });
    });
  }
});
