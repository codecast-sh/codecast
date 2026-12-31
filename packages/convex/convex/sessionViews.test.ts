// The session view log, end to end over convex-test: what each report writes
// (a view change, a focus loss, a quiet client, the phone app), what
// `cast viewed` reads back (the caller's own rows only, paged), and the two
// sweeps (stale rows closed, old rows deleted).
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { pruneOldViews } from "./sessionViews";
import { VIEW_IDLE_MS, VIEW_RETENTION_MS, VIEW_SEEN_REFRESH_MS, VIEW_STALE_MS, recordView, viewStep } from "./lib/sessionViews";

const TOKEN = "viewed-test-token";
const T0 = 1_800_000_000_000;

afterEach(() => setSystemTime());

async function seed() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Me" } as any);
    const other = await ctx.db.insert("users", { name: "Other" } as any);
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 } as any);
    const conv = (user: Id<"users">, short_id: string, is_private = false) =>
      ctx.db.insert("conversations", {
        user_id: user, short_id, project_path: "/Users/me/src/app", agent_type: "claude_code", is_private,
        session_id: short_id, started_at: 1, updated_at: 1, message_count: 0, status: "active",
      } as any);
    return {
      me, other,
      a: await conv(me, "jx7aaaa"),
      b: await conv(me, "jx7bbbb"),
      othersPrivate: await conv(other, "jx7priv", true),
    };
  });
  const as = (user: Id<"users">) => t.withIdentity({ subject: `${user}|session` });
  return { t, ...ids, me: as(ids.me), otherUser: as(ids.other), meId: ids.me, otherId: ids.other };
}

const at = (ms: number) => setSystemTime(new Date(ms));
const desk = (view: Id<"conversations"> | undefined, focused = true, client = "win-1", over: { idle_ms?: number; visible?: boolean } = {}) =>
  ({ focused, idle_ms: 0, viewing_conversation_id: view, client_id: client, surface: "desktop", ...over });

async function rows(t: ReturnType<typeof convexTest>) {
  const all = await t.run((ctx) => ctx.db.query("session_views").collect());
  return all
    .sort((x, y) => x.since - y.since)
    .map((r) => ({ client: r.client_id, surface: r.surface, conv: r.conversation_id, since: r.since, seen: r.seen_at, until: r.until, by: r.closed_by }));
}

describe("viewStep", () => {
  const open = (seen: number, since = T0) => ({ conversation_id: "a" as Id<"conversations">, since, seen_at: seen, until: undefined });
  const sees = (viewing: string | null, over: Partial<{ focused: boolean; hidden: boolean; lastInputAt: number; endedAt: number }> = {}) =>
    ({ viewing: viewing as Id<"conversations"> | null, focused: true, hidden: false, ...over });

  test("the same view writes nothing until seen_at is due a refresh", () => {
    expect(viewStep(open(T0), sees("a"), T0 + 1000)).toEqual({});
    expect(viewStep(open(T0), sees("a"), T0 + VIEW_SEEN_REFRESH_MS)).toEqual({ refresh: true });
  });
  test("each way a view ends is named", () => {
    const t = T0 + 5_000;
    expect(viewStep(open(T0), sees("b"), t)).toEqual({ close: { until: t, by: "change" }, open: "b" });
    expect(viewStep(open(T0), sees(null), t)).toEqual({ close: { until: t, by: "change" } });
    expect(viewStep(open(T0), sees("a", { focused: false }), t)).toEqual({ close: { until: t, by: "blur" } });
    expect(viewStep(open(T0), sees("a", { focused: false, hidden: true }), t)).toEqual({ close: { until: t, by: "hidden" } });
  });
  test("a stale row closes at its last confirmation, even when the view is unchanged", () => {
    expect(viewStep(open(T0), sees("a"), T0 + VIEW_STALE_MS)).toEqual({ close: { until: T0, by: "stale" }, open: "a" });
    expect(viewStep(open(T0), sees(null), T0 + VIEW_STALE_MS)).toEqual({ close: { until: T0, by: "stale" } });
  });
  test("no input for the idle threshold closes the row at the last input, never before it opened", () => {
    const t = T0 + VIEW_IDLE_MS + 60_000;
    expect(viewStep(open(t - 1000, T0), sees("a", { lastInputAt: T0 + 60_000 }), t)).toEqual({ close: { until: T0 + 60_000, by: "idle" } });
    expect(viewStep(open(t - 1000, T0), sees("a", { lastInputAt: T0 - 60_000 }), t)).toEqual({ close: { until: T0, by: "idle" } });
    // Idle outranks a blur that arrives after the person had already gone.
    expect(viewStep(open(t - 1000, T0), sees("a", { focused: false, lastInputAt: T0 + 60_000 }), t).close?.by).toBe("idle");
    // Idle with nothing open opens nothing.
    expect(viewStep(null, sees("a", { lastInputAt: T0 }), t)).toEqual({});
  });
  test("a close at the client's own time is kept between the row's start and now", () => {
    const t = T0 + 60_000;
    expect(viewStep(open(T0 + 50_000), sees(null, { hidden: true, endedAt: T0 + 20_000 }), t).close).toEqual({ until: T0 + 20_000, by: "hidden" });
    expect(viewStep(open(T0 + 50_000), sees(null, { hidden: true, endedAt: T0 - 5_000 }), t).close).toEqual({ until: T0, by: "hidden" });
    expect(viewStep(open(T0 + 50_000), sees(null, { hidden: true, endedAt: t + 90_000 }), t).close).toEqual({ until: t, by: "hidden" });
  });
  test("nothing open and nothing viewed writes nothing", () => {
    expect(viewStep(null, sees(null), T0)).toEqual({});
  });
});

