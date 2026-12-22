// Fix round 8. A session's own words are no pointer, the reaper's hold ends when the machine reports, a personal session's writes
// into any team doc are found, a deleting session is not advertised, and every delete of a session takes its state row.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { stampQuotesSent } from "./quoteDrafts";
import { sendNotesToSession } from "./reviewNotes";
import { deleteTemporarySessionRows } from "./lib/temporarySessions";
import { fullTraceCheck } from "./lib/temporaryFullTrace";
import { traceOf } from "./lib/temporaryTraces";
import { RETURN_WAIT_MS } from "./lib/temporaryHold";
import { HOUR, convOf, live, phase, row, rowOf, setup, sleep, sweep, temporary, due, type World } from "./temporarySessions.testkit";

const bare = (w: World, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true, ...extra }));
const mark = (w: World, conv: any) => w.as(w.me).mutation(api.sessionDelete.markTemporary, { conversation_id: conv });
const reap = async (w: World) => { await w.t.mutation(internal.managedSessions.reapStaleManagedSessions, {}); };
const managed = (w: World) => w.t.run((ctx: any) => ctx.db.query("managed_sessions").collect());
const listed = async (w: World) => {
  const out = { expired: [] as string[], deleted: [] as string[] };
  let cursor: string | null = null;
  for (let i = 0; i < 10; i++) {
    const page: any = await w.as(w.me).query(api.sessionDelete.temporaryTombstones, cursor ? { cursor } : {});
    out.expired.push(...page.expired.map((e: any) => e.session_id));
    out.deleted.push(...page.deleted.map((d: any) => d.session_id));
    cursor = page.next;
    if (!cursor) break;
  }
  return out;
};
const quote = (ctx: any, w: World, conv: any, clientId: string) =>
  row(ctx, "review_comments", { conversation_id: conv, origin: "quote", client_id: clientId, author_user_id: w.me, author_kind: "user", resolved: false, created_at: Date.now() });

describe("item 1: a session's own words are no pointer at it", () => {
  test("a quote of its own reply sent back into it leaves it temporary, one from another session makes it permanent", async () => {
    const w = await setup();
    const own = await temporary(w, 3 * HOUR);
    const other = await bare(w);
    const target = await temporary(w, 3 * HOUR);
    await w.t.run(async (ctx: any) => {
      await quote(ctx, w, own, "q-own");
      await stampQuotesSent(ctx, w.me, own, "m1", ["q-own"], null as any);
      await quote(ctx, w, other, "q-other");
      await stampQuotesSent(ctx, w.me, target, "m2", ["q-other"], null as any);
    });
    expect(await phase(w.t, own)).toBe("active");
    expect(await rowOf(w.t, target)).toMatchObject({ phase: "permanent", permanent_reason: "message" });
  });

  test("a session with a self quote or a self note can be marked, and its sweep does not make it permanent", async () => {
    const w = await setup();
    const conv = await bare(w);
    await w.t.run(async (ctx: any) => {
      await row(ctx, "review_comments", { conversation_id: conv, sent_to_conversation_id: conv, origin: "quote", resolved: false });
      await row(ctx, "review_comments", { conversation_id: conv, decision_session_id: conv, decision_waiting: true, resolved: false });
    });
    await mark(w, conv);
    expect(await phase(w.t, conv)).toBe("active");
    expect(await w.t.run(async (ctx: any) => traceOf(ctx, await ctx.db.get(conv)))).toBeNull();
  });

  test("a note written elsewhere and sent to the session is still a pointer", async () => {
    const w = await setup();
    const conv = await bare(w);
    const other = await bare(w);
    await w.t.run((ctx: any) => row(ctx, "review_comments", { conversation_id: other, sent_to_conversation_id: conv, resolved: false }));
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(message\)/);
  });

  test("notes of its own sent to it, or a verdict with no notes, leave it temporary", async () => {
    const w = await setup();
    const own = await temporary(w, 3 * HOUR);
    const elsewhere = await temporary(w, 3 * HOUR);
    const other = await bare(w);
    const note = (conv: any) => w.t.run(async (ctx: any) => ctx.db.get(await row(ctx, "review_comments", { conversation_id: conv, content: "n", resolved: false, author_user_id: w.me, author_kind: "user", created_at: 1 })));
    const ownNote = await note(own);
    await w.t.run(async (ctx: any) => { await sendNotesToSession(ctx, w.me, String(own), [ownNote], {}, await ctx.db.get(own)); });
    expect(await phase(w.t, own)).toBe("active");
    await w.t.run(async (ctx: any) => { await sendNotesToSession(ctx, w.me, String(own), [], { verdict: "approve" as any }, await ctx.db.get(own)); });
    expect(await phase(w.t, own)).toBe("active");
    const foreign = await note(other);
    await w.t.run(async (ctx: any) => { await sendNotesToSession(ctx, w.me, String(elsewhere), [foreign], {}, await ctx.db.get(elsewhere)); });
    expect(await rowOf(w.t, elsewhere)).toMatchObject({ phase: "permanent", permanent_reason: "message" });
  });
});

