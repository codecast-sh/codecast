// #602 addresses: every field that returns an address and every matcher that reads one, run with the address
// shown and hidden. A hidden address is never returned, never found by a part of it, and never stored for others.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { MIA, hideWorld } from "./hideEmail.testkit";
import { matchAuthorIds } from "./sessionQueryCore";
import { hashToken } from "./apiTokens";
import { resolveAssigneeToUserId } from "./tasks";
import { resolveAskedPeople } from "./lib/decisionAudience";

const page = (w: Awaited<ReturnType<typeof hideWorld>>) =>
  w.t.run(async (ctx) => {
    const conv = await ctx.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "sp", short_id: "pagesess", started_at: 1, updated_at: 1, message_count: 1, is_private: false, team_visibility: "full", status: "active", agent_type: "claude_code" } as any);
    const id = await ctx.db.insert("artifacts", { slug: "pg1", user_id: w.max, team_id: w.team, title: "P", source_path: "/p.html", storage_id: "st", size: 1, version: 1, created_at: 1, updated_at: 1, owner_key: "ok1", session_conversation_id: conv, session_short_id: "pagesess" } as any);
    await ctx.db.insert("artifact_identities", { token: "tok-mia", user_id: w.mia, artifact_id: id, created_at: 1 } as any);
    return { id, conv };
  });

