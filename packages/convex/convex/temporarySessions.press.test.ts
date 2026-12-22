// A press names the revision of the row its window held, and the messages for a Delete now, and the server ignores it when that changed
// (lib/temporaryPress). No clock is involved on either side. Every case goes through dispatch with the press in the action's result,
// the way the store sends it, against the real mutations and the real message writes.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { HOUR, convOf, phase, pressNow, rowOf, seen, setup, sweep, temporary, type World } from "./temporarySessions.testkit";
import { parsePress } from "./lib/temporaryPress";

type P = Record<string, unknown>;
const send = (w: World, action: string, conv: unknown, p?: P) =>
  w.as(w.me).mutation(api.dispatch.dispatch, { action, args: [String(conv)], ...(p ? { result: { press: p } } : {}) } as any) as Promise<any>;
const ordinary = (w: World, over: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now() - 3 * HOUR, message_count: 3, status: "active", is_private: true, team_visibility: "private", title: "One-off", ...over })) as Promise<any>;
const say = (w: World, conv: any, uuid: string, content: string, timestamp = Date.now()) =>
  w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ message_uuid: uuid, role: "assistant", content, timestamp }] } as any);
const drop = (w: World, conv: any, uuid: string) => w.as(w.me).mutation(api.messages.deleteMessagesByUuid, { conversation_id: conv, message_uuids: [uuid] } as any);
const hidden = async (w: World, conv: any) => (await convOf(w.t, conv))?.temporary_expired_at !== undefined;
const expire = (w: World, conv: any) => w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).first(); await ctx.db.patch(r._id, { phase: "expired", expired_at: Date.now() - 1000, delete_at: Date.now() + 23 * HOUR }); await ctx.db.patch(conv, { temporary_expired_at: Date.now() - 1000 }); });
/** A new message after an expiry: the session comes back, as the message write does it. */
const revive = async (w: World, conv: any) => { await expire(w, conv); await say(w, conv, `rv${Math.random()}`, "back again", Date.now() + 5); };

