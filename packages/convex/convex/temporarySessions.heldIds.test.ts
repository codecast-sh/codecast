// Review 6459202623: an id an ordinary conversation of the person used to hold must not reach a tombstone the daemon erases files by.
// Every case goes through the real mutations that change a session id (updateSessionId, updateSessionConversation), the purge and the list.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { performClaimDeviceAccount } from "./devices";
import { due, row, rowOf, setup, sweep, temporary, type World } from "./temporarySessions.testkit";

const token = async (w: World) => {
  const t = "7".repeat(64);
  await w.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: w.me, token_hash: await hashToken(t), name: "cli", created_at: 1, last_used_at: 1 }));
  return t;
};
const plain = (w: World, id: string, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: id, started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", ...extra }));
const relink = (w: World, tok: string, conv: any, id: string) => w.t.mutation(api.conversations.updateSessionId, { api_token: tok, conversation_id: conv, session_id: id } as any);
const listed = async (w: World) => {
  const out: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const page: any = await w.as(w.me).query(api.sessionDelete.temporaryTombstones, { limit: 500, ...(cursor ? { cursor } : {}) } as any);
    out.push(...page.deleted.map((d: any) => d.session_id));
    cursor = page.next;
    if (!cursor) return out.sort();
  }
  throw new Error("never ended");
};
const tombstones = (w: World) => w.t.run((ctx: any) => ctx.db.query("deleted_sessions").collect());
const purge = async (w: World) => { await sweep(w.t); await due(w.t); await sweep(w.t); };

describe("an id an ordinary conversation held is never listed for deletion", () => {
  test("a session wrongly linked to a held id then corrected does not remember it, and the holder leaving before the purge lists nothing", async () => {
    const w = await setup();
    const tok = await token(w);
    const ordinary = await plain(w, "shared-a");
    const temp = await temporary(w, 3_600_000 * 3, { session_id: "stub-t" });
    await relink(w, tok, temp, "shared-a");
    await relink(w, tok, temp, "real-b");
    expect((await rowOf(w.t, temp)).earlier_session_ids ?? []).toEqual([]);
    // The ordinary conversation moves on (an agent switch) before the purge: the id it held is free now, and still not the session's.
    await relink(w, tok, ordinary, "ordinary-d");
    await purge(w);
    expect(await w.t.run((ctx: any) => ctx.db.get(temp))).toBeNull();
    expect(await listed(w)).toEqual(["real-b", "stub-t"]);
    expect((await tombstones(w)).map((r: any) => r.session_id).sort()).toEqual(["real-b", "stub-t"]);
  });

  test("an id the session remembered first and a conversation took and left before the purge is dropped from the session", async () => {
    const w = await setup();
    const tok = await token(w);
    const temp = await temporary(w, 3_600_000 * 3, { session_id: "stub-t" });
    await relink(w, tok, temp, "free-a");
    await relink(w, tok, temp, "real-b");
    expect((await rowOf(w.t, temp)).earlier_session_ids).toEqual(["free-a"]);
    const ordinary = await plain(w, "stub-o");
    await relink(w, tok, ordinary, "free-a");
    await relink(w, tok, ordinary, "ordinary-d");
    expect((await rowOf(w.t, temp)).earlier_session_ids).toEqual([]);
    await purge(w);
    expect(await listed(w)).toEqual(["real-b", "stub-t"]);
  });

  test("a first id a conversation took and left is no longer the session's", async () => {
    const w = await setup();
    const tok = await token(w);
    const temp = await temporary(w, 3_600_000 * 3, { session_id: "first-a" });
    await relink(w, tok, temp, "real-b");
    const ordinary = await plain(w, "stub-o");
    await relink(w, tok, ordinary, "first-a");
    await relink(w, tok, ordinary, "ordinary-d");
    expect((await rowOf(w.t, temp)).session_id).toBe("real-b");
    await purge(w);
    expect(await listed(w)).toEqual(["real-b"]);
  });

  test("a tombstone that names the id stops being listed once an ordinary conversation linked to it leaves it, and the id is still refused a re-sync", async () => {
    const w = await setup();
    const tok = await token(w);
    await w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.me, session_id: "named-a", conversation_id: "gone", deleted_at: 1, temporary: true }));
    const ordinary = await plain(w, "stub-o");
    await relink(w, tok, ordinary, "named-a");
    expect(await listed(w)).toEqual([]);
    await relink(w, tok, ordinary, "ordinary-d");
    expect(await listed(w)).toEqual([]);
    const [t] = await tombstones(w);
    expect(t.session_id).toBe("named-a");
    expect(t.temporary).toBeUndefined();
  });

  test("an id held by two ordinary conversations in turn stays out, whichever order the purge falls in", async () => {
    const w = await setup();
    const tok = await token(w);
    await w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.me, session_id: "turn-a", conversation_id: "gone", deleted_at: 1, temporary: true }));
    const first = await plain(w, "stub-1");
    const second = await plain(w, "stub-2");
    await relink(w, tok, first, "turn-a");
    await relink(w, tok, first, "d-1");
    await relink(w, tok, second, "turn-a");
    expect(await listed(w)).toEqual([]);
    await relink(w, tok, second, "d-2");
    expect(await listed(w)).toEqual([]);
  });

  test("a conversation moved to another account is still the person's holder of the id, in the purge and in the list", async () => {
    const w = await setup();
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
    // The purge of a session whose earlier id the moved conversation holds does not tombstone it either.
    const temp = await temporary(w, 3_600_000 * 3, { session_id: "stub-t" });
    await w.t.run((ctx: any) => ctx.db.patch(temp, { session_id: "real-t" }));
    const tempRow = await rowOf(w.t, temp);
    await w.t.run((ctx: any) => ctx.db.patch(tempRow._id, { earlier_session_ids: ["moved-a"] }));
    await purge(w);
    expect((await tombstones(w)).filter((r: any) => r.conversation_id !== "gone").map((r: any) => r.session_id).sort()).toEqual(["real-t", "stub-t"]);
  });

  test("a moved conversation leaving the id clears the tombstone of the person who authored it", async () => {
    const w = await setup();
    const mateToken = "6".repeat(64);
    await w.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: w.mate, token_hash: await hashToken(mateToken), name: "cli", created_at: 1, last_used_at: 1 }));
    await w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.me, session_id: "moved-a", conversation_id: "gone", deleted_at: 1, temporary: true }));
    const moved = await plain(w, "moved-a", { user_id: w.mate, author_user_id: w.me });
    expect(await listed(w)).toEqual([]);
    await relink(w, mateToken, moved, "moved-d");
    expect(await listed(w)).toEqual([]);
    expect((await tombstones(w))[0].temporary).toBeUndefined();
  });
});

describe("Delete now gives the daemon the expiry it bounds a file by", () => {
  test("a session deleted at once is expired by that press, so its tombstone carries the expiry and the daemon never has to estimate one", async () => {
    const w = await setup();
    const temp = await temporary(w, 60_000, { session_id: "now-a" });
    const before = Date.now();
    expect(await w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: temp } as any)).toMatchObject({ status: "expired" });
    await due(w.t);
    await sweep(w.t);
    const page: any = await w.as(w.me).query(api.sessionDelete.temporaryTombstones, { cursor: JSON.stringify({ source: "deleted", cursor: null }) } as any);
    expect(page.deleted).toEqual([expect.objectContaining({ session_id: "now-a", expired_at: expect.any(Number) })]);
    expect(page.deleted[0].expired_at).toBeGreaterThanOrEqual(before);
  });
});
