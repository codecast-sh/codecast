// What the delete takes out beyond the shared conversation plan: the person's own pointers at the session, the
// rows keyed by a session id, and the words and ids it left in rows that outlive it.
import { describe, expect, test } from "bun:test";
import { HOUR, convOf, row, setup, sweep, temporary, type World } from "./temporarySessions.testkit";

const due = (t: any) => t.run(async (ctx: any) => { for (const r of await ctx.db.query("temporary_sessions").collect()) await ctx.db.patch(r._id, { delete_at: Date.now() - 1000 }); });
const exists = (w: World, id: unknown) => w.t.run(async (ctx: any) => !!(await ctx.db.get(id)));
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

describe("the person's own pointers at a session go with it", () => {
  test("a notification, a bookmark, a hide, a read marker, a bucket, a view and a saved route, and not another session's", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const other = await temporary(w, 60_000);
    const mine = (table: string, extra: Record<string, unknown> = {}) => w.t.run((ctx: any) => row(ctx, table, { user_id: w.me, conversation_id: conv, ...extra }));
    const kept = (table: string, extra: Record<string, unknown> = {}) => w.t.run((ctx: any) => row(ctx, table, { user_id: w.me, conversation_id: other, ...extra }));
    const gone = [
      await w.t.run((ctx: any) => row(ctx, "notifications", { recipient_user_id: w.me, conversation_id: conv, message: "idle" })),
      await mine("bookmarks"), await mine("inbox_hides"), await mine("session_reads"), await mine("bucket_assignments"), await mine("session_views"), await mine("view_states"),
    ];
    const stays = [
      await w.t.run((ctx: any) => row(ctx, "notifications", { recipient_user_id: w.me, conversation_id: other, message: "idle" })),
      await kept("bookmarks"), await kept("inbox_hides"), await kept("session_reads"), await kept("bucket_assignments"), await kept("session_views"), await kept("view_states"),
    ];
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    for (const id of gone) expect(await exists(w, id)).toBe(false);
    for (const id of stays) expect(await exists(w, id)).toBe(true);
  });

  test("what is keyed by a session id goes under every id the session held, and the call log by its conversation", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { session_id: "stub-id" });
    await w.t.run((ctx: any) => ctx.db.patch(conv, { session_id: "real-id" }));
    const spool = (sid: string) => w.t.run((ctx: any) => row(ctx, "stable_context_spool", { user_id: w.me, session_id: sid }));
    const ids = [await spool("stub-id"), await spool("real-id")];
    const elsewhere = await spool("another-session");
    const metric = await w.t.run((ctx: any) => row(ctx, "session_metrics", { user_id: w.me, session_id: "real-id" }));
    const call = await w.t.run((ctx: any) => row(ctx, "mcp_calls", { conversation_id: conv, user_id: w.me }));
    const otherCall = await w.t.run((ctx: any) => row(ctx, "mcp_calls", { user_id: w.me }));
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    for (const id of [...ids, metric, call]) expect(await exists(w, id)).toBe(false);
    expect(await exists(w, elsewhere)).toBe(true);
    expect(await exists(w, otherCall)).toBe(true);
  });
});

describe("rows that outlive the session lose it", () => {
  test("memory, timelines, digests, patterns: its id and words go, what other sessions gave stays", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { project_path: "/p" });
    const sibling = await temporary(w, 60_000);
    const at = Date.now() - 2 * HOUR;
    const [solo, shared] = await w.t.run(async (ctx: any) => [
      await row(ctx, "project_memory", { workspace: `user:${w.me}`, project_path: "/p", user_id: w.me, conversation_ids: [conv] }),
      await row(ctx, "project_memory", { workspace: `user:${w.me}`, project_path: "/p", user_id: w.me, conversation_ids: [conv, sibling] }),
    ]);
    const ev = (id: unknown, title: string) => ({ time: at, t: "10:00", event: `worked on ${title}`, type: "session", session_id: id, session_title: title });
    const timeline = await w.t.run((ctx: any) => row(ctx, "day_timelines", { user_id: w.me, date: day(at), events: [ev(conv, "Secret plans"), ev(sibling, "Other")], narrative: "A day about Secret plans" }));
    const digest = await w.t.run((ctx: any) => row(ctx, "digests", { user_id: w.me, scope: "day", date: day(at), narrative: "Secret plans, mostly", events: [ev(conv, "Secret plans")] }));
    const untouched = await w.t.run((ctx: any) => row(ctx, "day_timelines", { user_id: w.me, date: day(at - 400 * 24 * HOUR), events: [ev(sibling, "Other")], narrative: "kept" }));
    const pattern = await w.t.run((ctx: any) => row(ctx, "patterns", { user_id: w.me, source_conversation_id: conv }));
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).toBeNull();
    expect(await exists(w, solo)).toBe(false);
    expect((await w.t.run((ctx: any) => ctx.db.get(shared))).conversation_ids).toEqual([sibling]);
    const t = await w.t.run((ctx: any) => ctx.db.get(timeline));
    // A day that covers other sessions loses only this session's lines: its prose is not cleared on this session's account.
    expect(t.events.map((e: any) => e.session_title)).toEqual(["Other"]);
    expect(t.narrative).toBe("A day about Secret plans");
    // A digest that held only this session goes whole.
    expect(await exists(w, digest)).toBe(false);
    expect((await w.t.run((ctx: any) => ctx.db.get(untouched))).narrative).toBe("kept");
    expect(await exists(w, pattern)).toBe(false);
    expect(JSON.stringify((await w.t.run((ctx: any) => ctx.db.query("day_timelines").collect())).map((r: any) => r.events))).not.toContain("Secret plans");
  });

  test("spend and usage stay, with no content", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    const dayStart = Date.UTC(2026, 11, 1);
    await w.t.run((ctx: any) => row(ctx, "usage_pending", { conversation_id: conv, day_start: dayStart, token_hours: [...Array(24)].map((_, i) => (i === 1 ? 50 : 0)), spend_hours: [...Array(24)].map((_, i) => (i === 1 ? 1.25 : 0)) }));
    const ledger = await w.t.run((ctx: any) => row(ctx, "wallet_ledger", { conversation_id: conv, user_id: w.me }));
    await sweep(w.t);
    await due(w.t);
    await sweep(w.t);
    expect(await exists(w, ledger)).toBe(true);
    const usage = await w.t.run((ctx: any) => ctx.db.query("user_usage_daily").collect());
    expect(usage.reduce((n: number, r: any) => n + r.spend_hours.reduce((a: number, b: number) => a + b, 0), 0)).toBeCloseTo(1.25);
  });
});