describe("Make temporary after a Keep", () => {
  test("pressed offline, then Keep pressed online by the same window on a session that was already kept: Keep is the later press and wins", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, await pressNow(w, conv));
    const mark = await pressNow(w, conv); // seq 2, offline
    const keep = await pressNow(w, conv); // seq 3, online first
    expect(await send(w, "keepTemporary", conv, keep)).toMatchObject({ phase: "permanent" });
    expect(await send(w, "markTemporary", conv, mark)).toMatchObject({ ignored: true, reason: "replay" });
    expect(await phase(w.t, conv)).toBe("permanent");
    await sweep(w.t);
    expect(await hidden(w, conv)).toBe(false);
  });

  test("an offline mark across another device's Keep is ignored and told, told again when sent again, and the second press applies", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, await pressNow(w, conv, {}, "win-B"));
    const looked = await seen(w, conv);
    const mark = await pressNow(w, conv, {}, "win-A"); // A looked at the kept session
    await send(w, "keepTemporary", conv, await pressNow(w, conv, {}, "win-B")); // B keeps it again
    const told = await send(w, "markTemporary", conv, mark);
    expect(told).toMatchObject({ ignored: true, reason: "kept", rev: looked.rev! + 1 });
    // Not remembered: a lost answer is told at the resend.
    expect(await send(w, "markTemporary", conv, mark)).toMatchObject({ ignored: true, reason: "kept" });
    expect(await phase(w.t, conv)).toBe("permanent");
    expect(await send(w, "markTemporary", conv, { ...(await pressNow(w, conv, {}, "win-A")), rev: told.rev })).toMatchObject({ phase: "active" });
  });

  test("a mark pressed an hour after the Keep, or a day, applies: only what it saw matters", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, await pressNow(w, conv));
    const real = Date.now;
    Date.now = () => real() + 3 * HOUR;
    try { expect(await send(w, "markTemporary", conv, await pressNow(w, conv))).toMatchObject({ phase: "active" }); } finally { Date.now = real; }
  });

  test("mark, Keep, mark, all offline in one window: every arrival order ends with the session temporary, since the last press was a mark", async () => {
    const orders = [[1, 2, 3], [2, 1, 3], [2, 3, 1], [3, 2, 1], [3, 1, 2], [1, 3, 2]];
    for (const order of orders) {
      const w = await setup();
      const conv = await ordinary(w);
      const sent: Array<[string, P]> = [];
      for (const action of ["markTemporary", "keepTemporary", "markTemporary"]) sent.push([action, await pressNow(w, conv, action === "keepTemporary" ? { rev: null } : { rev: null })]);
      for (const i of order) await send(w, sent[i - 1][0], conv, sent[i - 1][1]);
      expect(await phase(w.t, conv)).toBe("active");
      // Sent again, in any order: nothing moves.
      for (const i of [...order].reverse()) await send(w, sent[i - 1][0], conv, sent[i - 1][1]);
      expect(await phase(w.t, conv)).toBe("active");
    }
  });

  test("Keep then Make temporary of one window arriving reversed: the mark is a no-op on the active row and the Keep that comes after it is passed over", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const keep = await pressNow(w, conv);
    const mark = await pressNow(w, conv);
    expect(await send(w, "markTemporary", conv, mark)).toMatchObject({ phase: "active" });
    expect(await send(w, "keepTemporary", conv, keep)).toMatchObject({ ignored: true });
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("a mark whose answer was lost and a Keep that came after it: the Keep writes the kept row, and the late mark finds it", async () => {
    const w = await setup();
    const conv = await ordinary(w);
    const mark = await pressNow(w, conv, { rev: null });
    const keep = await pressNow(w, conv, { rev: null });
    expect(await send(w, "keepTemporary", conv, keep)).toMatchObject({ phase: "permanent", rev: 1 });
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "kept", notice_seen_at: expect.any(Number), permanent_at: expect.any(Number), kept_at: expect.any(Number) });
    // Its own window's earlier press is passed over, a press of another window that knew no row is told.
    expect(await send(w, "markTemporary", conv, mark)).toMatchObject({ ignored: true, reason: "replay" });
    expect(await send(w, "markTemporary", conv, await pressNow(w, conv, { rev: null }, "win-B"))).toMatchObject({ ignored: true, reason: "kept", rev: 1 });
    await w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").first(); await ctx.db.patch(r._id, { created_at: Date.now() - 2 * HOUR }); });
    await sweep(w.t);
    expect(await hidden(w, conv)).toBe(false);
    // The kept row is a Keep like any other: the feed sends its revision, the screens draw nothing for it, an ordinary delete removes it.
    expect(await w.as(w.me).query(api.sessionDelete.listTemporary, {})).toMatchObject([{ conversation_id: conv, phase: "kept", rev: 1 }]);
    expect(await w.as(w.me).query(api.sessionDelete.temporaryState, { conversation_id: conv })).toMatchObject({ phase: "permanent" });
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: conv });
    await w.t.finishAllScheduledFunctions(() => {});
    expect(await rowOf(w.t, conv)).toBeNull();
  });

  test("a Keep of a session something else made permanent records its seq, so the window's earlier Make temporary is passed over instead of refused", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const { makePermanent } = await import("./lib/accessKeys");
    await w.t.run((ctx: any) => makePermanent(ctx, conv, "decision"));
    const mark = await pressNow(w, conv);
    const keep = await pressNow(w, conv);
    expect(await send(w, "keepTemporary", conv, keep)).toMatchObject({ phase: "permanent" });
    expect(await send(w, "markTemporary", conv, mark)).toMatchObject({ ignored: true, reason: "replay" });
  });

  test("a Keep with no row and no press is refused as before, and so is a Keep of someone else's session", async () => {
    const w = await setup();
    const conv = await ordinary(w);
    await expect(send(w, "keepTemporary", conv)).rejects.toThrow(/Not a temporary session of yours/);
    await expect(w.as(w.mate).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv, press: await pressNow(w, conv) as any })).rejects.toThrow(/Not a temporary session of yours/);
  });

  test("a session something else made permanent is refused as before, never swallowed as 'kept since you looked'", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const { makePermanent } = await import("./lib/accessKeys");
    await w.t.run((ctx: any) => makePermanent(ctx, conv, "decision"));
    await expect(send(w, "markTemporary", conv, await pressNow(w, conv))).rejects.toThrow(/decision/);
    expect((await w.as(w.me).query(api.sessionDelete.listTemporary, {})).filter((r: any) => r.conversation_id === conv && r.phase === "kept")).toEqual([]);
    expect(await send(w, "keepTemporary", conv, await pressNow(w, conv))).toMatchObject({ phase: "permanent" });
    expect((await rowOf(w.t, conv))?.permanent_reason).toBe("decision");
  });

  test("a press with no window names nothing: Keep applies, Make temporary on a kept session and Delete now are ignored", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    expect(parsePress({ id: "old", at: 1 })).toBeUndefined();
    expect(await send(w, "deleteTemporaryNow", conv)).toMatchObject({ status: "revived" });
    expect(await hidden(w, conv)).toBe(false);
    expect(await send(w, "keepTemporary", conv)).toMatchObject({ phase: "permanent" });
    expect(await send(w, "markTemporary", conv)).toMatchObject({ ignored: true, reason: "kept" });
    const fresh = await ordinary(w);
    expect(await send(w, "markTemporary", fresh)).toMatchObject({ phase: "active" });
  });
});

