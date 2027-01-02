// Every way a conversation can go that is not a temporary purge or an ordinary delete with a tombstone, and the rows that outlive it. In each, an id the
// conversation held must stay off the list a daemon erases files by, through the real mutations and the real list (sessionDelete:temporaryTombstones).
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { purgeAccountPass } from "./accountDelete";
import { deleteConversationBySessionIdCore, reapEmptyConversation } from "./cleanup";
import { performReparentSessionToDevice } from "./devices";
import { HOUR, due, leftIds, listPages, plain, relink, row, setup, sleep, sweep, temporary, token, type World } from "./temporarySessions.testkit";

const purge = async (w: World) => { await sweep(w.t); await due(w.t); await sweep(w.t); };
const ids = async (w: World) => (await listPages(w)).map((d) => d.session_id).sort();
const get = (w: World, conv: any) => w.t.run((ctx: any) => ctx.db.get(conv));

/** T links to A and is corrected to B, C links to A, then `leave` takes C away: A must not be listed when T is purged. */
async function kept(how: string) {
  const w = await setup();
  const tok = await token(w);
  const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
  await relink(w, tok, t, "A");
  const c = await plain(w, "stub-c", { project_hash: "ph" });
  await relink(w, tok, c, "A");
  return { w, tok, t, c, how };
}
async function afterLeave({ w, tok, t, c }: Awaited<ReturnType<typeof kept>>) {
  expect(await get(w, c)).toBeNull();
  await relink(w, tok, t, "B");
  await purge(w);
  expect(await ids(w)).toEqual(["B", "stub-t"]);
}

describe("a conversation that holds the id goes without a tombstone", () => {
  test("a regulated team's delete", async () => {
    const k = await kept("regulated");
    await k.w.t.run(async (ctx: any) => { await ctx.db.patch(k.w.team, { policy: { regulated_data: true } }); await ctx.db.patch(k.c, { team_id: k.w.team }); });
    await k.w.as(k.w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: k.c } as any);
    await afterLeave(k);
  });

  test("a regulated team's delete of a conversation that took an id a purged temporary session had: the id stops being listed", async () => {
    const w = await setup();
    await temporary(w, 3 * HOUR, { session_id: "A" });
    await purge(w);
    expect(await ids(w)).toEqual(["A"]);
    // An ordinary conversation of the same person now uses A, and the team's regulated delete removes it: that delete promised to leave local files.
    const c = await plain(w, "A", { team_id: w.team });
    await w.t.run((ctx: any) => ctx.db.patch(w.team, { policy: { regulated_data: true } }));
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: c } as any);
    expect(await get(w, c)).toBeNull();
    expect(await ids(w)).toEqual([]);
  });

  test("a regulated team destroyed with a conversation that took an id a purged temporary session had: the id stops being listed", async () => {
    const w = await setup();
    await temporary(w, 3 * HOUR, { session_id: "A" });
    await purge(w);
    expect(await ids(w)).toEqual(["A"]);
    const c = await plain(w, "A", { team_id: w.team });
    await w.t.run((ctx: any) => ctx.db.patch(w.team, { policy: { regulated_data: true } }));
    await w.as(w.me).mutation(api.regulatedDeletion.destroyTeam, { team_id: w.team, confirm_name: "Acme" } as any);
    for (let i = 0; i < 40 && (await get(w, c)); i++) { await sleep(10); await w.t.finishInProgressScheduledFunctions(); }
    expect(await get(w, c)).toBeNull();
    expect(await ids(w)).toEqual([]);
  });

  test("a delete by project", async () => {
    const k = await kept("project");
    let r: any = { hasMore: true };
    for (let i = 0; i < 5 && r.hasMore; i++) r = await k.w.t.mutation(api.conversations.deleteByProjectHash, { project_hash: "ph", api_token: k.tok, ...(r.conv_id ? { conv_id: r.conv_id } : {}) } as any);
    await afterLeave(k);
  });

  test("a delete by session id", async () => {
    const k = await kept("session id");
    await k.w.t.run((ctx: any) => deleteConversationBySessionIdCore(ctx, { session_id: "A", conversation_id: k.c as any }));
    await afterLeave(k);
  });

  test("an empty conversation the cleanup reaps", async () => {
    const k = await kept("reap");
    await k.w.t.run(async (ctx: any) => { await ctx.db.patch(k.c, { message_count: 0 }); return reapEmptyConversation(ctx, await ctx.db.get(k.c)); });
    await afterLeave(k);
  });

  test("the staff delete of Cursor conversations", async () => {
    const k = await kept("cursor");
    await k.w.t.run(async (ctx: any) => { await ctx.db.patch(k.w.me, { staff: true }); await ctx.db.patch(k.c, { agent_type: "cursor" }); });
    await k.w.t.withIdentity({ subject: `${k.w.me}|session`, email: "me@x.dev" }).mutation(api.cleanup.deleteCursorConversationsWithMessages, {} as any);
    await afterLeave(k);
  });

  test("a conversation moved to a teammate's machine (the account changes hands)", async () => {
    const w = await setup();
    const tok = await token(w);
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    // C is run by the mate and owned by the person, who pulls it onto their own machine.
    const c = await plain(w, "stub-c", { user_id: w.mate, owner_user_id: w.me, owner_device_id: "mate-dev", project_path: "/work/repo", is_private: false, team_id: w.team, team_visibility: "team" });
    await w.t.run(async (ctx: any) => {
      await row(ctx, "devices", { user_id: w.me, device_id: "my-dev", label: "Mine", last_seen: Date.now() });
      await row(ctx, "devices", { user_id: w.mate, device_id: "mate-dev", label: "Theirs", last_seen: Date.now() });
      await row(ctx, "session_owners", { conversation_id: c, user_id: w.me });
    });
    await relink(w, await token(w, w.mate, "6"), c, "A");
    expect(await leftIds(w.t, c)).toEqual(["stub-c"]);
    await w.t.run((ctx: any) => performReparentSessionToDevice(ctx, w.me as any, { session_id: String(c), device_id: "my-dev" }));
    expect(String((await get(w, c)).user_id)).toBe(String(w.me));
    // The account the session left is recorded as having held A.
    expect(await leftIds(w.t, c)).toEqual(["A", "stub-c"]);
  });
});