describe("item 2: the hold ends when the machine reports again", () => {
  const device = (w: World, deviceId: string, lastSeen: number) => w.t.run((ctx: any) => row(ctx, "devices", { user_id: w.me, device_id: deviceId, last_seen: lastSeen }));

  test("a working row whose machine has been back for the wait without a beat on it is not busy, the session expires and goes", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { owner_device_id: "laptop" });
    await live(w, conv, "working", 2 * HOUR);
    await device(w, "laptop", Date.now() - 1000);
    // The device beat alone does not release it (temporarySessions.round9.test.ts): the sweep first sees the machine back, and the wait runs from there.
    await reap(w);
    expect(await managed(w)).toHaveLength(1);
    await w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).first())._id, { device_back_at: Date.now() - RETURN_WAIT_MS - 1000 }));
    // The reaper's pass has gone by the row (its watermark), so the sweep reads the rule: the wait is over, the row holds nothing.
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    expect(await managed(w)).toHaveLength(0);
  });

  test("a machine that has not reported since keeps the row and the session", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { owner_device_id: "laptop" });
    await live(w, conv, "working", 2 * HOUR);
    await device(w, "laptop", Date.now() - 3 * HOUR);
    await reap(w);
    expect(await managed(w)).toHaveLength(1);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("a row that was held when its scan passed and the session is then kept goes with the Keep", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await live(w, conv, "working", 2 * HOUR);
    await reap(w);
    expect(await managed(w)).toHaveLength(1);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: conv });
    expect(await managed(w)).toHaveLength(0);
  });

  test("a busy session is not checked: nothing it is pointed at by is read, and the scan place is dropped", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await due(w.t);
    await live(w, conv, "working", 2 * HOUR);
    await w.t.run(async (ctx: any) => {
      await row(ctx, "decisions", { conversation_id: conv, session_id: "x" });
      const r = await ctx.db.query("temporary_sessions").first();
      await ctx.db.patch(r._id, { trace_scan: { step: "plans", after: null } });
    });
    const out = await w.t.run(async (ctx: any) => deleteTemporarySessionRows(ctx, await ctx.db.query("temporary_sessions").first(), { left: 1000 }));
    expect(out).toBe("busy");
    expect((await rowOf(w.t, conv)).trace_scan).toBeUndefined();
    expect((await rowOf(w.t, conv)).phase).toBe("expired");
  });
});

describe("item 3: a personal session's writes into any of the owner's teams' docs are found", () => {
  test("a doc of another team, written from the session, refuses the mark", async () => {
    const w = await setup();
    const other = await w.t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "Other", invite_code: "OTHER", created_at: 1 });
      await ctx.db.insert("team_memberships", { user_id: w.me, team_id: team, role: "member", joined_at: 1 });
      return team;
    });
    const conv = await bare(w, { team_id: undefined, short_id: "abc1234" });
    const session = (await convOf(w.t, conv)).session_id;
    await w.t.run((ctx: any) => row(ctx, "docs", { user_id: w.mate, team_id: other, updated_at: Date.now() + 10, content_writer: { name: "me", session, at: 1 } }));
    await expect(mark(w, conv)).rejects.toThrow(/Something already points at this session \(doc\)/);
  });

  test("a short id is compared only with the doc's writer, never with a session id elsewhere in it", async () => {
    const w = await setup();
    const conv = await bare(w, { short_id: "abc1234" });
    const doc = await w.t.run((ctx: any) => row(ctx, "docs", { user_id: w.me, team_id: w.team, updated_at: Date.now() + 10, progress_log: [{ session_id: "abc1234", at: 1 }], content_writer: { name: "x", session: "other-session", at: 1 } }));
    const none = await w.t.run(async (ctx: any) => fullTraceCheck(ctx, await ctx.db.get(conv), [(await ctx.db.get(conv)).session_id], { left: 1000 }, undefined));
    expect(none.trace).toBeNull();
    await w.t.run((ctx: any) => ctx.db.patch(doc, { content_writer: { name: "x", session: "abc1234", at: 1 } }));
    const hit = await w.t.run(async (ctx: any) => fullTraceCheck(ctx, await ctx.db.get(conv), [(await ctx.db.get(conv)).session_id], { left: 1000 }, undefined));
    expect(hit.trace).toBe("doc");
  });
});

describe("item 4: a session whose delete has not reached its tombstones is not advertised", () => {
  test("a deleting row held busy is not listed, and is once its tombstones are written", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "held-1" });
    await sweep(w.t);
    await due(w.t);
    await w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("temporary_sessions").first())._id, { phase: "deleting" }));
    await live(w, conv, "working", 2 * HOUR);
    await sweep(w.t);
    expect(await listed(w)).toEqual({ expired: [], deleted: [] });
    await w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("managed_sessions").collect()) await ctx.db.delete(m._id); await ctx.db.patch((await ctx.db.query("temporary_sessions").first())._id, { purge_lease_until: undefined }); });
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    expect(await listed(w)).toEqual({ expired: [], deleted: ["held-1"] });
  });
});

describe("item 7: every delete of a session takes the state row, a commit stamp on an ordinary session too", () => {
  test("an ordinary delete removes the stamp a commit trailer left", async () => {
    const w = await setup();
    const conv = await bare(w);
    await w.as(w.me).mutation(api.commits.markSessionCommitted, { conversation_id: String(conv) });
    expect(await rowOf(w.t, conv)).toMatchObject({ never_temporary: true });
    await w.as(w.me).mutation(api.sessionDelete.deleteSession, { conversation_id: conv } as any);
    for (let i = 0; i < 25; i++) { await sleep(10); await w.t.finishInProgressScheduledFunctions(); }
    expect(await rowOf(w.t, conv)).toBeNull();
  });
});
