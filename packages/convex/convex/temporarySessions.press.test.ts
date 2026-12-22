// A write the outbox sends again must not be taken for a new press (lib/temporaryPress): a Make temporary that undid a Keep (and the
// sweeps then deleted the session), a Keep that undid a newer Make temporary, a Delete now that hid a revived session again. Every
// case goes through dispatch with the press in the action's result, the way the store sends it.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { reviveOnActivity } from "./lib/accessKeys";
import { PRESS_SKEW_MS } from "./lib/temporaryPress";
import { HOUR, convOf, phase, rowOf, setup, sweep, temporary, type World } from "./temporarySessions.testkit";

const press = (id: string, at = Date.now(), after?: string) => ({ id, at, ...(after ? { after } : {}) });
const send = (w: World, action: string, conv: unknown, p?: { id: string; at: number; after?: string }) =>
  w.as(w.me).mutation(api.dispatch.dispatch, { action, args: [String(conv)], ...(p ? { result: { press: p } } : {}) } as any) as Promise<any>;
const ordinary = (w: World) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now() - 3 * HOUR, message_count: 3, status: "active", is_private: true, team_visibility: "private", title: "One-off" })) as Promise<any>;
/** The server's time of the Keep moved back, so a press made now reads as a press after it. */
const keptLongAgo = (w: World, conv: any) => w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).first(); await ctx.db.patch(r._id, { permanent_at: Date.now() - 60_000 }); });
const revive = (w: World, conv: any) => w.t.run(async (ctx: any) => { const c = await ctx.db.get(conv); await reviveOnActivity(ctx, c, Date.now() + 1); });
const expire = (w: World, conv: any) => w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).first(); await ctx.db.patch(r._id, { phase: "expired", expired_at: Date.now() - 1000, delete_at: Date.now() + 23 * HOUR }); await ctx.db.patch(conv, { temporary_expired_at: Date.now() - 1000 }); });

describe("Make temporary sent again", () => {
  test("after a Keep on another device: the session stays kept, and the sweeps leave it alone", async () => {
    const w = await setup();
    const conv = await ordinary(w);
    expect(await send(w, "markTemporary", conv, press("P1"))).toMatchObject({ phase: "active" });
    await send(w, "keepTemporary", conv, press("K1"));
    expect(await phase(w.t, conv)).toBe("permanent");
    // The response of P1 was lost: the laptop sends it again, after the Keep is old enough for the press's time to read as later.
    await keptLongAgo(w, conv);
    expect(await send(w, "markTemporary", conv, press("P1"))).toMatchObject({ phase: "permanent", ignored: true });
    expect(await phase(w.t, conv)).toBe("permanent");
    await w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").first(); await ctx.db.patch(r._id, { created_at: Date.now() - 5 * HOUR }); });
    await sweep(w.t);
    await sweep(w.t);
    expect((await convOf(w.t, conv))?.temporary_expired_at).toBeUndefined();
    expect(await phase(w.t, conv)).toBe("permanent");
  });

  test("after a Keep in the same window, before the outbox drained: the three writes in order leave it temporary only for the last press", async () => {
    const w = await setup();
    const conv = await ordinary(w);
    // The outbox sends mark, Keep, mark again in the order they were pressed, and the first one's response was lost so it went twice.
    await send(w, "markTemporary", conv, press("P1"));
    await send(w, "keepTemporary", conv, press("K1"));
    await send(w, "markTemporary", conv, press("P1"));
    expect(await phase(w.t, conv)).toBe("permanent");
    await keptLongAgo(w, conv);
    await send(w, "markTemporary", conv, press("P2"));
    expect(await phase(w.t, conv)).toBe("active");
    await send(w, "markTemporary", conv, press("P1"));
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("a fresh press after a Keep still works", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, press("K1"));
    await keptLongAgo(w, conv);
    expect(await send(w, "markTemporary", conv, press("P2"))).toMatchObject({ phase: "active" });
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("a press the server never saw that is older than the Keep is ignored, with the clock behind or on time", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, press("K1"));
    await keptLongAgo(w, conv);
    // Pressed while offline an hour before the Keep, from a clock that is right, and from one that is a day behind.
    expect(await send(w, "markTemporary", conv, press("Poff", Date.now() - HOUR))).toMatchObject({ phase: "permanent", ignored: true });
    expect(await send(w, "markTemporary", conv, press("Pbehind", Date.now() - 24 * HOUR))).toMatchObject({ ignored: true });
    expect(await phase(w.t, conv)).toBe("permanent");
  });

  test("a press that claims to come from the future (a clock ahead) is ignored after a Keep, and so is one a moment after it", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, press("K1"));
    expect(await send(w, "markTemporary", conv, press("Pahead", Date.now() + 10 * 60_000))).toMatchObject({ ignored: true });
    expect(await send(w, "markTemporary", conv, press("Pnear", Date.now() + PRESS_SKEW_MS - 1000))).toMatchObject({ ignored: true });
    expect(await phase(w.t, conv)).toBe("permanent");
  });

  test("a client that sends no press is applied as before", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv);
    expect(await send(w, "markTemporary", conv)).toMatchObject({ phase: "active" });
    expect(await phase(w.t, conv)).toBe("active");
  });
});

