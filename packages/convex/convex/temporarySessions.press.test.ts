// A press names what the person was looking at, and the server ignores it when that has changed (lib/temporaryPress). No clock is
// involved on either side: no press carries a time, so a device clock that is fast or slow cannot change an answer. Every case goes
// through dispatch with the press in the action's result, the way the store sends it, against the real mutations.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { reviveOnActivity } from "./lib/accessKeys";
import { keptStampAfter, parsePress } from "./lib/temporaryPress";
import { HOUR, convOf, phase, pressNow, rowOf, seen, setup, sweep, temporary, type World } from "./temporarySessions.testkit";

type P = { id: string; after?: string; kept?: number | null; messages?: number | null; revived?: number | null };
const send = (w: World, action: string, conv: unknown, p?: P) =>
  w.as(w.me).mutation(api.dispatch.dispatch, { action, args: [String(conv)], ...(p ? { result: { press: p } } : {}) } as any) as Promise<any>;
const ordinary = (w: World) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now() - 3 * HOUR, message_count: 3, status: "active", is_private: true, team_visibility: "private", title: "One-off" })) as Promise<any>;
/** A new message in the session, from another device: the count moves, and a session inside its day comes back. */
const message = (w: World, conv: any) => w.t.run(async (ctx: any) => { const c = await ctx.db.get(conv); await ctx.db.patch(conv, { message_count: (c.message_count ?? 0) + 1, updated_at: Date.now() + 1 }); await reviveOnActivity(ctx, c, Date.now() + 1); });
const expire = (w: World, conv: any) => w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).first(); await ctx.db.patch(r._id, { phase: "expired", expired_at: Date.now() - 1000, delete_at: Date.now() + 23 * HOUR }); await ctx.db.patch(conv, { temporary_expired_at: Date.now() - 1000 }); });
const hidden = async (w: World, conv: any) => (await convOf(w.t, conv))?.temporary_expired_at !== undefined;