describe("Delete now", () => {
  test("pressed offline, then a new message from the phone: not hidden and told, told again at the resend, and the second press applies", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await say(w, conv, "u0", "hello");
    const press = await pressNow(w, conv);
    await say(w, conv, "u1", "a second message");
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
    expect(await hidden(w, conv)).toBe(false);
    expect(await send(w, "deleteTemporaryNow", conv, await pressNow(w, conv))).toMatchObject({ status: "expired" });
    expect(await hidden(w, conv)).toBe(true);
  });

  test("pressed offline across a revival: expired, a message brought it back, then the press arrives", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const press = await pressNow(w, conv);
    await revive(w, conv);
    expect(await phase(w.t, conv)).toBe("active");
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
    expect(await hidden(w, conv)).toBe(false);
  });

  test("a fresh Delete now after a revival works: it names the revision of the revival", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await revive(w, conv);
    expect(await send(w, "deleteTemporaryNow", conv, await pressNow(w, conv))).toMatchObject({ status: "expired" });
  });

  test("a revival with no new count is still a revival: ignored as revived, not as a change", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const press = await pressNow(w, conv);
    await w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").first(); await ctx.db.patch(r._id, { rev: 2, revived_rev: 2 }); });
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
  });

  test("pressed offline on device A, Keep and Make temporary on B, A reconnects: not hidden, told it changed", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const offline = await pressNow(w, conv, {}, "win-A");
    await send(w, "keepTemporary", conv, await pressNow(w, conv, {}, "win-B"));
    expect(await send(w, "markTemporary", conv, { ...(await pressNow(w, conv, {}, "win-B")), rev: (await seen(w, conv)).rev })).toMatchObject({ phase: "active" });
    expect(await phase(w.t, conv)).toBe("active");
    expect(await send(w, "deleteTemporaryNow", conv, offline)).toMatchObject({ status: "changed" });
    expect(await hidden(w, conv)).toBe(false);
    expect(await send(w, "deleteTemporaryNow", conv, await pressNow(w, conv, {}, "win-A"))).toMatchObject({ status: "expired" });
  });

  test("a Delete now answered and sent again is silent whatever the row became, and a lost busy answer sent again says busy", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const press = await pressNow(w, conv);
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "expired" });
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "expired", replay: true });
    await revive(w, conv);
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived", replay: true });
    expect(await hidden(w, conv)).toBe(false);
    const busy = await temporary(w, 10 * 60_000);
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { session_id: "b", conversation_id: busy, user_id: w.me, pid: 1, started_at: 1, last_heartbeat: Date.now(), agent_status: "working" }));
    const lost = await pressNow(w, busy);
    expect(await send(w, "deleteTemporaryNow", busy, lost)).toMatchObject({ status: "busy" });
    await say(w, busy, "m1", "while busy");
    expect(await send(w, "deleteTemporaryNow", busy, lost)).toMatchObject({ status: "busy" });
  });

  test("a Delete now answered permanent, sent again after Keep and a new mark of its own window, is passed over and deletes nothing", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const del = await pressNow(w, conv);
    await send(w, "keepTemporary", conv, await pressNow(w, conv));
    expect(await send(w, "deleteTemporaryNow", conv, del)).toMatchObject({ status: "permanent" });
    await send(w, "markTemporary", conv, await pressNow(w, conv));
    expect(await send(w, "deleteTemporaryNow", conv, del)).toMatchObject({ replay: true });
    expect(await hidden(w, conv)).toBe(false);
  });
});

