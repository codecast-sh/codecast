import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { setup } from "./temporarySessions.testkit";
import { hashToken } from "./apiTokens";

// A doc's workspace is settled when the doc is made. Listing a session on it later, or naming a person in it, moves
// nothing: the doc keeps its readers, and only they hear about it.

const DIR = "/work/acme";
const TITLE = "Quietplan";

async function world() {
  const w = await setup();
  const [ta, tb] = ["a_cli", "b_cli"];
  const { made, other } = await w.t.run(async (ctx: any) => {
    for (const [u, k] of [[w.me, ta], [w.mate, tb]] as const) {
      await ctx.db.patch(u, { active_team_id: w.team });
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(k), name: "cli", created_at: 1, last_used_at: Date.now() });
      await ctx.db.insert("directory_team_mappings", { user_id: u, path_prefix: DIR, team_id: w.team, auto_share: true, created_at: 1 });
    }
    const conv = (n: string) => ctx.db.insert("conversations", {
      user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: `sess-${n}`, project_path: DIR, started_at: 1, updated_at: Date.now(),
      message_count: 3, status: "active", is_private: false, team_visibility: "full", title: `Session ${n}`,
    });
    return { made: await conv("one"), other: await conv("two") };
  });
  const me = w.as(w.me), mate = w.as(w.mate);
  const settle = async () => { for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 10)); await w.t.finishInProgressScheduledFunctions(); } };
  return {
    ...w, made, other, me_: me, mate_: mate, settle,
    create: async (extra = {}) => (await me.mutation(api.docs.create, { api_token: ta, title: TITLE, content: "Body", project_path: DIR, conversation_id: "sess-one", ...extra })).id as any,
    key: async (id: any) => (await w.t.run((ctx: any) => ctx.db.get(id))).workspace as string,
    mateReads: async (id: any) => !!(await mate.query(api.docs.get, { api_token: tb, id })),
    patch: (id: any, fields: any) => w.t.run((ctx: any) => ctx.db.patch(id, fields)),
    link: (id: any) => me.mutation(api.dispatch.dispatch, { action: "linkConversation", args: ["doc", id, other] }),
    show: async (conversation_id: any) => { await me.mutation(api.conversations.setTeamVisibility, { conversation_id, team_visibility: "full" }); await settle(); },
    hide: async (conversation_id: any) => { await me.mutation(api.conversations.setPrivacy, { conversation_id, is_private: true }); await settle(); },
    /** Old keys kept when a doc went back to its owner. */
    kept: () => w.t.run(async (ctx: any) => (await ctx.db.query("replaced_workspace_keys").collect()).map((r: any) => [r.user_id, r.row_table, r.row_id, r.workspace])),
    /** What reached the mate about the doc: bell rows, subscriptions, and changes sent to them or the team. */
    reached: () => w.t.run(async (ctx: any) => {
      const all = async (table: string, mine: (r: any) => boolean) => (await ctx.db.query(table).collect()).filter(mine);
      return {
        bell: (await all("notifications", (r) => r.recipient_user_id === w.mate)).map((r: any) => r.message),
        subscribed: (await all("entity_subscriptions", (r) => r.user_id === w.mate && r.entity_type === "doc")).length,
        sync: (await all("sync_actions", (r) => [`team:${w.team}`, `user:${w.mate}`].includes(r.scope_key) && JSON.stringify(r).includes(TITLE))).length,
      };
    }),
  };
}
const NOTHING = { bell: [], subscribed: 0, sync: 0 };
const mentioning = (person: any) => JSON.stringify({ type: "doc", content: [
  { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: TITLE }] },
  { type: "paragraph", content: [{ type: "mention", attrs: { id: String(person), label: "Mate", type: "person" } }] },
] });