describe("Make temporary after a Keep", () => {
  test("pressed offline, then Keep pressed online on an already kept session: Keep is the last press and the session stays kept", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, { id: "K0" });
    const t0 = (await seen(w, conv)).kept;
    expect(t0).toEqual(expect.any(Number));
    // The window saw the first Keep and pressed Make temporary offline, then Keep. Keep reaches the server first.
    expect(await send(w, "keepTemporary", conv, { id: "K1" })).toMatchObject({ kept_at: expect.any(Number) });
    const t1 = (await seen(w, conv)).kept as number;
    expect(t1).toBeGreaterThan(t0 as number);
    expect(await send(w, "markTemporary", conv, { id: "M1", kept: t0 })).toMatchObject({ ignored: true, reason: "kept", kept_at: t1 });
    expect(await phase(w.t, conv)).toBe("permanent");
    await sweep(w.t);
    expect(await hidden(w, conv)).toBe(false);
  });

  test("an offline mark across another device's Keep is ignored and told, and the second press names the stamp it learned", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, { id: "K0" });
    const t0 = (await seen(w, conv)).kept;
    await send(w, "markTemporary", conv, { id: "M0", kept: t0 });
    await send(w, "keepTemporary", conv, { id: "Kother" });
    const answer = await send(w, "markTemporary", conv, { id: "Moff", kept: t0 });
    expect(answer).toMatchObject({ ignored: true, reason: "kept" });
    expect(await send(w, "markTemporary", conv, { id: "Moff", kept: t0 })).toMatchObject({ ignored: true, reason: "replay" });
    expect(await phase(w.t, conv)).toBe("permanent");
    expect(await send(w, "markTemporary", conv, { id: "M2", kept: answer.kept_at })).toMatchObject({ phase: "active" });
  });

  test("a new mark long after a Keep works, whatever the device clock says: the press has no time", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, { id: "K1" });
    let kept = (await seen(w, conv)).kept;
    for (const [i, skew] of [0, 10_000, 3 * HOUR, -3 * HOUR].entries()) {
      // A press made on a device whose clock is off carries no time at all: what the server reads of it is the same for every clock.
      const press = { id: `M${i}`, kept, ...({ at: Date.now() + skew } as object) };
      expect(parsePress(press)).toEqual({ id: `M${i}`, kept });
      expect(await send(w, "markTemporary", conv, press as P)).toMatchObject({ phase: "active" });
      await send(w, "keepTemporary", conv, { id: `K${i + 2}` });
      kept = (await seen(w, conv)).kept;
    }
    expect(await phase(w.t, conv)).toBe("permanent");
  });

  test("mark, Keep, mark, all offline: the last mark names the stamp from before the Keep, and applies because it names the Keep before it", async () => {
    const w = await setup();
    const conv = await ordinary(w);
    const m1: P = { id: "M1", kept: null };
    const k1: P = { id: "K1", after: "M1" };
    const m2: P = { id: "M2", kept: null, after: "K1" };
    await send(w, "markTemporary", conv, m1);
    await send(w, "keepTemporary", conv, k1);
    expect(await send(w, "markTemporary", conv, m2)).toMatchObject({ phase: "active" });
    expect(await phase(w.t, conv)).toBe("active");
    // Every one of them sent again, in order: nothing moves.
    for (const [a, p] of [["markTemporary", m1], ["keepTemporary", k1], ["markTemporary", m2]] as const) expect(await send(w, a, conv, p)).toMatchObject({ ignored: true });
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("mark, Keep, mark, Keep offline: the session ends kept, and a replay of the earlier mark does not undo the last Keep", async () => {
    const w = await setup();
    const conv = await ordinary(w);
    const seq: Array<[string, P]> = [["markTemporary", { id: "M1", kept: null }], ["keepTemporary", { id: "K1", after: "M1" }], ["markTemporary", { id: "M2", kept: null, after: "K1" }], ["keepTemporary", { id: "K2", after: "M2" }]];
    for (const [a, p] of seq) await send(w, a, conv, p);
    expect(await phase(w.t, conv)).toBe("permanent");
    for (const [a, p] of seq) await send(w, a, conv, p);
    expect(await phase(w.t, conv)).toBe("permanent");
  });

  test("Keep then Make temporary within a moment, before any answer: it applies by the Keep it names", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, { id: "K1" });
    expect(await send(w, "markTemporary", conv, { id: "M2", kept: null, after: "K1" })).toMatchObject({ phase: "active" });
  });

  test("`after` lets no old press through: a Keep from a build that sends no press moves the stamp, and another device's press is the newest one", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, { id: "K1" });
    // Another device keeps with no press at all: the stamp moves, no press id is recorded.
    await send(w, "keepTemporary", conv);
    expect(await send(w, "markTemporary", conv, { id: "M2", kept: null, after: "K1" })).toMatchObject({ ignored: true, reason: "kept" });
    // The newest applied press is another device's: this window's mark that names an older one is ignored.
    await send(w, "markTemporary", conv, { id: "Mfresh", kept: (await seen(w, conv)).kept });
    await send(w, "keepTemporary", conv, { id: "Kd" });
    expect(await send(w, "markTemporary", conv, { id: "M3", kept: null, after: "Mfresh" })).toMatchObject({ ignored: true, reason: "kept" });
  });

  test("a Keep from a press that has no witness is never ignored, and every Keep writes a stamp strictly greater than the one before, in one millisecond too", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const real = Date.now;
    Date.now = () => 1_800_000_000_000;
    try {
      const stamps: number[] = [];
      for (let i = 0; i < 3; i++) { await send(w, "keepTemporary", conv, { id: `K${i}` }); stamps.push((await seen(w, conv)).kept as number); }
      expect(stamps[1]).toBeGreaterThan(stamps[0]);
      expect(stamps[2]).toBeGreaterThan(stamps[1]);
    } finally { Date.now = real; }
    expect(keptStampAfter(5, 5)).toBe(6);
    expect(keptStampAfter(undefined, 5)).toBe(5);
  });

  test("a press with no witness is treated as one that saw nothing: a mark on a kept session is ignored, on an ordinary one it applies", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await send(w, "keepTemporary", conv, { id: "K1" });
    expect(await send(w, "markTemporary", conv)).toMatchObject({ ignored: true, reason: "kept" });
    expect(await send(w, "markTemporary", conv, { id: "bare" })).toMatchObject({ ignored: true, reason: "kept" });
    const fresh = await ordinary(w);
    expect(await send(w, "markTemporary", fresh, { id: "M1", kept: null })).toMatchObject({ phase: "active" });
  });

  test("a session something made permanent is refused as before, never swallowed as 'kept on another device'", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const { makePermanent } = await import("./lib/accessKeys");
    await w.t.run((ctx: any) => makePermanent(ctx, conv, "decision"));
    await expect(send(w, "markTemporary", conv, { id: "M1", kept: null })).rejects.toThrow(/decision/);
    // Only the person's own Keep is a stamp a window names: a session something else keeps is not fed as one.
    expect((await w.as(w.me).query(api.sessionDelete.listTemporary, {})).filter((r: any) => r.conversation_id === conv && r.phase === "kept")).toEqual([]);
    expect(await send(w, "keepTemporary", conv, { id: "K1" })).not.toHaveProperty("kept_at");
    expect((await seen(w, conv)).kept).toBeNull();
  });
});

