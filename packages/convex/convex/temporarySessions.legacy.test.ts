// What a deploy finds in the data: a temporary row that carries an id only in its legacy `earlier_session_ids` (nothing in left_session_ids,
// which the index reaches by id), and a conversation moved to another account before moves recorded their ids. In each, an id the first
// session left, or the original author held, must stay off the list when another session of the person is purged. Every case goes through
// the real mutations and the real list, and each recording it relies on has one case that fails without it.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { performClaimDeviceAccount, performReparentSessionToDevice } from "./devices";
import { makePermanent } from "./lib/accessKeys";
import { HOUR, due, leftIds, listPages, relink, row, rowOf, setup, sweep, temporary, token, type World } from "./temporarySessions.testkit";

const listed = async (w: World) => (await listPages(w)).map((d) => d.session_id).sort();
const purge = async (w: World) => { await sweep(w.t); await due(w.t); await sweep(w.t); };

/** T1 as a deploy finds it: the id A left before the deploy is only in its row's `earlier_session_ids`, and nothing is recorded for it. */
async function legacyFirst(w: World, patch: Record<string, unknown> = {}) {
  const t1 = await temporary(w, 3 * HOUR, { session_id: "t1-now" });
  const r = await rowOf(w.t, t1);
  await w.t.run((ctx: any) => ctx.db.patch(r._id, { earlier_session_ids: ["A"], ...patch }));
  // Recently written, so the sweep that purges the second session leaves this one alone.
  await w.t.run((ctx: any) => ctx.db.patch(t1, { updated_at: Date.now() }));
  expect(await leftIds(w.t, t1)).toEqual([]);
  return t1;
}
/** T2, wrongly linked to A (before the deploy), is then purged: A is T1's, and the server must not list it. */
async function purgeSecond(w: World) {
  const tok = await token(w);
  const t2 = await temporary(w, 3 * HOUR, { session_id: "stub-t2" });
  await relink(w, tok, t2, "A");
  await relink(w, tok, t2, "B");
  await purge(w);
  return listed(w);
}

describe("an id only a temporary row's legacy list holds, when the session stops being temporary", () => {
  test("the person keeps T1", async () => {
    const w = await setup();
    const t1 = await legacyFirst(w);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: t1 } as any);
    expect(await leftIds(w.t, t1)).toEqual(["A"]);
    expect(await purgeSecond(w)).toEqual(["B", "stub-t2"]);
  });

  test("something points at T1 (a trace makes it permanent)", async () => {
    const w = await setup();
    const t1 = await legacyFirst(w);
    await w.t.run((ctx: any) => makePermanent(ctx, t1, "chat"));
    expect(await purgeSecond(w)).toEqual(["B", "stub-t2"]);
  });

  test("a delete of T1 that a trace stopped while it ran", async () => {
    const w = await setup();
    const t1 = await legacyFirst(w, { phase: "deleting", rescue_reason: "chat", expired_at: 1, delete_at: Date.now() - 1000 });
    await w.t.run(async (ctx: any) => ctx.db.patch(t1, { temporary_expired_at: 1 }));
    await due(w.t);
    await sweep(w.t);
    expect((await rowOf(w.t, t1)).phase).toBe("permanent");
    expect(await purgeSecond(w)).toEqual(["B", "stub-t2"]);
  });

  test("T1 was kept before and is made temporary again: the replace of its row does not take the id with it", async () => {
    const w = await setup();
    const t1 = await legacyFirst(w, { phase: "permanent", permanent_at: 1, permanent_reason: "kept" });
    await w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: t1 } as any);
    expect((await rowOf(w.t, t1)).earlier_session_ids).toBeUndefined();
    expect(await purgeSecond(w)).toEqual(["B", "stub-t2"]);
  });

  test("T1 moves to another account (a device claimed by the other person)", async () => {
    const w = await setup();
    const t1 = await legacyFirst(w);
    await w.t.run((ctx: any) => ctx.db.patch(t1, { owner_device_id: "mini", is_private: false, team_id: w.team, team_visibility: "team" }));
    await w.t.run(async (ctx: any) => {
      await row(ctx, "devices", { user_id: w.mate, device_id: "mini", last_seen: Date.now() });
      return performClaimDeviceAccount(ctx, w.mate as any, { previousUserId: w.me as any, deviceId: "mini" });
    });
    expect(String((await w.t.run((ctx: any) => ctx.db.get(t1))).user_id)).toBe(String(w.mate));
    expect(await purgeSecond(w)).toEqual(["B", "stub-t2"]);
  });

  test("T1 is reparented to another account's device", async () => {
    const w = await setup();
    const t1 = await legacyFirst(w);
    await w.t.run(async (ctx: any) => {
      await row(ctx, "devices", { user_id: w.mate, device_id: "mac", last_seen: Date.now() });
      await ctx.db.patch(t1, { is_private: false, team_id: w.team, team_visibility: "team" });
      return performReparentSessionToDevice(ctx, w.mate as any, { session_id: t1 as string, device_id: "mac" });
    });
    expect(String((await w.t.run((ctx: any) => ctx.db.get(t1))).user_id)).toBe(String(w.mate));
    expect(await purgeSecond(w)).toEqual(["B", "stub-t2"]);
  });
});

/** A conversation moved to another account before the deploy: the other person owns it, the first person is its author, and no record exists. */
const moved = (w: World, id: string) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", {
    user_id: w.mate, author_user_id: w.me, agent_type: "claude_code", session_id: id, started_at: 1, updated_at: Date.now(), message_count: 1,
    status: "active", is_private: false, team_id: w.team, team_visibility: "team",
  }));

describe("a conversation moved to another account before the deploy keeps its original author's ids", () => {
  test("it holds A, so a temporary session of the author is not listed on A (the author check in the rule)", async () => {
    const w = await setup();
    await moved(w, "A");
    expect(await purgeSecond(w)).toEqual(["B", "stub-t2"]);
  });

  test("it leaves A under its new owner: the id is recorded for the author as well (the record of a left id)", async () => {
    const w = await setup();
    const m = await moved(w, "A");
    await relink(w, await token(w, w.mate, "6"), m, "D");
    expect((await w.t.run((ctx: any) => ctx.db.query("left_session_ids").collect())).map((r: any) => String(r.user_id)).sort()).toEqual([String(w.me), String(w.mate)].sort());
    expect(await purgeSecond(w)).toEqual(["B", "stub-t2"]);
  });

  test("its new owner deletes it: the author's record of A is written by the delete (the author record of an ordinary delete)", async () => {
    const w = await setup();
    const m = await moved(w, "A");
    await w.as(w.mate).mutation(api.sessionDelete.deleteSession, { conversation_id: m } as any);
    expect(await w.t.run((ctx: any) => ctx.db.get(m))).toBeNull();
    expect(await purgeSecond(w)).toEqual(["B", "stub-t2"]);
  });
});
