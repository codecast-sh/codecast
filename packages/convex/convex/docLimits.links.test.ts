// A limited doc that a session is listed on, or a person is named in, later:
// neither opens it, and nobody but its owner hears of it. Opened again, it goes
// where its own rules say it belongs at that moment.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { settleWorlds, world, type Who, type World } from "./docLimits.testkit";

setDefaultTimeout(60_000);
afterEach(settleWorlds);

const OTHERS: Who[] = ["member", "admin"];
const own = (w: World) => `user:${w.ids.owner}`;
const team = (w: World) => `team:${w.ids.team}`;
const settle = async (w: World) => {
  for (let i = 0; i < 6; i++) { await new Promise((r) => setTimeout(r, 10)); await w.t.finishInProgressScheduledFunctions(); }
  const pending = () => w.t.run(async (ctx) => (await ctx.db.query("sync_outbox").collect()).find((r) => r.pending)?._id);
  for (let id = await pending(); id; id = await pending()) await w.t.mutation(internal.syncOutbox.drain, { id });
};
/** What reached anybody but the owner about the note: bell rows, subscriptions, and rows of the sync log for the team or for them. */
const reached = (w: World) => w.t.run(async (ctx) => {
  const others: string[] = OTHERS.map((who) => w.ids[who]);
  const scopes = [team(w), ...others.map((id) => `user:${id}`)];
  const id = String(w.ids.note);
  return {
    bell: (await ctx.db.query("notifications").collect()).filter((r: any) => others.includes(r.recipient_user_id)).map((r: any) => r.message),
    subscribed: (await ctx.db.query("entity_subscriptions").collect()).filter((r: any) => others.includes(r.user_id) && r.entity_id === id).length,
    sync: (await ctx.db.query("sync_actions").collect()).filter((r: any) => scopes.includes(r.scope_key) && r.entity_id === id).length,
  };
});
const readers = async (w: World) => {
  const out: Who[] = [];
  for (const who of ["owner", ...OTHERS] as Who[]) if (await w.as(who).query(api.docs.webGet, { id: w.ids.note })) out.push(who);
  return out;
};
const session = (w: World): Promise<Id<"conversations">> => w.t.run((ctx) => ctx.db.insert("conversations", {
  user_id: w.ids.owner, team_id: w.ids.team, session_id: "sess-later", agent_type: "claude_code", status: "active", is_private: true, team_visibility: "private", message_count: 1, started_at: 1, updated_at: Date.now(),
} as any));
const list = (w: World, conv: Id<"conversations">) => w.as("owner").mutation(api.dispatch.dispatch, { action: "linkConversation", args: ["doc", w.ids.note, conv] } as any);
const show = async (w: World, conversation_id: Id<"conversations">) => { await w.as("owner").mutation(api.conversations.setTeamVisibility, { conversation_id, team_visibility: "full" }); await settle(w); };
const hide = async (w: World, conversation_id: Id<"conversations">) => { await w.as("owner").mutation(api.conversations.setPrivacy, { conversation_id, is_private: true }); await settle(w); };
/** Limits the note and lets the notice of that itself go out, so what is counted afterwards came later. */
const limited = async (w: World) => { await w.limit("owner", w.ids.note); await settle(w); return reached(w); };

describe("a session listed on a limited doc and then shown to the team", () => {
  for (const home of ["team", "personal"] as const) test(`opens it to nobody, and a ${home} doc is a ${home} doc again once it is open`, async () => {
    const w = await world();
    const key = home === "team" ? team(w) : own(w);
    await w.patch(w.ids.note, { workspace: key });
    const before = await limited(w);
    const conv = await session(w);
    await list(w, conv);
    expect((await w.get(w.ids.note)).related_conversation_ids).toEqual([conv]);
    for (const change of [show, hide, show]) {
      await change(w, conv);
      expect(await w.get(w.ids.note)).toMatchObject({ workspace: own(w), owner_limit: { workspace: key } });
      expect(await readers(w)).toEqual(["owner"]);
      expect(await reached(w)).toEqual(before);
    }
    await w.limit("owner", w.ids.note, { off: true });
    expect((await w.get(w.ids.note)).workspace).toBe(key);
    expect(await readers(w)).toEqual(home === "team" ? ["owner", ...OTHERS] : ["owner"]);
  });
});

describe("the session a limited doc was made in", () => {
  for (const last of ["shown", "hidden"] as const) test(`changes while it is limited and is ${last} at the end: only then does the doc go where that session is`, async () => {
    const w = await world({ linked: true });
    const before = await limited(w);
    for (const change of last === "shown" ? [hide, show] : [hide, show, hide]) {
      await change(w, w.ids.conv);
      expect((await w.get(w.ids.note)).workspace).toBe(own(w));
      expect(await readers(w)).toEqual(["owner"]);
      expect(await reached(w)).toEqual(before);
    }
    await w.limit("owner", w.ids.note, { off: true });
    expect((await w.get(w.ids.note)).workspace).toBe(last === "shown" ? team(w) : own(w));
    expect(await readers(w)).toEqual(last === "shown" ? ["owner", ...OTHERS] : ["owner"]);
  });
});

describe("a person named in a limited doc", () => {
  const naming = (id: string) => JSON.stringify({ type: "doc", content: [
    { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Harbor note" }] },
    { type: "paragraph", content: [{ type: "mention", attrs: { id, label: "Max", type: "person" } }] },
  ] });
  const name = async (w: World) => { await w.as("owner").mutation(api.docSync.submitSnapshot, { id: w.ids.note, version: 1, content: naming(w.ids.member) } as any); await settle(w); };

  test("gets no notice, no subscription and no row, and can't open it", async () => {
    const w = await world();
    const before = await limited(w);
    await name(w);
    expect(await reached(w)).toEqual(before);
    expect(before).toMatchObject({ bell: [], subscribed: 0 });
    expect(await readers(w)).toEqual(["owner"]);
  });

  test("hears of it when it isn't limited", async () => {
    const w = await world();
    await name(w);
    const { bell, subscribed } = await reached(w);
    expect(bell).toEqual(['Ona mentioned you in "Harbor note"']);
    expect(subscribed).toBe(1);
  });
});