describe("Delete now", () => {
  test("pressed offline, then a new message from the phone: the session is not hidden, and the person is told", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const press = await pressNow(w, conv);
    await message(w, conv);
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
    expect(await phase(w.t, conv)).toBe("active");
    expect(await hidden(w, conv)).toBe(false);
    // The press is remembered: sent again it is silent, and the person's second press, naming what they saw now, applies.
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived", replay: true });
    expect(await send(w, "deleteTemporaryNow", conv, await pressNow(w, conv))).toMatchObject({ status: "expired" });
    expect(await hidden(w, conv)).toBe(true);
  });

  test("pressed offline across a revival: expired, then a message brought it back, then the press arrives", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const press = await pressNow(w, conv);
    await expire(w, conv);
    await message(w, conv);
    expect(await phase(w.t, conv)).toBe("active");
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
    expect(await hidden(w, conv)).toBe(false);
  });

  test("a fresh Delete now after a revival works: it names the revival it saw", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await expire(w, conv);
    await message(w, conv);
    const fresh = await pressNow(w, conv);
    expect(fresh.revived).toEqual(expect.any(Number));
    expect(await send(w, "deleteTemporaryNow", conv, fresh)).toMatchObject({ status: "expired" });
  });

  test("a revival the press did not see is enough: the count alone is not the only witness", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const press = await pressNow(w, conv);
    await w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").first(); await ctx.db.patch(r._id, { revived_at: Date.now() }); });
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived" });
  });

  test("a lost busy answer, sent again, says busy and not revived", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { session_id: "b", conversation_id: conv, user_id: w.me, pid: 1, started_at: 1, last_heartbeat: Date.now(), agent_status: "working" }));
    const press = await pressNow(w, conv);
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "busy" });
    await message(w, conv);
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "busy" });
  });

  test("a Delete now applied and then revived, sent again, is silent and leaves the session as it is", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const press = await pressNow(w, conv);
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "expired" });
    await message(w, conv);
    expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "revived", replay: true });
    expect(await hidden(w, conv)).toBe(false);
  });

  test("a press with no witness saw nothing: a session with messages is not hidden", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    expect(await send(w, "deleteTemporaryNow", conv)).toMatchObject({ status: "revived" });
    expect(await send(w, "deleteTemporaryNow", conv, { id: "bare" })).toMatchObject({ status: "revived" });
    expect(await hidden(w, conv)).toBe(false);
    // A press that has no count (the window did not hold the session's row) cannot show what it saw either.
    expect(await send(w, "deleteTemporaryNow", conv, { id: "nocount", messages: null, revived: null })).toMatchObject({ status: "revived" });
  });
});

describe("listTemporary names what a window must press with", () => {
  test("an active row carries the revival stamp, and a kept session its stamp", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await expire(w, conv);
    await message(w, conv);
    const rows = await w.as(w.me).query(api.sessionDelete.listTemporary, {});
    expect(rows.find((r: any) => r.conversation_id === conv)).toMatchObject({ phase: "active", revived_at: expect.any(Number) });
    await send(w, "keepTemporary", conv, { id: "K1" });
    expect((await w.as(w.me).query(api.sessionDelete.listTemporary, {})).find((r: any) => r.conversation_id === conv)).toMatchObject({ phase: "kept", kept_at: (await seen(w, conv)).kept });
  });
});