describe("Keep sent again", () => {
  test("after a newer Make temporary: the session stays temporary", async () => {
    const w = await setup();
    const conv = await ordinary(w);
    await send(w, "markTemporary", conv, press("P1"));
    await send(w, "keepTemporary", conv, press("K1"));
    await keptLongAgo(w, conv);
    await send(w, "markTemporary", conv, press("P2"));
    expect(await send(w, "keepTemporary", conv, press("K1"))).toMatchObject({ phase: "active", ignored: true });
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("a Keep is applied whatever its time says, and a second Keep from another device is remembered too", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    expect(await send(w, "keepTemporary", conv, press("K1", Date.now() - 24 * HOUR))).toMatchObject({ phase: "permanent" });
    expect(await phase(w.t, conv)).toBe("permanent");
    await send(w, "keepTemporary", conv, press("K2"));
    await keptLongAgo(w, conv);
    await send(w, "markTemporary", conv, press("P3"));
    await send(w, "keepTemporary", conv, press("K2"));
    expect(await phase(w.t, conv)).toBe("active");
  });
});

describe("Delete now sent again", () => {
  test("after a new message revived the session: it is not hidden again and its clock does not restart", async () => {
    const w = await setup();
    const conv = await temporary(w, 2 * HOUR);
    expect(await send(w, "deleteTemporaryNow", conv, press("D1"))).toMatchObject({ status: "expired" });
    await revive(w, conv);
    const revived = await rowOf(w.t, conv);
    expect(revived.phase).toBe("active");
    // The revival is old enough for the press's own time to read as later: only the id says it was applied.
    await w.t.run((ctx: any) => ctx.db.patch(revived._id, { revived_at: Date.now() - 60_000 }));
    expect(await send(w, "deleteTemporaryNow", conv, press("D1"))).toMatchObject({ status: "revived" });
    const after = await rowOf(w.t, conv);
    expect(after.phase).toBe("active");
    expect(after.created_at).toBe(revived.created_at);
    expect((await convOf(w.t, conv))?.temporary_expired_at).toBeUndefined();
  });

  test("a press the server never saw that is older than the revival is ignored, a fresh one after it works", async () => {
    const w = await setup();
    const conv = await temporary(w, 2 * HOUR);
    await send(w, "deleteTemporaryNow", conv, press("D1"));
    await revive(w, conv);
    await w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").first(); await ctx.db.patch(r._id, { revived_at: Date.now() - 60_000 }); });
    expect(await send(w, "deleteTemporaryNow", conv, press("Doff", Date.now() - HOUR))).toMatchObject({ status: "revived" });
    expect(await send(w, "deleteTemporaryNow", conv, press("Dahead", Date.now() + HOUR))).toMatchObject({ status: "revived" });
    expect(await phase(w.t, conv)).toBe("active");
    expect(await send(w, "deleteTemporaryNow", conv, press("D2"))).toMatchObject({ status: "expired" });
    expect(await phase(w.t, conv)).toBe("expired");
  });

  test("a revival by a real message stamps the time a press must be later than", async () => {
    const w = await setup();
    const conv = await temporary(w, 2 * HOUR);
    await send(w, "deleteTemporaryNow", conv, press("D1"));
    await revive(w, conv);
    expect((await rowOf(w.t, conv)).revived_at).toBeGreaterThan(0);
    expect(await send(w, "deleteTemporaryNow", conv, press("Doff", Date.now() - HOUR))).toMatchObject({ status: "revived" });
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("a session the person kept answers permanent with the reason, and an old client is applied as before", async () => {
    const w = await setup();
    const kept = await temporary(w, 2 * HOUR);
    await send(w, "keepTemporary", kept, press("K1"));
    expect(await send(w, "deleteTemporaryNow", kept, press("D1"))).toMatchObject({ status: "permanent", reason: "kept" });
    const old = await temporary(w, 2 * HOUR);
    expect(await send(w, "deleteTemporaryNow", old)).toMatchObject({ status: "expired" });
    await revive(w, old);
    expect(await send(w, "deleteTemporaryNow", old)).toMatchObject({ status: "expired" });
  });

  test("the row remembers only the last presses, so the memory stays small", async () => {
    const w = await setup();
    const conv = await ordinary(w);
    for (let i = 0; i < 30; i++) await send(w, "markTemporary", conv, press(`M${i}`));
    expect((await rowOf(w.t, conv)).presses).toHaveLength(16);
  });
});

// A press that names, as the last one its window sent, the newest press the row applied came after it by construction, so it applies
// whatever the clocks say. Only a press the server has not seen that reads as older than the Keep is ignored for its time, and told.
describe("Make temporary right after a Keep, from the same window", () => {
  test("a second later: it applies, because the window names its Keep", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, press("K1"));
    expect(await send(w, "markTemporary", conv, press("P2", Date.now() + 1000, "K1"))).toMatchObject({ phase: "active" });
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("a clock behind the Keep, and both pressed offline and drained together: it applies", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    // Offline: Keep at t-2h and mark at t-1h on a window clock, drained now. The Keep's server time is later than both.
    const t0 = Date.now();
    await send(w, "keepTemporary", conv, press("K1", t0 - 2 * HOUR));
    expect(await send(w, "markTemporary", conv, press("P2", t0 - HOUR, "K1"))).toMatchObject({ phase: "active" });
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("the id check still comes first: a replay of the Keep's mark stays ignored, and silently", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, press("K1"));
    await send(w, "markTemporary", conv, press("P2", Date.now() + 1000, "K1"));
    await send(w, "keepTemporary", conv, press("K3", Date.now() + 2000, "P2"));
    const again = await send(w, "markTemporary", conv, press("P2", Date.now() + 1000, "K1"));
    expect(again).toMatchObject({ ignored: true, reason: "replay" });
    expect(await phase(w.t, conv)).toBe("permanent");
  });

  test("mark, Keep, mark, then every one of them sent again in order: the session ends as the last press left it", async () => {
    const w = await setup();
    const conv = await ordinary(w);
    const m1 = press("M1"); const k1 = press("K1", Date.now() + 1, "M1"); const m2 = press("M2", Date.now() + 2, "K1");
    for (const p of [m1, k1, m2]) await send(w, p.id.startsWith("K") ? "keepTemporary" : "markTemporary", conv, p);
    expect(await phase(w.t, conv)).toBe("active");
    for (const p of [m1, k1, m2]) await send(w, p.id.startsWith("K") ? "keepTemporary" : "markTemporary", conv, p);
    expect(await phase(w.t, conv)).toBe("active");
    // And the Keep as the last press: the same replays leave it kept.
    const k2 = press("K2", Date.now() + 3, "M2");
    await send(w, "keepTemporary", conv, k2);
    for (const p of [m1, k1, m2, k2]) await send(w, p.id.startsWith("K") ? "keepTemporary" : "markTemporary", conv, p);
    expect(await phase(w.t, conv)).toBe("permanent");
  });

  test("an old press across another device's Keep is still ignored, and now says so: its replay is silent, the second try applies", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "markTemporary", conv, press("P1"));
    // Another device keeps it. This window pressed Make temporary while offline, an hour ago, naming its own earlier press.
    await send(w, "keepTemporary", conv, press("Kother"));
    await keptLongAgo(w, conv);
    const old = press("P2", Date.now() - HOUR, "P1");
    expect(await send(w, "markTemporary", conv, old)).toMatchObject({ phase: "permanent", ignored: true, reason: "time" });
    expect(await send(w, "markTemporary", conv, old)).toMatchObject({ ignored: true, reason: "replay" });
    expect(await phase(w.t, conv)).toBe("permanent");
    // The person presses again: the window names the press it sent last, which the row remembers as the newest.
    expect(await send(w, "markTemporary", conv, press("P3", Date.now(), "P2"))).toMatchObject({ phase: "active" });
  });

  test("a press with no `after` inside the skew is ignored for its time and told", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, press("K1"));
    expect(await send(w, "markTemporary", conv, press("P2", Date.now() + PRESS_SKEW_MS - 1))).toMatchObject({ ignored: true, reason: "time" });
  });
});