describe("reportPresence writes the window's view log", () => {
  test("a change of view closes the old row and opens one; focus loss closes it", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a));
    at(T0 + 5_000);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a));
    at(T0 + 10_000);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.b));
    at(T0 + 20_000);
    // Blurred: the report still names b (the roster keeps it for a while), but
    // an unfocused window is not viewing.
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.b, false));
    expect(await rows(s.t)).toEqual([
      { client: "win-1", surface: "desktop", conv: s.a, since: T0, seen: T0, until: T0 + 10_000, by: "change" },
      { client: "win-1", surface: "desktop", conv: s.b, since: T0 + 10_000, seen: T0 + 10_000, until: T0 + 20_000, by: "blur" },
    ]);
    // The roster's own fields are untouched by the log: b is still the viewed id.
    const presence = await s.t.run((ctx) => ctx.db.query("user_presence").first());
    expect(presence?.viewing_conversation_id).toBe(s.b);
  });

  test("a heartbeat on the same view refreshes seen_at, at most every refresh interval", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a));
    at(T0 + 10_000);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a));
    expect((await rows(s.t))[0].seen).toBe(T0);
    at(T0 + 30_000);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a));
    expect(await rows(s.t)).toEqual([{ client: "win-1", surface: "desktop", conv: s.a, since: T0, seen: T0 + 30_000, until: undefined, by: undefined }]);
  });

  test("a client back after going quiet closes its old row at the last confirmation", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a));
    at(T0 + VIEW_STALE_MS + 60_000);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a));
    expect(await rows(s.t)).toEqual([
      { client: "win-1", surface: "desktop", conv: s.a, since: T0, seen: T0, until: T0, by: "stale" },
      { client: "win-1", surface: "desktop", conv: s.a, since: T0 + VIEW_STALE_MS + 60_000, seen: T0 + VIEW_STALE_MS + 60_000, until: undefined, by: undefined },
    ]);
  });

  test("each window keeps its own row: an unfocused window does not close the focused one", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a, true, "win-1"));
    at(T0 + 1_000);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.b, false, "win-2"));
    expect(await rows(s.t)).toEqual([{ client: "win-1", surface: "desktop", conv: s.a, since: T0, seen: T0, until: undefined, by: undefined }]);
  });

  test("a session the reporter cannot open is logged as nothing open", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a));
    at(T0 + 1_000);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.othersPrivate));
    expect(await rows(s.t)).toEqual([{ client: "win-1", surface: "desktop", conv: s.a, since: T0, seen: T0, until: T0 + 1_000, by: "change" }]);
  });

  test("a tab going hidden closes its row as hidden", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a));
    at(T0 + 7_000);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a, false, "win-1", { visible: false }));
    expect((await rows(s.t)).map((r) => [r.until, r.by])).toEqual([[T0 + 7_000, "hidden"]]);
  });

  test("twenty minutes without input closes the row at the last input; input opens a new row on the same session", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a));
    // Heartbeats keep coming from the focused window while nobody touches it.
    const lastInput = T0 + 60_000;
    for (let t = T0 + 30_000; t < lastInput + VIEW_IDLE_MS; t += 30_000) {
      at(t);
      await s.me.mutation(api.pushRouter.reportPresence, desk(s.a, true, "win-1", { idle_ms: Math.max(0, t - lastInput) }));
    }
    at(lastInput + VIEW_IDLE_MS + 10_000);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a, true, "win-1", { idle_ms: VIEW_IDLE_MS + 10_000 }));
    // Still idle: nothing new opens.
    at(lastInput + VIEW_IDLE_MS + 40_000);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a, true, "win-1", { idle_ms: VIEW_IDLE_MS + 40_000 }));
    const back = lastInput + VIEW_IDLE_MS + 70_000;
    at(back);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a, true, "win-1", { idle_ms: 0 }));
    expect((await rows(s.t)).map((r) => [r.conv, r.since, r.until, r.by])).toEqual([
      [s.a, T0, lastInput, "idle"],
      [s.a, back, undefined, undefined],
    ]);
  });

  test("a report that would open no row reads no conversation", async () => {
    const s = await seed();
    at(T0);
    const reads = await s.t.run(async (ctx) => {
      const gets: unknown[] = [];
      const spy = { db: { query: (t: any) => ctx.db.query(t), get: (id: any) => { gets.push(id); return ctx.db.get(id); }, patch: ctx.db.patch.bind(ctx.db), insert: ctx.db.insert.bind(ctx.db) } };
      const client = { surface: "desktop", clientId: "win-1" };
      // An unfocused window, a hidden one and an idle one with a session open.
      await recordView(spy, s.meId, client, { viewing: s.a, focused: false, hidden: false, lastInputAt: T0 }, T0);
      await recordView(spy, s.meId, client, { viewing: s.a, focused: false, hidden: true, lastInputAt: T0 }, T0);
      await recordView(spy, s.meId, client, { viewing: s.a, focused: true, hidden: false, lastInputAt: T0 - VIEW_IDLE_MS }, T0);
      const before = gets.length;
      // A focused one opens a row, and is checked.
      await recordView(spy, s.meId, client, { viewing: s.a, focused: true, hidden: false, lastInputAt: T0 }, T0);
      return { before, after: gets.length };
    });
    expect(reads).toEqual({ before: 0, after: 1 });
    expect((await rows(s.t)).map((r) => r.conv)).toEqual([s.a]);
  });

  test("an older client that names no window writes no log", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.pushRouter.reportPresence, { focused: true, idle_ms: 0, viewing_conversation_id: s.a });
    expect(await rows(s.t)).toEqual([]);
  });
});