// Two devices press at random against one session, with offline spells, answers that never arrive (the press goes again), reloads
// (a window forgets which press it sent last) and new messages from a third place. After every step the server's answers are
// checked against the rules the person is owed, and at the end nothing is left half applied.
describe("two devices, random presses", () => {
  const rng = (seed: number) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  type Dev = { name: string; online: boolean; queue: Array<[string, P]>; lost: Array<[string, P]>; after?: string; view: { kept: number | null; messages: number; revived: number | null }; knownKeeps: number };

  async function run(seed: number) {
    const rand = rng(seed);
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    const devs: Dev[] = ["A", "B"].map((name) => ({ name, online: true, queue: [], lost: [], view: { kept: null, messages: 3, revived: null }, knownKeeps: 0 }));
    const applied = new Set<string>();
    // What the test knows of the server without asking it: how many Keeps were applied, who made the last one, and whose press was
    // the newest the row applied. A window that pressed Make temporary after a Keep it never saw is right only when that Keep is its own
    // and nothing else was applied since.
    let keepCount = 0, lastKeepBy = "", lastAppliedBy = "";
    const created = new Map<string, { knownKeeps: number }>();
    let n = 0;
    const snapshot = async () => { const r = await rowOf(w.t, conv); return JSON.stringify([r?.phase, r?.kept_at, r?.expired_at !== undefined, (await convOf(w.t, conv))?.temporary_expired_at !== undefined]); };

    async function sync(d: Dev) {
      const s = await seen(w, conv); const r = await rowOf(w.t, conv);
      d.view = { kept: r?.phase === "permanent" && r?.permanent_reason === "kept" ? (s.kept as number) : null, messages: s.messages, revived: r?.phase === "active" ? s.revived : null };
      d.knownKeeps = keepCount;
    }
    async function deliver(d: Dev, action: string, p: P, canLose: boolean) {
      const info = created.get(p.id)!;
      const before = await snapshot();
      const rowBefore = await rowOf(w.t, conv);
      const [countBefore0, keepByBefore, appliedByBefore] = [keepCount, lastKeepBy, lastAppliedBy];
      const messagesBefore = (await seen(w, conv)).messages;
      const fresh = !applied.has(p.id);
      let answer: any;
      try { answer = await send(w, action, conv, p); } catch { answer = { error: true }; }
      if (fresh && !answer.error && answer.status !== "busy") applied.add(p.id);
      if (!fresh) expect(await snapshot()).toBe(before); // a press sent again changes nothing
      const rowAfter = await rowOf(w.t, conv);
      if (action === "keepTemporary" && fresh && !answer.error && rowBefore?.phase !== "deleting") {
        expect(answer.ignored).toBeUndefined(); // a Keep is never ignored for what it saw
        keepCount++; lastKeepBy = lastAppliedBy = d.name;
      }
      if (fresh && !answer.error && action === "markTemporary" && !answer.ignored) lastAppliedBy = d.name;
      if (fresh && action === "deleteTemporaryNow" && answer.status === "expired") lastAppliedBy = d.name;
      if (action === "deleteTemporaryNow" && answer.status === "expired" && fresh) expect(p.messages).toBeGreaterThanOrEqual(messagesBefore); // no unseen work is hidden
      if (action === "markTemporary" && fresh && rowBefore?.phase === "permanent" && rowAfter?.phase === "active") {
        // A mark that undid a Keep saw it, or came right after this window's own Keep with no other press applied between.
        expect(info.knownKeeps === countBefore0 || (keepByBefore === d.name && appliedByBefore === d.name)).toBe(true);
      }
      if (canLose && rand() < 0.3) { d.lost.push([action, p]); return; }
      d.view = { ...d.view };
    }
    async function drain(d: Dev) {
      d.online = true;
      for (const [a, p] of d.queue.splice(0)) await deliver(d, a, p, true);
      for (const [a, p] of d.lost.splice(0)) await deliver(d, a, p, false);
      await sync(d);
    }

    for (let step = 0; step < 28; step++) {
      const d = devs[Math.floor(rand() * 2)];
      const roll = rand();
      if (roll < 0.14) { d.online = false; continue; }
      if (roll < 0.28) { await drain(d); continue; }
      if (roll < 0.34) { d.after = undefined; continue; } // a reload: the outbox keeps its presses, the window forgets its last
      if (roll < 0.42) { await message(w, conv); continue; }
      const kind = roll < 0.62 ? "markTemporary" : roll < 0.82 ? "keepTemporary" : "deleteTemporaryNow";
      const id = `${d.name}${++n}`;
      const p: P = kind === "markTemporary" ? { id, kept: d.view.kept, ...(d.after ? { after: d.after } : {}) }
        : kind === "keepTemporary" ? { id, ...(d.after ? { after: d.after } : {}) }
        : { id, messages: d.view.messages, revived: d.view.revived, ...(d.after ? { after: d.after } : {}) };
      d.after = id;
      created.set(id, { knownKeeps: d.knownKeeps });
      if (kind === "keepTemporary") d.view = { ...d.view, kept: null };
      if (d.online) await deliver(d, kind, p, true); else d.queue.push([kind, p]);
    }
    for (const d of devs) await drain(d);
    for (const d of devs) await drain(d);
    // Settled: the session is in one of the three states, and a session that is hidden had no unseen work when it was hidden.
    const r = await rowOf(w.t, conv);
    expect(["active", "expired", "permanent"]).toContain(r?.phase);
    expect(await hidden(w, conv)).toBe(r?.phase === "expired");
    if (r?.phase === "permanent") expect(r?.permanent_reason).toBe("kept");
  }

  for (let seed = 1; seed <= 60; seed++) test(`seed ${seed}`, () => run(seed));
});