// What the press names of the messages: the count, the transcript revision, and the newest message by id and signature. A message that
// grows under one id, a banner deleted while the answer is added, and a branch switch leave the count where it was.
describe("Delete now names the newest message", () => {
  test("a streaming message that grows under one id is not hidden unseen, and the person's second press applies", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await say(w, conv, "u1", "Let me");
    const press = await pressNow(w, conv);
    await say(w, conv, "u1", "Let me ... the whole long answer the person never saw");
    expect(await convOf(w.t, conv)).toMatchObject({ message_count: (press as any).messages });
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
    expect(await hidden(w, conv)).toBe(false);
    expect(await send(w, "deleteTemporaryNow", conv, await pressNow(w, conv))).toMatchObject({ status: "expired" });
  });

  test("a hosted session that streams right now is ignored the same way, since the busy check does not stop a hosted turn", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    // The turn engine writes a hosted transcript itself: one row, patched as the turn streams.
    const row = await w.t.run(async (ctx: any) => {
      await ctx.db.patch(conv, { agent_type: "codecast", message_count: 1 });
      return ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: "Streaming", timestamp: Date.now(), message_uuid: "h1" });
    });
    const press = await pressNow(w, conv);
    await w.t.run((ctx: any) => ctx.db.patch(row, { content: "Streaming on and on and on" }));
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
    expect(await hidden(w, conv)).toBe(false);
  });

  test("an API error banner deleted while the answer is inserted is not hidden unseen", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const t = Date.now();
    await say(w, conv, "b1", "API Error: 529 Overloaded", t - 5000);
    const press = await pressNow(w, conv);
    await say(w, conv, "a1", "Recovered: here is the answer nobody saw", t);
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
    expect(await hidden(w, conv)).toBe(false);
  });

  test("an older message deleted lowers the count with the newest message unchanged, and is not hidden unseen", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const t = Date.now();
    await say(w, conv, "o1", "older", t - 2000);
    await say(w, conv, "o2", "newer", t - 1000);
    const press = await pressNow(w, conv);
    await drop(w, conv, "o1");
    expect((await seen(w, conv)).newest).toEqual((press as any).newest);
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
    expect(await hidden(w, conv)).toBe(false);
  });

  test("a branch switch (one message deleted, one added) is not hidden unseen", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await say(w, conv, "o1", "old branch");
    const press = await pressNow(w, conv);
    await drop(w, conv, "o1");
    await say(w, conv, "n1", "new branch answer");
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
  });

  test("an edit far behind the head moves the transcript revision, which every window's list row holds", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await say(w, conv, "e1", "first", Date.now() - 2 * HOUR);
    await say(w, conv, "e2", "second");
    const press = await pressNow(w, conv);
    await say(w, conv, "e1", "first, edited by a resync", Date.now() - 2 * HOUR);
    expect((await seen(w, conv)).transcript).toBeGreaterThan((press as any).transcript);
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
  });

  test("a window that loaded no messages cannot say what it saw: ignored when the session has messages, applied when it has none, and a window with no list row names nothing", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await say(w, conv, "u1", "hello");
    expect(await send(w, "deleteTemporaryNow", conv, { ...(await pressNow(w, conv)), newest: null })).toMatchObject({ status: "revived" });
    const empty = await temporary(w, 10 * 60_000);
    expect(await send(w, "deleteTemporaryNow", empty, { ...(await pressNow(w, empty)), newest: null })).toMatchObject({ status: "expired" });
    const other = await temporary(w, 10 * 60_000);
    await say(w, other, "u1", "hello");
    expect(await send(w, "deleteTemporaryNow", other, { ...(await pressNow(w, other)), messages: null, transcript: null, newest: null })).toMatchObject({ status: "revived" });
  });

  test("two API error banners before the press, then one new message and the answer: the count is level, and the session is not hidden unseen", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const t = Date.now();
    await say(w, conv, "u0", "the prompt", t - 9000);
    await say(w, conv, "b1", "API Error: 529 Overloaded", t - 6000);
    await say(w, conv, "b2", "API Error: 529 Overloaded", t - 5000);
    const press = await pressNow(w, conv);
    await say(w, conv, "u1", "try again", t - 1000);
    await say(w, conv, "a1", "Recovered: here is the answer nobody saw", t);
    expect((await convOf(w.t, conv)).message_count).toBe((press as any).messages);
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
    expect(await hidden(w, conv)).toBe(false);
    // A window that names only the count (a list row without messages) is ignored as well, level or not.
    expect(await send(w, "deleteTemporaryNow", conv, { ...press, newest: null })).toMatchObject({ status: "revived" });
  });

  test("a window's own last press does not stand for the revision after a revival: the follows rule names the revision it saw", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    // This window's Delete now applied (rev 2, its last press), then a message revived the session (rev 3) without a press.
    const first = await pressNow(w, conv);
    expect(await send(w, "deleteTemporaryNow", conv, first)).toMatchObject({ status: "expired" });
    await say(w, conv, "back", "back", Date.now() + 5);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "active", rev: 3, last_press: { w: "win-A", rev: 2 } });
    // The window's next press knows the new message (it names the messages) but still names the revision it had learned.
    const stale = { ...(await pressNow(w, conv)), rev: 2 };
    expect(await send(w, "deleteTemporaryNow", conv, stale)).toMatchObject({ status: "revived" });
    expect(await hidden(w, conv)).toBe(false);
  });
});

