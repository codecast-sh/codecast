// An id a conversation of the person holds or ever held never reaches a tombstone a daemon erases files by. Every id change records the id
// it leaves (left_session_ids), and one rule (idMayBeTombstoned) answers at purge and at listing. Every case goes through the real
// mutations that change a session id (updateSessionId, updateSessionConversation), the keep, the ordinary delete, the purge and the list.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { performClaimDeviceAccount } from "./devices";
import { HOLDER_READ_CAP } from "./lib/accessKeys";
import { HOUR, deleteNow, due, leftIds, listPages, markNow, plain, relink, row, rowOf, setup, sweep, temporary, token, type World } from "./temporarySessions.testkit";

const listed = async (w: World) => (await listPages(w)).map((d) => d.session_id).sort();
const tombstones = (w: World) => w.t.run((ctx: any) => ctx.db.query("deleted_sessions").collect());
const keep = (w: World, conv: any) => w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv } as any);
const purge = async (w: World) => { await sweep(w.t); await due(w.t); await sweep(w.t); };
/** Only this conversation's day is up. */
const dueOne = async (w: World, conv: any) => {
  const r = await rowOf(w.t, conv);
  await w.t.run((ctx: any) => ctx.db.patch(r._id, { delete_at: Date.now() - 1000, created_at: Date.now() + 60_000 }));
};
const alive = async (w: World, conv: any) => (await w.t.run((ctx: any) => ctx.db.get(conv))) !== null;

describe("an id a kept or ordinary conversation held never reaches the list", () => {
  test("a: C leaves A while T is still wrongly on it, then T is corrected and purged", async () => {
    const w = await setup();
    const tok = await token(w);
    const c = await plain(w, "A");
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, c, "D");
    await relink(w, tok, t, "B");
    await purge(w);
    expect(await alive(w, c)).toBe(true);
    expect(await alive(w, t)).toBe(false);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });

  test("a2: the same, T never corrected", async () => {
    const w = await setup();
    const tok = await token(w);
    const c = await plain(w, "A");
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, c, "D");
    await purge(w);
    expect(await listed(w)).toEqual(["stub-t"]);
  });

  test("a3: C leaves before T is ever linked to A, which is the plain order", async () => {
    const w = await setup();
    const tok = await token(w);
    const c = await plain(w, "A");
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, c, "D");
    await relink(w, tok, t, "A");
    await relink(w, tok, t, "B");
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });

  test("b: a temporary C takes A from T and moves on, the person keeps C, then T is purged", async () => {
    const w = await setup();
    const tok = await token(w);
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, t, "B");
    const c = await temporary(w, 0, { session_id: "stub-c" });
    await relink(w, tok, c, "A");
    await relink(w, tok, c, "D");
    await keep(w, c);
    expect((await rowOf(w.t, c)).phase).toBe("permanent");
    await purge(w);
    expect(await alive(w, c)).toBe(true);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });

  test("b2: a tombstone already names A, a temporary C takes A and leaves it, and the person keeps C", async () => {
    const w = await setup();
    const tok = await token(w);
    await w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.me, session_id: "A", conversation_id: "gone", deleted_at: 1, temporary: true }));
    const c = await temporary(w, 0, { session_id: "stub-c" });
    await relink(w, tok, c, "A");
    expect(await listed(w)).toEqual([]);
    await relink(w, tok, c, "D");
    expect(await listed(w)).toEqual([]);
    await keep(w, c);
    expect(await listed(w)).toEqual([]);
  });

  test("c: T is purged before the person keeps C, and A still does not go with T", async () => {
    const w = await setup();
    const tok = await token(w);
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, t, "B");
    const c = await temporary(w, 3 * HOUR, { session_id: "stub-c" });
    await relink(w, tok, c, "A");
    await relink(w, tok, c, "D");
    await sweep(w.t);
    await dueOne(w, t);
    await sweep(w.t);
    expect(await alive(w, t)).toBe(false);
    expect(await alive(w, c)).toBe(true);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
    // C is purged as temporary too, and then A goes: only temporary sessions that were purged ever held it.
    await dueOne(w, c);
    await sweep(w.t);
    expect(await alive(w, c)).toBe(false);
    expect(await listed(w)).toEqual(["A", "B", "D", "stub-c", "stub-t"]);
  });

  test("d: the number of live temporary sessions does not matter, the record is read by the id", async () => {
    const w = await setup();
    const tok = await token(w);
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 305; i++) await row(ctx, "temporary_sessions", { user_id: w.me, session_id: `filler-${i}`, phase: "active", created_at: Date.now() }); });
    const c = await plain(w, "A");
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, c, "D");
    await relink(w, tok, t, "B");
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });

  test("an id two ordinary conversations held in turn stays off the list however the purge falls", async () => {
    const w = await setup();
    const tok = await token(w);
    const first = await plain(w, "stub-1");
    const second = await plain(w, "stub-2");
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, first, "A");
    await relink(w, tok, first, "d-1");
    await relink(w, tok, second, "A");
    await relink(w, tok, second, "d-2");
    await relink(w, tok, t, "B");
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });
});

