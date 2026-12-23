// #602 round 6: sign-in fills a person's display name with their address for some accounts. Turning the setting on
// replaces it (lib/personNaming.settleName), so the text that is stored or sent to others never carries it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { recordExternalEvent } from "./externalEvents";
import { performSessionSend } from "./pendingMessages";
import { hideWorld, MIA } from "./hideEmail.testkit";

setDefaultTimeout(60_000);
const MARKER = /mia\.cole/i;

async function world(github?: string) {
  const w = await hideWorld(false);
  await w.t.run((ctx: any) => ctx.db.patch(w.mia, { name: MIA, ...(github ? { github_username: github } : {}) }));
  await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
  return w;
}

describe("a person whose name is her address when she turns the setting on", () => {
  test("signs a task comment by the GitHub login, or the neutral word, never by the address", async () => {
    for (const [github, expected] of [[undefined, "Teammate"], ["miac", "miac"]] as const) {
      const w = await world(github);
      const task = await w.t.run((ctx: any) => ctx.db.insert("tasks", { team_id: w.team, workspace: `team:${w.team}`, user_id: w.mia, creator_user_id: w.mia, title: "T", short_id: "ct-1", task_type: "task", priority: "medium", source: "human", status: "open", created_at: 1, updated_at: 1 }));
      await w.as(w.mia).mutation(api.tasks.webAddComment, { short_id: "ct-1", text: "hello" });
      const rows = await w.t.run((ctx: any) => ctx.db.query("task_comments").collect());
      expect(task).toBeTruthy();
      expect(rows.map((r: any) => r.author)).toEqual([expected]);
    }
  });

  test("is the actor of an external event by her GitHub login, or the neutral word, never by the address", async () => {
    for (const [github, expected] of [[undefined, "Teammate"], ["miac", "miac"]] as const) {
      const w = await world(github);
      await w.t.run((ctx: any) => recordExternalEvent(ctx, { team_id: w.team, source: "codecast", kind: "note", actor_user_id: w.mia, dedupe_key: "k1", title: "t" } as any));
      const rows = await w.t.run((ctx: any) => ctx.db.query("external_events").collect());
      expect(rows[0].actor_login).toBe(expected);
    }
  });

  test("is signed the neutral word, or her GitHub login, in a message stored in a teammate's session", async () => {
    for (const [github, expected] of [[undefined, "Teammate"], ["miac", "miac"]] as const) {
      const w = await world(github);
      const now = Date.now();
      const stored = await w.t.run(async (ctx: any) => {
        const conv = await ctx.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "s-jxbcdef", short_id: "jxbcdef", started_at: now, updated_at: now, message_count: 1, status: "active", agent_type: "claude_code", is_private: false, team_visibility: "full", title: "T", workspace: `team:${w.team}` });
        await ctx.db.insert("collab_grants", { conversation_id: conv, grantee_user_id: w.mia, owner_user_id: w.max, status: "granted", created_at: now, updated_at: now });
        await ctx.db.insert("managed_sessions", { user_id: w.max, conversation_id: conv, session_id: "s-jxbcdef", last_heartbeat: Date.now() - 5000, agent_status: "idle" });
        await performSessionSend(ctx, w.mia, { to: "jxbcdef", body: "hello there", direct: true });
        return (await ctx.db.query("pending_messages").collect()).map((p: any) => p.content as string);
      });
      expect(stored.length).toBeGreaterThan(0);
      for (const c of stored) { expect(c).not.toMatch(MARKER); expect(c).toContain(expected); }
    }
  });
});

describe("a nameless person's direct send", () => {
  for (const hide of [true, false]) {
    test(`is signed ${hide ? "by the neutral word when they hide their address" : "as before, by the part before the @, when they hide nothing"}`, async () => {
      const w = await hideWorld(hide);
      const now = Date.now();
      const stored = await w.t.run(async (ctx: any) => {
        const conv = await ctx.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "s-jxbcdef", short_id: "jxbcdef", started_at: now, updated_at: now, message_count: 1, status: "active", agent_type: "claude_code", is_private: false, team_visibility: "full", title: "T", workspace: `team:${w.team}` });
        await ctx.db.insert("collab_grants", { conversation_id: conv, grantee_user_id: w.mia, owner_user_id: w.max, status: "granted", created_at: now, updated_at: now });
        await ctx.db.insert("managed_sessions", { user_id: w.max, conversation_id: conv, session_id: "s-jxbcdef", last_heartbeat: Date.now() - 5000, agent_status: "idle" });
        await performSessionSend(ctx, w.mia, { to: "jxbcdef", body: "hello there", direct: true });
        return (await ctx.db.query("pending_messages").collect()).map((p: any) => p.content as string);
      });
      expect(stored.length).toBeGreaterThan(0);
      for (const c of stored) {
        if (hide) { expect(c).not.toMatch(MARKER); expect(c).toContain("Teammate"); } else expect(c).toContain("mia.cole");
      }
    });
  }
});
