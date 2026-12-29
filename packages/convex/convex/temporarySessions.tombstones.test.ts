// Review item 4: temporaryTombstones tells a daemon which local files may go. It lists only temporary sessions: an ordinary
// delete leaves the transcript on disk today, and a daemon that read it as "erase" would destroy files nobody asked to.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { presentToken } from "@platform/auth/convex";
import { hashToken } from "./apiTokens";
import { HOLDER_READ_CAP, LIST_HOLDER_READ_CAP } from "./lib/accessKeys";
import { HOUR, convOf, phase, row, setup, sweep, temporary, due } from "./temporarySessions.testkit";

const row_ = (t: any, conv: any) => t.run((ctx: any) => ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).first());
const list = (w: any, args: Record<string, unknown> = {}) => w.as(w.me).query(api.sessionDelete.temporaryTombstones, args as any);
const allPages = async (w: any, limit: number) => {
  const expired: any[] = [], deleted: any[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const page: any = await list(w, { limit, ...(cursor ? { cursor } : {}) });
    expired.push(...page.expired); deleted.push(...page.deleted);
    cursor = page.next;
    if (!cursor) return { expired, deleted, pages: i + 1 };
  }
  throw new Error("never ended");
};

describe("item 4: only temporary tombstones are listed", () => {
  test("an ordinary delete does not show up, and a temporary purge does", async () => {
    const w = await setup();
    const ordinary = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: "ordinary-1", started_at: 1, updated_at: 1, message_count: 1, status: "active" }));
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: ordinary } as any);
    expect(await w.t.run((ctx: any) => ctx.db.query("deleted_sessions").collect())).toHaveLength(1);
    const conv = await temporary(w, 3 * HOUR, { session_id: "temp-1" });
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    const out = await allPages(w, 500);
    expect(out.deleted.map((d) => d.session_id)).toEqual(["temp-1"]);
  });

  test("a purged session's tombstone says which agent wrote it and when it expired", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "temp-agent" });
    await sweep(w.t);
    const expiredAt = (await row_(w.t, conv)).expired_at;
    expect(typeof expiredAt).toBe("number");
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    const out = await allPages(w, 500);
    expect(out.deleted).toEqual([expect.objectContaining({ session_id: "temp-agent", agent_type: "claude_code", expired_at: expiredAt })]);
  });

  test("a purged session's tombstone carries the time of the newest message the server held, so a Delete now just after it can still clean up", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "temp-last" });
    const at = (n: number) => Date.UTC(2026, 11, 20, 10, n);
    await w.t.run(async (ctx: any) => {
      for (const [n, role] of [[1, "user"], [7, "assistant"], [4, "user"]] as const) await row(ctx, "messages", { conversation_id: conv, role, timestamp: at(n), content: "x", message_uuid: `m${n}` });
    });
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    const out = await allPages(w, 500);
    // The time is one for the whole session: the id beside it says which transcript the server has in full.
    expect(out.deleted).toEqual([expect.objectContaining({ session_id: "temp-last", last_message_at: at(7), last_message_uuid: "m7" })]);
    expect((await w.t.run((ctx: any) => ctx.db.query("deleted_sessions").collect()))[0].last_message_at).toBe(at(7));
  });

  test("a session with no message says nothing of one: the field is absent, not zero", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "temp-empty" });
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    const out = await allPages(w, 500);
    expect(out.deleted).toHaveLength(1);
    expect(Object.hasOwn(out.deleted[0], "last_message_at")).toBe(false);
    expect(Object.hasOwn(out.deleted[0], "last_message_uuid")).toBe(false);
  });

  test("an expired session lists its earlier ids too, and one whose delete has begun is not listed until its tombstones are", async () => {
    const w = await setup();
    const a = await temporary(w, 3 * HOUR, { session_id: "stub-a" });
    await w.t.run((ctx: any) => ctx.db.patch(a, { session_id: "real-a" }));
    const b = await temporary(w, 3 * HOUR, { session_id: "plain-b" });
    await sweep(w.t);
    expect(await phase(w.t, a)).toBe("expired");
    const first = await allPages(w, 500);
    expect(first.expired.map((e) => e.session_id).sort()).toEqual(["plain-b", "real-a", "stub-a"]);
    expect(first.expired.every((e) => typeof e.delete_at === "number")).toBe(true);
    // The delete has begun on b: it may still end as a kept session, so it is not advertised (its re-sync is refused all the same).
    await w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", b)).first())._id, { phase: "deleting" }));
    const second = await allPages(w, 500);
    expect(second.expired.map((e) => e.session_id).sort()).toEqual(["real-a", "stub-a"]);
  });

  test("an earlier id an ordinary conversation of the person holds now is not tombstoned, whoever else holds it first", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "stub-held" });
    await w.t.run((ctx: any) => ctx.db.patch(conv, { session_id: "real-held" }));
    await sweep(w.t);
    const plain = (user: any, id: string) => w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: id, started_at: 1, updated_at: 1, message_count: 1, status: "active" }));
    // Another person's conversation comes first in the index, the person's own second: a read of the first holder alone would miss it.
    await plain(w.mate, "stub-held");
    const ordinary = await plain(w.me, "stub-held");
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    expect((await allPages(w, 500)).deleted.map((d) => d.session_id)).toEqual(["real-held"]);
    // Not hidden by the list: the purge never wrote a row for the held id at all.
    expect((await w.t.run((ctx: any) => ctx.db.query("deleted_sessions").collect())).map((r: any) => r.session_id)).toEqual(["real-held"]);
    expect(await convOf(w.t, ordinary)).not.toBeNull();
  });

  test("an earlier id with more holders than a purge reads is not tombstoned, never written on a guess", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "stub-crowd" });
    await w.t.run((ctx: any) => ctx.db.patch(conv, { session_id: "real-crowd" }));
    await sweep(w.t);
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < HOLDER_READ_CAP + 2; i++) await row(ctx, "conversations", { user_id: i === HOLDER_READ_CAP + 1 ? w.me : w.mate, session_id: "stub-crowd", agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 1, status: "active" });
    });
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    expect((await allPages(w, 500)).deleted.map((d) => d.session_id)).toEqual(["real-crowd"]);
    expect((await w.t.run((ctx: any) => ctx.db.query("deleted_sessions").collect())).map((r: any) => r.session_id)).toEqual(["real-crowd"]);
  });

  test("listing leaves out an id an ordinary conversation of the person holds now, whatever wrote the tombstone", async () => {
    const w = await setup();
    const plain = (user: any, id: string) => w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: id, started_at: 1, updated_at: 1, message_count: 1, status: "active" }));
    const tomb = (id: string, conversation_id = "gone") => w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.me, session_id: id, conversation_id, deleted_at: 1, temporary: true }));
    // A tombstone written before the check existed, one an id gets linked to afterwards, and one only another person holds.
    await tomb("old-held");
    await tomb("linked-later");
    await tomb("held-by-mate");
    await tomb("free");
    await plain(w.me, "old-held");
    await plain(w.mate, "held-by-mate");
    expect((await allPages(w, 500)).deleted.map((d) => d.session_id).sort()).toEqual(["free", "held-by-mate", "linked-later"]);
    // The id is linked to a live conversation after the first read: the next read drops it.
    await plain(w.me, "linked-later");
    expect((await allPages(w, 500)).deleted.map((d) => d.session_id).sort()).toEqual(["free", "held-by-mate"]);
  });

  test("the row's own conversation is not a holder, and one held id leaves the session's other ids listed", async () => {
    const w = await setup();
    const own = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: "shared-id", started_at: 1, updated_at: 1, message_count: 1, status: "active" }));
    const other = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: "taken", started_at: 1, updated_at: 1, message_count: 1, status: "active" }));
    await w.t.run(async (ctx: any) => {
      await row(ctx, "deleted_sessions", { user_id: w.me, session_id: "shared-id", conversation_id: String(own), deleted_at: 1, temporary: true });
      await row(ctx, "deleted_sessions", { user_id: w.me, session_id: "taken", conversation_id: String(own), deleted_at: 1, temporary: true });
      await row(ctx, "deleted_sessions", { user_id: w.me, session_id: "taken-too", conversation_id: String(own), deleted_at: 1, temporary: true });
    });
    expect(other).toBeTruthy();
    expect((await allPages(w, 500)).deleted.map((d) => d.session_id).sort()).toEqual(["shared-id", "taken-too"]);
  });

  test("an id with more holders than a listing reads is left out, never listed on a guess", async () => {
    const w = await setup();
    await w.t.run(async (ctx: any) => {
      await row(ctx, "deleted_sessions", { user_id: w.me, session_id: "crowded", conversation_id: "gone", deleted_at: 1, temporary: true });
      // The person's own conversation is the last of cap + 2 holders, past what a read takes, and the first ones belong to someone else.
      for (let i = 0; i < LIST_HOLDER_READ_CAP + 2; i++) await row(ctx, "conversations", { user_id: i === LIST_HOLDER_READ_CAP + 1 ? w.me : w.mate, session_id: "crowded", agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 1, status: "active" });
    });
    expect((await allPages(w, 500)).deleted).toEqual([]);
  });

  test("a page reads at most a hundred deleted rows however many the daemon asks for, and the cursor goes on", async () => {
    const w = await setup();
    await w.t.run(async (ctx: any) => { for (let i = 0; i < 130; i++) await row(ctx, "deleted_sessions", { user_id: w.me, session_id: `bulk-${i}`, conversation_id: "x", deleted_at: i, temporary: true }); });
    const first: any = await list(w, { limit: 500, cursor: JSON.stringify({ source: "deleted", cursor: null }) });
    expect(first.deleted.length).toBe(100);
    expect(first.next).not.toBeNull();
    const out = await allPages(w, 500);
    expect(out.deleted.length).toBe(130);
    expect(out.pages).toBeGreaterThan(2);
  });

  test("a list longer than a page is read through the cursor, nothing twice and nothing missed", async () => {
    const w = await setup();
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 7; i++) await row(ctx, "deleted_sessions", { user_id: w.me, session_id: `t-${i}`, conversation_id: "x", deleted_at: i, temporary: true });
      for (let i = 0; i < 4; i++) await row(ctx, "deleted_sessions", { user_id: w.me, session_id: `o-${i}`, conversation_id: "x", deleted_at: i });
      for (let i = 0; i < 5; i++) await row(ctx, "temporary_sessions", { user_id: w.me, session_id: `e-${i}`, phase: "expired", expired_at: i, delete_at: 10 + i });
    });
    const out = await allPages(w, 3);
    expect(out.pages).toBeGreaterThan(3);
    expect(out.deleted.map((d) => d.session_id).sort()).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => `t-${i}`));
    expect(out.expired.map((d) => d.session_id).sort()).toEqual([0, 1, 2, 3, 4].map((i) => `e-${i}`));
  });

  test("another person's rows are not listed", async () => {
    const w = await setup();
    await w.t.run((ctx: any) => row(ctx, "deleted_sessions", { user_id: w.mate, session_id: "theirs", conversation_id: "x", deleted_at: 1, temporary: true }));
    expect((await allPages(w, 500)).deleted).toEqual([]);
  });

  test("the daemon reads the list with its api token, and only its own person's rows", async () => {
    const w = await setup();
    await w.t.run(async (ctx: any) => {
      await ctx.db.insert("api_tokens", { user_id: w.me, token_hash: await hashToken("daemon_token_fixture"), name: "mac", created_at: 1, last_used_at: 1, device_id: "dev-1" });
      await row(ctx, "deleted_sessions", { user_id: w.me, session_id: "mine", conversation_id: "x", deleted_at: 1, temporary: true });
      await row(ctx, "deleted_sessions", { user_id: w.mate, session_id: "theirs", conversation_id: "x", deleted_at: 1, temporary: true });
    });
    const asDaemon = (args: Record<string, unknown>) => w.t.query(api.sessionDelete.temporaryTombstones, args as any);
    const second: any = await asDaemon({ api_token: presentToken("daemon_token_fixture", "dev-1"), cursor: JSON.stringify({ source: "deleted", cursor: null }) });
    expect(second.deleted.map((d: any) => d.session_id)).toEqual(["mine"]);
    expect(await asDaemon({})).toMatchObject({ deleted: [], expired: [] });
  });

  test("a token that does not verify is an error, never an empty list the daemon would prune by", async () => {
    const w = await setup();
    await w.t.run(async (ctx: any) => {
      const id = await ctx.db.insert("api_tokens", { user_id: w.me, token_hash: await hashToken("revoked_token_fixture"), name: "mac", created_at: 1, last_used_at: 1, device_id: "dev-1" });
      await ctx.db.delete(id); // revoked
      await row(ctx, "deleted_sessions", { user_id: w.me, session_id: "mine", conversation_id: "x", deleted_at: 1, temporary: true });
    });
    const asDaemon = (args: Record<string, unknown>) => w.t.query(api.sessionDelete.temporaryTombstones, args as any);
    const cursor = JSON.stringify({ source: "deleted", cursor: null });
    await expect(asDaemon({ api_token: presentToken("not_a_token", "dev-1"), cursor })).rejects.toThrow(/api token/);
    await expect(asDaemon({ api_token: presentToken("revoked_token_fixture", "dev-1"), cursor })).rejects.toThrow(/api token/);
    await expect(asDaemon({ api_token: "", cursor })).resolves.toMatchObject({ deleted: [] });
  });
});