for (const hide of [false, true]) {
  describe(`addresses, the address ${hide ? "hidden" : "shown"}`, () => {
    test("a page comment by a signed-in teammate stores and gives the address only while it is shown", async () => {
      const w = await hideWorld(hide);
      const { id } = await page(w);
      await w.t.mutation(api.artifacts.submitComments, { slug: "pg1", author_name: "x", identity_token: "tok-mia", comments: [{ text: "hello" }] } as any);
      const rows = await w.t.run((ctx) => ctx.db.query("artifact_comments").collect());
      expect(rows[0].author_email).toBe(hide ? undefined : MIA);
      const panel: any = await w.t.query(internal.artifacts.ownerPanel, { slug: "pg1", owner_key: "ok1" });
      expect(panel.comments[0].author_email).toBe(hide ? null : MIA);
      expect(id).toBeTruthy();
    });

    test("a comment stored before the person hid the address stops giving it out, to the owner panel and the session", async () => {
      const w = await hideWorld(false);
      const { id, conv } = await page(w);
      await w.t.mutation(api.artifacts.submitComments, { slug: "pg1", author_name: "x", identity_token: "tok-mia", comments: [{ text: "hello", deliver: false }] } as any);
      await w.t.run((ctx) => ctx.db.patch(w.mia, hide ? { hide_email: true } : {}));
      const panel: any = await w.t.query(internal.artifacts.ownerPanel, { slug: "pg1", owner_key: "ok1" });
      expect(panel.comments[0].author_email).toBe(hide ? null : MIA);
      await w.t.mutation(api.artifacts.deliverPendingComments, { slug: "pg1", owner_key: "ok1" });
      const sent = await w.t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.conversation_id === conv));
      expect(sent.length).toBeGreaterThan(0);
      expect(JSON.stringify(sent).includes(MIA)).toBe(!hide);
      expect(id).toBeTruthy();
    });

    test("a comment sent to the page owner's session at once names its author by the address only while it is shown", async () => {
      const w = await hideWorld(hide);
      const { conv } = await page(w);
      await w.t.mutation(api.artifacts.submitComments, { slug: "pg1", author_name: "x", identity_token: "tok-mia", comments: [{ text: "hello", deliver: true }] } as any);
      const sent = await w.t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.conversation_id === conv));
      expect(sent.length).toBeGreaterThan(0);
      expect(JSON.stringify(sent).includes(MIA)).toBe(!hide);
    });

    test("a comment typed without signing in under an address that belongs to an account that hides it keeps and sends none", async () => {
      const w = await hideWorld(hide);
      await page(w);
      await w.t.mutation(api.artifacts.submitComments, { slug: "pg1", author_name: "Guest", author_email: MIA, comments: [{ text: "hello", deliver: false }] } as any);
      const rows = await w.t.run((ctx) => ctx.db.query("artifact_comments").collect());
      expect(rows[0].author_email).toBe(hide ? undefined : MIA);
      // one stored before the person hid it
      const late = await hideWorld(false);
      await page(late);
      await late.t.mutation(api.artifacts.submitComments, { slug: "pg1", author_name: "Guest", author_email: MIA, comments: [{ text: "hello", deliver: false }] } as any);
      await late.t.run((ctx) => ctx.db.patch(late.mia, hide ? { hide_email: true } : {}));
      const panel: any = await late.t.query(internal.artifacts.ownerPanel, { slug: "pg1", owner_key: "ok1" });
      expect(panel.comments[0].author_email).toBe(hide ? null : MIA);
    });

    test("the viewer list names a visitor whose address belongs to an account that hides it as nobody's address", async () => {
      const w = await hideWorld(hide);
      await page(w);
      await w.t.run(async (ctx) => {
        const art = (await ctx.db.query("artifacts").collect())[0];
        await ctx.db.insert("artifact_viewers", { artifact_id: art._id, email: MIA, first_seen: 1, last_seen: 2, view_count: 1 });
        await ctx.db.insert("artifact_viewers", { artifact_id: art._id, email: "guest@example.org", first_seen: 1, last_seen: 1, view_count: 1 });
      });
      const panel: any = await w.t.query(internal.artifacts.ownerPanel, { slug: "pg1", owner_key: "ok1" });
      expect(panel.viewers.map((v: any) => v.email).sort()).toEqual(hide ? ["Teammate", "guest@example.org"] : [MIA, "guest@example.org"].sort());
    });

    test("the author operator finds her by a part of the address only while it is shown, by the whole address always", async () => {
      const w = await hideWorld(hide);
      const mia = { _id: String(w.mia), email: MIA, ...(hide ? { hide_email: true } : {}) };
      const found = (v: string, viewer = String(w.max)) => matchAuthorIds([mia], v, viewer).size === 1;
      expect(found("mia.co")).toBe(!hide);
      expect(found("cole@example")).toBe(!hide);
      expect(found(MIA)).toBe(true);
      expect(found("mia.co", String(w.mia))).toBe(true);
    });

    test("searching sessions by author does not spell a hidden address out", async () => {
      const w = await hideWorld(hide);
      await w.t.run((ctx) => ctx.db.insert("conversations", { user_id: w.mia, team_id: w.team, session_id: "s1", started_at: 1, updated_at: Date.now(), message_count: 1, status: "completed", agent_type: "claude_code", is_private: false, team_visibility: "full", title: "T" } as any));
      const count = async (q: string) => {
        const r: any = await w.as(w.max).query(api.conversations.searchConversations, { query: q, activeTeamId: w.team } as any);
        return (r?.results ?? r?.conversations ?? (Array.isArray(r) ? r : [])).length;
      };
      expect(await count("author:mia.co")).toBe(hide ? 0 : 1);
      expect(await count(`author:${MIA}`)).toBe(1);
    });

    test("an assignee is found by a part of her address only while it is shown, by the whole address always", async () => {
      const w = await hideWorld(hide);
      const is = (q: string) => w.t.run(async (ctx) => String(await resolveAssigneeToUserId(ctx, q, w.team)) === String(w.mia));
      expect(await is("mia.c")).toBe(!hide);
      expect(await is("cole@ex")).toBe(!hide);
      expect(await is(MIA)).toBe(true);
    });

    test("an addressed decision names her by the whole address, and by the part before the @ only while it is shown", async () => {
      const w = await hideWorld(hide);
      const dev = await w.t.run(async (ctx) => {
        const id = await ctx.db.insert("users", { email: "devin@example.dev", ...(hide ? { hide_email: true } : {}) } as any);
        await ctx.db.insert("team_memberships", { user_id: id, team_id: w.team, role: "member", joined_at: 1, visibility: "full" } as any);
        return id;
      });
      const conv = { team_id: w.team, workspace: "team:" + w.team, team_visibility: "full", is_private: false, user_id: w.max };
      const ask = (to: string) => w.t.run(async (ctx) => (await resolveAskedPeople(ctx, conv, [to])) as any);
      expect((await ask("devin")).people?.map(String)).toEqual(hide ? undefined : [String(dev)]);
      expect((await ask("devin@example.dev")).people?.map(String)).toEqual([String(dev)]);
    });

    test("an admin's stale card count finds a member by the whole address, and by the part before the @ only while it is shown", async () => {
      const w = await hideWorld(hide);
      const token = "tok-" + (hide ? "h" : "s");
      await w.t.run(async (ctx) => {
        await ctx.db.insert("api_tokens", { user_id: w.ada, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 } as any);
        await ctx.db.patch(w.mia, { email: "mia@example.dev" });
      });
      const ask = async (user: string) => (await w.t.query(api.staleCards.forCli, { api_token: token, user, from: 0, to: 1 })) as any;
      expect((await ask("mia@example.dev")).error).toBeUndefined();
      expect(!!(await ask("mia")).error).toBe(hide);
    });
  });
}