describe("what outlives the conversation", () => {
  test("an account that is deleted takes its recorded ids with it, and the records of its deleted sessions stay", async () => {
    const w = await setup();
    const tok = await token(w);
    const c = await plain(w, "A");
    await relink(w, tok, c, "B");
    await w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.me, session_id: "Z", conversation_id: "gone", deleted_at: 1 }));
    expect((await w.t.run((ctx: any) => ctx.db.query("left_session_ids").collect())).length).toBeGreaterThan(0);
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 20; i++) if (!(await purgeAccountPass(ctx, w.me as any))) break; });
    expect(await w.t.run((ctx: any) => ctx.db.get(w.me))).toBeNull();
    expect(await w.t.run((ctx: any) => ctx.db.query("left_session_ids").collect())).toEqual([]);
    expect((await w.t.run((ctx: any) => ctx.db.query("deleted_sessions").collect())).filter((r: any) => String(r.user_id) === String(w.me)).map((r: any) => r.session_id)).toEqual(["Z"]);
  });

  test("the last message time skips the server's own dividers, which carry the server's clock", async () => {
    const w = await setup();
    const t = await temporary(w, 3 * HOUR, { session_id: "A" });
    const agent = Date.now() - 5 * HOUR;
    await w.t.run(async (ctx: any) => {
      await row(ctx, "messages", { conversation_id: t, role: "user", content: "hi", timestamp: agent });
      await row(ctx, "messages", { conversation_id: t, role: "user", content: "moved", subtype: "machine_switch", timestamp: agent + HOUR });
      await row(ctx, "messages", { conversation_id: t, role: "system", content: "switched", subtype: "agent_switch", timestamp: agent + 2 * HOUR });
    });
    await purge(w);
    expect((await listPages(w)).map((d) => d.last_message_at)).toEqual([agent]);
  });

  test("a session that held two ids lists the same last message for both, and a message without an id lists none", async () => {
    const w = await setup();
    const tok = await token(w);
    const t = await temporary(w, 3 * HOUR, { session_id: "A" });
    const agent = Date.now() - 5 * HOUR;
    await w.t.run((ctx: any) => row(ctx, "messages", { conversation_id: t, role: "user", content: "one", timestamp: agent, message_uuid: "on-a" }));
    await relink(w, tok, t, "B");
    await w.t.run((ctx: any) => row(ctx, "messages", { conversation_id: t, role: "user", content: "two", timestamp: agent + 60_000, message_uuid: "on-b" }));
    const bare = await temporary(w, 3 * HOUR, { session_id: "C" });
    await w.t.run((ctx: any) => row(ctx, "messages", { conversation_id: bare, role: "user", content: "hi", timestamp: agent }));
    await purge(w);
    const byId = Object.fromEntries((await listPages(w)).map((d) => [d.session_id, [d.last_message_at, d.last_message_uuid]]));
    expect(byId).toMatchObject({ A: [agent + 60_000, "on-b"], B: [agent + 60_000, "on-b"], C: [agent, undefined] });
  });

  test("the last message time reads past a long run of dividers: 30 of them on top of one real message", async () => {
    const w = await setup();
    const t = await temporary(w, 3 * HOUR, { session_id: "A" });
    const agent = Date.now() - 9 * HOUR;
    await w.t.run(async (ctx: any) => {
      await row(ctx, "messages", { conversation_id: t, role: "user", content: "hi", timestamp: agent });
      for (let i = 0; i < 30; i++) await row(ctx, "messages", { conversation_id: t, role: "system", content: "moved", subtype: i % 2 ? "machine_switch" : "agent_switch", timestamp: agent + 1000 + i });
    });
    await purge(w);
    expect((await listPages(w)).map((d) => d.last_message_at)).toEqual([agent]);
  });

  test("the look past dividers ends at 500 rows: 499 on top of a message still find it, 500 leave the time unset so the files stay", async () => {
    const w = await setup();
    const agent = Date.now() - 9 * HOUR;
    for (const [session, dividers] of [["A", 499], ["B", 500]] as const) {
      const t = await temporary(w, 3 * HOUR, { session_id: session });
      await w.t.run(async (ctx: any) => {
        await row(ctx, "messages", { conversation_id: t, role: "user", content: "hi", timestamp: agent });
        for (let i = 0; i < dividers; i++) await row(ctx, "messages", { conversation_id: t, role: "system", content: "moved", subtype: "machine_switch", timestamp: agent + 1000 + i });
      });
    }
    await purge(w);
    const byId = Object.fromEntries((await listPages(w)).map((d) => [d.session_id, d.last_message_at]));
    expect(byId.A).toBe(agent);
    expect(byId.B).toBeUndefined();
  });

  test("a session with only dividers, or no message at all, lists no last message time, so the daemon keeps its files", async () => {
    const w = await setup();
    const only = await temporary(w, 3 * HOUR, { session_id: "A" });
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 3; i++) await row(ctx, "messages", { conversation_id: only, role: "system", content: "moved", subtype: "machine_switch", timestamp: Date.now() - 6 * HOUR + i }); });
    await purge(w);
    const listed = await listPages(w);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.map((d) => d.last_message_at)).toEqual(listed.map(() => undefined));
  });
});