describe("reportView (the phone app)", () => {
  test("opens on a session screen, closes on leaving it, and never touches desktop presence", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.sessionViews.reportView, { client_id: "phone-1", surface: "ios", viewing_conversation_id: s.a });
    at(T0 + 40_000);
    await s.me.mutation(api.sessionViews.reportView, { client_id: "phone-1", surface: "ios" });
    expect(await rows(s.t)).toEqual([{ client: "phone-1", surface: "ios", conv: s.a, since: T0, seen: T0, until: T0 + 40_000, by: "change" }]);
    expect(await s.t.run((ctx) => ctx.db.query("user_presence").collect())).toEqual([]);
  });

  test("twenty minutes without a touch closes the row at the last touch", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.sessionViews.reportView, { client_id: "phone-1", surface: "ios", viewing_conversation_id: s.a, idle_ms: 0 });
    // Last touch at T0+5s; the phone beats every 30s with nobody touching it.
    const t = T0 + VIEW_IDLE_MS + 30_000;
    for (let b = T0 + 30_000; b < t; b += 30_000) {
      at(b);
      await s.me.mutation(api.sessionViews.reportView, { client_id: "phone-1", surface: "ios", viewing_conversation_id: s.a, idle_ms: Math.max(0, b - T0 - 5_000) });
    }
    at(t);
    await s.me.mutation(api.sessionViews.reportView, { client_id: "phone-1", surface: "ios", viewing_conversation_id: s.a, idle_ms: VIEW_IDLE_MS + 25_000 });
    // A touch, and the next beat opens a new row on the same session.
    at(t + 30_000);
    await s.me.mutation(api.sessionViews.reportView, { client_id: "phone-1", surface: "ios", viewing_conversation_id: s.a, idle_ms: 2_000 });
    expect((await rows(s.t)).map((r) => [r.since, r.until, r.by])).toEqual([
      [T0, T0 + 5_000, "idle"],
      [t + 30_000, undefined, undefined],
    ]);
  });

  test("a background report delivered on resume ends the row when the app left", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.sessionViews.reportView, { client_id: "phone-1", surface: "ios", viewing_conversation_id: s.a, idle_ms: 0 });
    // Backgrounded at T0+40s; iOS delivered the report 100s later.
    at(T0 + 140_000);
    await s.me.mutation(api.sessionViews.reportView, { client_id: "phone-1", surface: "ios", hidden: true, ended_at: T0 + 40_000 });
    expect((await rows(s.t)).map((r) => [r.until, r.by])).toEqual([[T0 + 40_000, "hidden"]]);
  });

  test("the app going to the background closes the row as hidden", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.sessionViews.reportView, { client_id: "phone-1", surface: "ios", viewing_conversation_id: s.a });
    at(T0 + 9_000);
    await s.me.mutation(api.sessionViews.reportView, { client_id: "phone-1", surface: "ios", hidden: true });
    expect((await rows(s.t)).map((r) => [r.until, r.by])).toEqual([[T0 + 9_000, "hidden"]]);
  });
});