describe("a session listed on a doc later", () => {
  for (const [name, start] of [["the team already sees", {}], ["shared afterwards", { is_private: true, team_visibility: "private" }]] as const) {
    test(`a personal doc stays its owner's: a session ${name}`, async () => {
      const w = await world();
      const id = await w.create({ workspace: "personal" });
      await w.patch(w.other, start);
      await w.link(id);
      await w.show(w.other);
      expect(await w.key(id)).toBe(`user:${w.me}`);
      expect(await w.mateReads(id)).toBe(false);
      expect(await w.reached()).toEqual(NOTHING);
    });
  }

  test("a doc routed to the team and readable by its owner only stays so, in the sweep too", async () => {
    const w = await world();
    const id = await w.create({ workspace: "personal" });
    await w.patch(id, { team_id: w.team });
    await w.link(id);
    await w.show(w.other);
    await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "docs", apply: true });
    expect(await w.key(id)).toBe(`user:${w.me}`);
  });

  test("a personal doc that a link had moved to the team goes back to its owner", async () => {
    for (const repair of ["recompute", "sweep"]) {
      const w = await world();
      const id = await w.create({ workspace: "personal" });
      await w.link(id);
      await w.patch(id, { workspace: `team:${w.team}` });
      if (repair === "sweep") await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "docs", apply: true });
      else await w.show(w.other);
      expect(await w.key(id)).toBe(`user:${w.me}`);
      expect(await w.kept()).toEqual([[w.me, "docs", id, `team:${w.team}`]]);
    }
  });

  test("a team doc that a link had moved to another team goes back to its owner", async () => {
    for (const repair of ["recompute", "sweep"]) {
      const w = await world();
      const second = await w.t.run(async (ctx: any) => {
        const team = await ctx.db.insert("teams", { name: "Beta", invite_code: "BETA", created_at: 1 });
        await ctx.db.insert("team_memberships", { user_id: w.me, team_id: team, role: "admin", joined_at: 1 });
        return team;
      });
      const id = await w.create({ workspace: "team", team_id: w.team });
      await w.patch(w.other, { team_id: second });
      await w.link(id);
      await w.patch(id, { workspace: `team:${second}` });
      if (repair === "sweep") await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "docs", apply: true });
      else await w.hide(w.other);
      expect(await w.key(id)).toBe(`user:${w.me}`);
      expect(await w.kept()).toEqual([[w.me, "docs", id, `team:${second}`]]);
    }
  });

  test("a team doc stays the team's when the listed session goes private", async () => {
    const w = await world();
    const id = await w.create({ workspace: "team", team_id: w.team });
    await w.link(id);
    await w.hide(w.other);
    expect(await w.key(id)).toBe(`team:${w.team}`);
    expect(await w.mateReads(id)).toBe(true);
  });

  test("the session a doc was made in still decides who reads it", async () => {
    const w = await world();
    const id = await w.create();
    await w.link(id);
    expect(await w.mateReads(id)).toBe(true);
    await w.hide(w.made);
    expect(await w.key(id)).toBe(`user:${w.me}`);
    await w.show(w.made);
    expect(await w.key(id)).toBe(`team:${w.team}`);
    expect(await w.kept()).toEqual([]);
  });
});

describe("a person named in a doc", () => {
  test("hears nothing when they cannot open it", async () => {
    const w = await world();
    const id = await w.create({ workspace: "personal" });
    await w.me_.mutation(api.docSync.submitSnapshot, { id, version: 1, content: mentioning(w.mate) });
    await w.settle();
    expect(await w.reached()).toEqual(NOTHING);
  });

  test("is told once when they can", async () => {
    const w = await world();
    const id = await w.create();
    await w.me_.mutation(api.docSync.submitSnapshot, { id, version: 1, content: mentioning(w.mate) });
    await w.settle();
    const { bell, subscribed } = await w.reached();
    expect(bell).toEqual([`Me mentioned you in "${TITLE}"`]);
    expect(subscribed).toBe(1);
  });

  test("and still subscribed after losing access hears nothing more", async () => {
    const w = await world();
    const id = await w.create();
    const news = () => w.t.mutation(internal.notificationRouter.emit, { event_type: "doc_commented", actor_user_id: w.me, entity_type: "doc", entity_id: String(id), message: `News on "${TITLE}"` });
    await w.t.mutation(internal.notificationRouter.ensureSubscribed, { user_id: w.mate, entity_type: "doc", entity_id: String(id), reason: "mentioned", via: "human" });
    await news();
    expect((await w.reached()).bell).toHaveLength(1);
    await w.hide(w.made);
    await news();
    expect((await w.reached()).bell).toHaveLength(1);
  });
});