describe("an ordinary delete promises to leave local files", () => {
  test("a temporary tombstone for the id stops being temporary, and a purge never turns the ordinary one back", async () => {
    const w = await setup();
    const tok = await token(w);
    await w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.me, session_id: "A", conversation_id: "gone", deleted_at: 1, temporary: true }));
    const c = await plain(w, "stub-o");
    await relink(w, tok, c, "A");
    expect(await listed(w)).toEqual([]);
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: c } as any);
    expect(await listed(w)).toEqual([]);
    expect((await tombstones(w)).filter((r: any) => r.session_id === "A").every((r: any) => !r.temporary)).toBe(true);
    // A temporary session that also used A is purged afterwards: the ordinary tombstone stays what it is.
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, t, "B");
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
    expect((await tombstones(w)).filter((r: any) => r.session_id === "A").every((r: any) => !r.temporary && r.expired_at === undefined)).toBe(true);
  });

  test("an ordinary delete of a session that never left the id still keeps a temporary session off it", async () => {
    const w = await setup();
    const tok = await token(w);
    const c = await plain(w, "A");
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, t, "B");
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: c } as any);
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });

  test("a conversation moved to another account is still the person's: held, left and deleted", async () => {
    const w = await setup();
    const mateToken = await token(w, w.mate, "6");
    await w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.me, session_id: "moved-a", conversation_id: "gone", deleted_at: 1, temporary: true }));
    const moved = await plain(w, "moved-a", { owner_device_id: "mini", is_private: false, team_id: w.team, team_visibility: "team" });
    await w.t.run(async (ctx: any) => {
      await row(ctx, "devices", { user_id: w.mate, device_id: "mini", last_seen: Date.now() });
      return performClaimDeviceAccount(ctx, w.mate as any, { previousUserId: w.me as any, deviceId: "mini" });
    });
    const after = await w.t.run((ctx: any) => ctx.db.get(moved));
    expect(String(after.user_id)).toBe(String(w.mate));
    expect(String(after.author_user_id)).toBe(String(w.me));
    expect(await listed(w)).toEqual([]);
    // It leaves the id under its new owner: recorded for both people, so the author's list still leaves the id out.
    await relink(w, mateToken, moved, "moved-d");
    const rows = await w.t.run((ctx: any) => ctx.db.query("left_session_ids").collect());
    expect(rows.map((r: any) => String(r.user_id)).sort()).toEqual([String(w.me), String(w.mate)].sort());
    expect(await listed(w)).toEqual([]);
    // Deleting it keeps the id off the author's list for good.
    await w.as(w.mate).mutation(api.sessionDelete.deleteSession, { conversation_id: moved } as any);
    expect(await listed(w)).toEqual([]);
  });

  test("a moved conversation deleted while it still holds the id keeps a temporary session of the author off it", async () => {
    const w = await setup();
    const tok = await token(w);
    const moved = await plain(w, "A", { owner_device_id: "mini", is_private: false, team_id: w.team, team_visibility: "team" });
    await w.t.run(async (ctx: any) => {
      await row(ctx, "devices", { user_id: w.mate, device_id: "mini", last_seen: Date.now() });
      return performClaimDeviceAccount(ctx, w.mate as any, { previousUserId: w.me as any, deviceId: "mini" });
    });
    await w.as(w.mate).mutation(api.sessionDelete.deleteSession, { conversation_id: moved } as any);
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, t, "B");
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });
});