describe("the revision a mark carries on", () => {
  test("a Make temporary that replaces the kept row keeps its revival, so a press from before it is still told it was revived", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await revive(w, conv);
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "active", rev: 2, revived_rev: 2 });
    expect(await send(w, "keepTemporary", conv, await pressNow(w, conv, {}, "win-B"))).toMatchObject({ rev: 3 });
    expect(await send(w, "markTemporary", conv, await pressNow(w, conv, {}, "win-B"))).toMatchObject({ phase: "active", rev: 4 });
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "active", rev: 4, revived_rev: 2 });
    // A window that looked before the revival (revision 1) but holds every message: told it was revived, not just changed.
    expect(await send(w, "deleteTemporaryNow", conv, await pressNow(w, conv, { rev: 1 }, "win-C"))).toMatchObject({ status: "revived" });
  });
});

describe("the feed and the answers carry the revision", () => {
  test("every row the feed sends has one, a revival and every applied press raise it by one, and a mark that replaces the row carries it on", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const rev = async () => (await w.as(w.me).query(api.sessionDelete.listTemporary, {})).find((r: any) => r.conversation_id === conv);
    expect(await rev()).toMatchObject({ phase: "active", rev: 1 });
    await expire(w, conv);
    expect(await rev()).toMatchObject({ phase: "expired", rev: 1 });
    await say(w, conv, "back", "back", Date.now() + 5);
    expect(await rev()).toMatchObject({ phase: "active", rev: 2 });
    expect(await send(w, "keepTemporary", conv, await pressNow(w, conv))).toMatchObject({ rev: 3 });
    expect(await rev()).toMatchObject({ phase: "kept", rev: 3 });
    // The kept session is one row of the feed (the stamp), never also the notice of what made it permanent.
    expect((await w.as(w.me).query(api.sessionDelete.listTemporary, {})).filter((r: any) => r.conversation_id === conv)).toHaveLength(1);
    expect(await send(w, "markTemporary", conv, await pressNow(w, conv))).toMatchObject({ phase: "active", rev: 4 });
    expect(await rev()).toMatchObject({ phase: "active", rev: 4 });
  });
});
