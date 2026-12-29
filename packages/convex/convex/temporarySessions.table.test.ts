// The seven orders of the review's table (A is the id, C an ordinary conversation, T, T1 and T2 temporary ones). In each, A must not reach the list
// a daemon erases files by. They go through the real mutations (the link, the keep, the ordinary delete, the account move, the sweep and purge) and
// read the real list the daemon reads (sessionDelete:temporaryTombstones). The machine's half of the proof is in the cleanup's own tests.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { performClaimDeviceAccount } from "./devices";
import { HOUR, due, listPages, plain, relink, row, rowOf, setup, sweep, temporary, token, type World } from "./temporarySessions.testkit";

const listed = async (w: World) => (await listPages(w)).map((d) => d.session_id).sort();
const keep = (w: World, conv: any) => w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv } as any);
const purge = async (w: World) => { await sweep(w.t); await due(w.t); await sweep(w.t); };
const dueOne = async (w: World, conv: any) => {
  const r = await rowOf(w.t, conv);
  await w.t.run((ctx: any) => ctx.db.patch(r._id, { delete_at: Date.now() - 1000, created_at: Date.now() + 60_000 }));
};
const alive = async (w: World, conv: any) => (await w.t.run((ctx: any) => ctx.db.get(conv))) !== null;

describe("the review's table: A never reaches the list", () => {
  test("row 1: C holds A, T links to A, C leaves, then T is corrected, or never is", async () => {
    for (const corrected of [true, false]) {
      const w = await setup();
      const tok = await token(w);
      const c = await plain(w, "A");
      const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
      await relink(w, tok, t, "A");
      await relink(w, tok, c, "D");
      if (corrected) await relink(w, tok, t, "B");
      await purge(w);
      expect(await alive(w, c)).toBe(true);
      expect(await listed(w), String(corrected)).toEqual(corrected ? ["B", "stub-t"] : ["stub-t"]);
    }
  });

  test("row 2: C leaves A, then T links to A and is corrected", async () => {
    const w = await setup();
    const tok = await token(w);
    const c = await plain(w, "A");
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, c, "D");
    await relink(w, tok, t, "A");
    await relink(w, tok, t, "B");
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
    // Every listed id names the conversation the server purged under it: the machine sets that against its own record.
    expect((await listPages(w)).map((d) => d.conversation_id)).toEqual([String(t), String(t)]);
  });

  test("row 3: T1 links to A and is corrected, T2 really runs on A and switches agent, the person keeps T2, T1 is purged", async () => {
    const w = await setup();
    const tok = await token(w);
    const t1 = await temporary(w, 3 * HOUR, { session_id: "stub-1" });
    await relink(w, tok, t1, "A");
    await relink(w, tok, t1, "B");
    const t2 = await temporary(w, 0, { session_id: "stub-2" });
    await relink(w, tok, t2, "A");
    await relink(w, tok, t2, "codex-t2"); // T2 switches agent: it leaves A for the new agent's id
    await keep(w, t2);
    expect((await rowOf(w.t, t2)).phase).toBe("permanent");
    await purge(w);
    expect(await alive(w, t2)).toBe(true);
    expect(await alive(w, t1)).toBe(false);
    expect(await listed(w)).toEqual(["B", "stub-1"]);
  });

  test("row 4: the same, with T2 still a live temporary session", async () => {
    const w = await setup();
    const tok = await token(w);
    const t1 = await temporary(w, 3 * HOUR, { session_id: "stub-1" });
    await relink(w, tok, t1, "A");
    await relink(w, tok, t1, "B");
    const t2 = await temporary(w, 3 * HOUR, { session_id: "stub-2" });
    await relink(w, tok, t2, "A");
    await relink(w, tok, t2, "codex-t2");
    await sweep(w.t);
    await dueOne(w, t1);
    await sweep(w.t);
    expect(await alive(w, t2)).toBe(true);
    expect(await alive(w, t1)).toBe(false);
    expect(await listed(w)).toEqual(["B", "stub-1"]);
    // Once T2 is purged as well, A goes with the last of the two, and not before.
    await dueOne(w, t2);
    await sweep(w.t);
    expect(await listed(w)).toEqual(["A", "B", "codex-t2", "stub-1", "stub-2"]);
  });

  test("row 5: T had A, C took it, then the person removed C's folder with its synced sessions", async () => {
    const w = await setup();
    const tok = await token(w);
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    const c = await plain(w, "stub-c");
    await relink(w, tok, c, "A"); // C takes A while T still names it
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: c } as any);
    await relink(w, tok, t, "B");
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });

  test("row 5, the folder: the person removes C's folder with its synced sessions, which writes no tombstone", async () => {
    const w = await setup();
    const tok = await token(w);
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    const c = await plain(w, "stub-c", { project_path: "/work/folder/p", git_root: "/work/folder" });
    await relink(w, tok, c, "A");
    await w.as(w.me).mutation(api.users.removeDirectoryTeamMapping, { path_prefix: "/work/folder", delete_conversations: true } as any);
    expect(await alive(w, c)).toBe(false);
    await relink(w, tok, t, "B");
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });

  test("row 6: a tombstone names A, C links to A, the person deletes C (an ordinary delete promises the transcript stays)", async () => {
    const w = await setup();
    const tok = await token(w);
    await w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.me, session_id: "A", conversation_id: "gone", deleted_at: 1, temporary: true }));
    const c = await plain(w, "stub-c");
    await relink(w, tok, c, "A");
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: c } as any);
    expect(await listed(w)).toEqual([]);
    const tombstones = await w.t.run((ctx: any) => ctx.db.query("deleted_sessions").collect());
    expect(tombstones.filter((r: any) => r.session_id === "A").every((r: any) => !r.temporary)).toBe(true);
  });

  test("row 7: C moved across accounts, and someone in between has a tombstone for A", async () => {
    const w = await setup();
    await w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.me, session_id: "A", conversation_id: "gone", deleted_at: 1, temporary: true }));
    const c = await plain(w, "A", { owner_device_id: "mini", is_private: false, team_id: w.team, team_visibility: "team" });
    await w.t.run(async (ctx: any) => {
      await row(ctx, "devices", { user_id: w.mate, device_id: "mini", last_seen: Date.now() });
      return performClaimDeviceAccount(ctx, w.mate as any, { previousUserId: w.me as any, deviceId: "mini" });
    });
    expect(await listed(w)).toEqual([]);
    // The person's own temporary session that once used A is purged: A stays off the list while the moved C holds it, and after C leaves it.
    const tok = await token(w);
    const t = await temporary(w, 3 * HOUR, { session_id: "stub-t" });
    await relink(w, tok, t, "A");
    await relink(w, tok, t, "B");
    await purge(w);
    expect(await listed(w)).toEqual(["B", "stub-t"]);
    await relink(w, await token(w, w.mate, "6"), c, "moved-d");
    expect(await listed(w)).toEqual(["B", "stub-t"]);
  });

  test("row 7, the one in between: C moves from the first account to a second and back, and the second account has a tombstone for A", async () => {
    const w = await setup();
    await w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.mate, session_id: "A", conversation_id: "gone", deleted_at: 1, temporary: true }));
    const c = await plain(w, "A", { owner_device_id: "mini", is_private: false, team_id: w.team, team_visibility: "team" });
    await w.t.run((ctx: any) => row(ctx, "devices", { user_id: w.mate, device_id: "mini", last_seen: Date.now() }));
    await w.t.run((ctx: any) => performClaimDeviceAccount(ctx, w.mate as any, { previousUserId: w.me as any, deviceId: "mini" }));
    expect((await listPages(w, w.mate)).map((d) => d.session_id)).toEqual([]);
    // The device signs in to the first account again: it is online there and no longer on the second.
    await w.t.run(async (ctx: any) => {
      const gone = await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", w.mate).eq("device_id", "mini")).first();
      await ctx.db.patch(gone._id, { last_seen: 0 });
      await row(ctx, "devices", { user_id: w.me, device_id: "mini", last_seen: Date.now() });
    });
    await w.t.run((ctx: any) => performClaimDeviceAccount(ctx, w.me as any, { previousUserId: w.mate as any, deviceId: "mini" }));
    const after = await w.t.run((ctx: any) => ctx.db.get(c));
    expect([String(after.user_id), String(after.author_user_id)]).toEqual([String(w.me), String(w.me)]);
    // C is the first account's again and still holds A. The second account is neither its owner nor its author now, and its list still leaves A out.
    expect((await listPages(w, w.mate)).map((d) => d.session_id)).toEqual([]);
  });
});