describe("the records", () => {
  test("every id change records the id it leaves once, ordinary or temporary", async () => {
    const w = await setup();
    const tok = await token(w);
    const c = await plain(w, "o-1");
    const t = await temporary(w, 3 * HOUR, { session_id: "t-1" });
    for (const id of ["o-2", "o-1", "o-2", "o-3"]) await relink(w, tok, c, id);
    for (const id of ["t-2", "t-2", "t-3"]) await relink(w, tok, t, id);
    expect(await leftIds(w.t, c)).toEqual(["o-1", "o-2"]);
    expect(await leftIds(w.t, t)).toEqual(["t-1", "t-2"]);
  });

  test("a temporary purge takes its own records away and an ordinary delete leaves its own", async () => {
    const w = await setup();
    const tok = await token(w);
    const c = await plain(w, "o-1");
    await relink(w, tok, c, "o-2");
    const t = await temporary(w, 3 * HOUR, { session_id: "t-1" });
    await relink(w, tok, t, "t-2");
    expect(await leftIds(w.t, t)).toEqual(["t-1"]);
    await purge(w);
    expect(await leftIds(w.t, t)).toEqual([]);
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: c } as any);
    expect(await leftIds(w.t, c)).toEqual(["o-1"]);
  });

  test("an id two temporary sessions used in turn goes with the last of the two", async () => {
    const w = await setup();
    const tok = await token(w);
    const one = await temporary(w, 3 * HOUR, { session_id: "one" });
    const two = await temporary(w, 3 * HOUR, { session_id: "two" });
    await relink(w, tok, one, "A");
    await relink(w, tok, one, "B");
    await relink(w, tok, two, "A");
    await relink(w, tok, two, "D");
    await sweep(w.t);
    await dueOne(w, one);
    await sweep(w.t);
    expect(await listed(w)).toEqual(["B", "one"]);
    await dueOne(w, two);
    await sweep(w.t);
    expect(await listed(w)).toEqual(["A", "B", "D", "one", "two"]);
  });

  test("a session that was ordinary, changed ids and was then made temporary cleans up after itself, its own records never block it", async () => {
    const w = await setup();
    const tok = await token(w);
    const c = await plain(w, "stub-o", { updated_at: Date.now() - 3 * HOUR, is_private: true, team_visibility: "private", team_id: w.team });
    await relink(w, tok, c, "R1");
    await relink(w, tok, c, "R2");
    await markNow(w, c);
    // The idle clock starts at the mark: this one was marked as long ago as the session has been idle.
    const marked = (await rowOf(w.t, c))._id;
    await w.t.run((ctx: any) => ctx.db.patch(marked, { created_at: Date.now() - 3 * HOUR }));
    await purge(w);
    expect(await alive(w, c)).toBe(false);
    expect(await listed(w)).toEqual(["R1", "R2", "stub-o"]);
  });

  test("a second temporary session on a purged id leaves the first record as it was, and no second one is written", async () => {
    const w = await setup();
    const tok = await token(w);
    const one = await temporary(w, 3 * HOUR, { session_id: "A" });
    await sweep(w.t);
    const first = (await listPages(w)).length;
    await dueOne(w, one);
    await sweep(w.t);
    const before = (await tombstones(w)).filter((r: any) => r.session_id === "A");
    expect(first).toBe(0);
    expect(before).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 15));
    const two = await temporary(w, 3 * HOUR, { session_id: "stub-2" });
    await relink(w, tok, two, "A");
    await purge(w);
    expect(await alive(w, two)).toBe(false);
    expect((await tombstones(w)).filter((r: any) => r.session_id === "A")).toEqual(before);
    expect((await listPages(w)).filter((d) => d.session_id === "A").map((d) => d.deleted_at)).toEqual([before[0].deleted_at]);
  });

  test("holders of other people never block an id, however many, and the cap is not tiny", async () => {
    const w = await setup();
    const tok = await token(w);
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, t, "B");
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 3; i++) await row(ctx, "conversations", { user_id: w.mate, session_id: "A", agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 1, status: "active" }); });
    await purge(w);
    expect(await listed(w)).toEqual(["A", "B", "stub-t"]);
  });

  test("more records of one conversation than a purge reads count as held too, never written on a guess", async () => {
    const w = await setup();
    const tok = await token(w);
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, t, "B");
    await w.t.run(async (ctx: any) => { for (let i = 0; i < HOLDER_READ_CAP + 2; i++) await row(ctx, "left_session_ids", { user_id: w.me, session_id: "A", conversation_id: String(t), left_at: 1 }); });
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });

  test("more records than a purge reads count as held, never written on a guess", async () => {
    const w = await setup();
    const tok = await token(w);
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, t, "B");
    await w.t.run(async (ctx: any) => { for (let i = 0; i < HOLDER_READ_CAP + 2; i++) await row(ctx, "left_session_ids", { user_id: w.me, session_id: "A", conversation_id: `other-${i}`, left_at: 1 }); });
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });
});

describe("Delete now gives the daemon the expiry it bounds a file by", () => {
  test("a session deleted at once is expired by that press, so its tombstone carries the expiry and the daemon never has to estimate one", async () => {
    const w = await setup();
    const temp = await temporary(w, 60_000, { session_id: "now-a" });
    const before = Date.now();
    expect(await deleteNow(w, temp)).toMatchObject({ status: "expired" });
    await due(w.t);
    await sweep(w.t);
    const page: any = await w.as(w.me).query(api.sessionDelete.temporaryTombstones, { cursor: JSON.stringify({ source: "deleted", cursor: null }) } as any);
    expect(page.deleted).toEqual([expect.objectContaining({ session_id: "now-a", expired_at: expect.any(Number) })]);
    expect(page.deleted[0].expired_at).toBeGreaterThanOrEqual(before);
  });
});