describe("viewedSince (cast viewed)", () => {
  async function seedViews() {
    const s = await seed();
    await s.t.run(async (ctx) => {
      const row = (user: Id<"users">, conv: Id<"conversations">, since: number, until?: number, closed_by?: "change" | "idle") =>
        ctx.db.insert("session_views", { user_id: user, surface: "web", client_id: "c", conversation_id: conv, since, seen_at: since, ...(until ? { until, closed_by } : {}) });
      await row(s.meId, s.a, T0 - 10_000, T0 - 5_000, "change");
      await row(s.meId, s.a, T0 + 1_000, T0 + 2_000, "change");
      await row(s.otherId, s.othersPrivate, T0 + 1_500, T0 + 2_500, "change");
      await row(s.meId, s.b, T0 + 3_000, T0 + 4_000, "idle");
      // Still open, and fresh.
      await row(s.meId, s.a, T0 + 5_000);
    });
    return s;
  }

  test("the caller's own views since a time, oldest first, with ids and no titles", async () => {
    const s = await seedViews();
    at(T0 + 6_000);
    const page = await s.t.query(api.sessionViews.viewedSince, { api_token: TOKEN, since: T0 });
    expect(page).toEqual({
      views: [
        { at: T0 + 1_000, until: T0 + 2_000, closed_by: "change", session: "jx7aaaa", conversation_id: String(s.a), surface: "web" },
        { at: T0 + 3_000, until: T0 + 4_000, closed_by: "idle", session: "jx7bbbb", conversation_id: String(s.b), surface: "web" },
        { at: T0 + 5_000, until: null, closed_by: null, session: "jx7aaaa", conversation_id: String(s.a), surface: "web" },
      ],
      next: null,
    });
  });

  test("an open row whose client went quiet reads as ending at its last confirmation", async () => {
    const s = await seedViews();
    at(T0 + 5_000 + VIEW_STALE_MS);
    const page = await s.t.query(api.sessionViews.viewedSince, { api_token: TOKEN, since: T0 + 5_000 });
    expect(page.views.map((v) => [v.until, v.closed_by])).toEqual([[T0 + 5_000, "stale"]]);
  });

  test("pages walk the window with the cursor each page returns", async () => {
    const s = await seedViews();
    at(T0 + 6_000);
    const first = await s.t.query(api.sessionViews.viewedSince, { api_token: TOKEN, since: T0, limit: 2 });
    expect(first.views.map((v) => v.at)).toEqual([T0 + 1_000, T0 + 3_000]);
    expect(first.next).not.toBeNull();
    const second = await s.t.query(api.sessionViews.viewedSince, { api_token: TOKEN, since: T0, limit: 2, cursor: first.next! });
    expect(second.views.map((v) => v.at)).toEqual([T0 + 5_000]);
    expect(second.next).toBeNull();
  });

  test("a bad token is refused", async () => {
    const s = await seedViews();
    await expect(s.t.query(api.sessionViews.viewedSince, { api_token: "nope", since: 0 })).rejects.toThrow(/Unauthorized/);
  });
});

describe("sweeps", () => {
  test("closeStale closes quiet open rows at their last confirmation and leaves fresh ones open", async () => {
    const s = await seed();
    at(T0);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.a, true, "win-1"));
    at(T0 + VIEW_STALE_MS);
    await s.me.mutation(api.pushRouter.reportPresence, desk(s.b, true, "win-2"));
    await s.t.mutation(internal.sessionViews.closeStale, {});
    expect((await rows(s.t)).map((r) => [r.client, r.until, r.by])).toEqual([["win-1", T0, "stale"], ["win-2", undefined, undefined]]);
  });

  test("prune deletes rows older than the retention window", async () => {
    const s = await seed();
    at(T0);
    await s.t.run(async (ctx) => {
      for (const since of [T0 - VIEW_RETENTION_MS - 1, T0 - VIEW_RETENTION_MS + 60_000]) {
        await ctx.db.insert("session_views", { user_id: s.meId, surface: "web", client_id: "c", conversation_id: s.a, since, seen_at: since, until: since + 1 });
      }
    });
    expect(await s.t.run((ctx) => pruneOldViews(ctx as any, false))).toBe(1);
    expect((await rows(s.t)).map((r) => r.since)).toEqual([T0 - VIEW_RETENTION_MS + 60_000]);
  });
});
