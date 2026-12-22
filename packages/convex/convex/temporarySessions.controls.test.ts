// What the phone and web controls of temporary sessions read and write: the one snapshot the screens draw from (listTemporary), and
// the dispatch side effects the store's actions ride, each through the same mutation the CLI and the sweep use.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { temporaryExpiresAt } from "@codecast/shared/contracts/temporarySessions";
import { makePermanent } from "./lib/accessKeys";
import { HOUR, convOf, phase, pressNow, row, rowOf, setup, sweep, temporary } from "./temporarySessions.testkit";

// The press a window sends names what it looked at (lib/temporaryPress): the controls here press a session as it is now.
const dispatch = async (w: Awaited<ReturnType<typeof setup>>, action: string, ...args: unknown[]) =>
  w.as(w.me).mutation(api.dispatch.dispatch, { action, args, ...(action === "deleteTemporaryNow" || action === "markTemporary" ? { result: { press: await pressNow(w, args[0]) } } : {}) } as any);

describe("listTemporary", () => {
  test("lists each phase once: active, expired with what the view shows, and a permanent session's notice until dismissed", async () => {
    const w = await setup();
    const active = await temporary(w, 10 * 60_000);
    const idle = await temporary(w, 3 * HOUR, { title: "Trip ideas", message_count: 7 });
    const traced = await temporary(w, 10 * 60_000);
    await sweep(w.t);
    await w.t.run((ctx: any) => makePermanent(ctx, traced, "task"));

    const rows = await w.as(w.me).query(api.sessionDelete.listTemporary, {});
    const by = (id: string) => rows.find((r: any) => r.conversation_id === id) as any;
    expect(by(active)).toMatchObject({ _id: String(active), phase: "active" });
    expect(by(idle)).toMatchObject({ phase: "expired", title: "Trip ideas", message_count: 7 });
    expect(by(idle).delete_at - by(idle).expired_at).toBe(24 * HOUR);
    expect(by(traced)).toMatchObject({ phase: "permanent", permanent_reason: "task" });
    expect(rows).toHaveLength(3);

    await w.as(w.me).mutation(api.sessionDelete.dismissTemporaryNotice, { conversation_id: traced });
    expect((await w.as(w.me).query(api.sessionDelete.listTemporary, {})).map((r: any) => r.conversation_id)).not.toContain(traced);
  });

  test("150 newer rows of sessions that never were temporary do not hide an older pending notice", async () => {
    const w = await setup();
    const traced = await temporary(w, 10 * 60_000);
    await w.t.run((ctx: any) => makePermanent(ctx, traced, "task"));
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 150; i++) {
        const conv = await row(ctx, "conversations", { user_id: w.me, session_id: `committed-${i}`, updated_at: 1, started_at: 1 });
        await ctx.db.insert("temporary_sessions", { user_id: w.me, conversation_id: conv, session_id: `committed-${i}`, phase: "permanent", created_at: Date.now() + i, permanent_at: Date.now(), permanent_reason: "commit", notice_seen_at: Date.now(), never_temporary: true });
      }
    });
    expect((await w.as(w.me).query(api.sessionDelete.listTemporary, {})).map((r: any) => r.conversation_id)).toEqual([traced]);
  });

  test("a kept session is the revision of its Keep, and another person's session and a signed-out caller get nothing", async () => {
    const w = await setup();
    const kept = await temporary(w, 10 * 60_000);
    await w.as(w.me).mutation(api.sessionDelete.keepTemporary, { conversation_id: kept });
    // A Keep is not a row to draw: it is the revision a Make temporary must name (lib/temporaryPress), as a row of its own phase.
    expect(await w.as(w.me).query(api.sessionDelete.listTemporary, {})).toMatchObject([{ conversation_id: kept, phase: "kept", rev: expect.any(Number) }]);
    const mine = await temporary(w, 10 * 60_000);
    expect(await w.as(w.mate).query(api.sessionDelete.listTemporary, {})).toEqual([]);
    expect(await w.t.query(api.sessionDelete.listTemporary, {})).toEqual([]);
    expect((await w.as(w.me).query(api.sessionDelete.listTemporary, {})).map((r: any) => r.conversation_id).sort()).toEqual([kept, mine].map(String).sort());
  });
});

describe("the idle clock", () => {
  test("a session idle for two hours and marked just now is not expired by a sweep minutes later, and is after the idle limit", async () => {
    const w = await setup();
    const conv = await temporary(w, 2 * HOUR, {}, { markedNow: true });
    const marked = await rowOf(w.t, conv);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
    await w.t.run((ctx: any) => ctx.db.patch(marked._id, { created_at: Date.now() - 5 * 60_000 }));
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
    await w.t.run((ctx: any) => ctx.db.patch(marked._id, { created_at: Date.now() - HOUR - 60_000 }));
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
  });

  test("the sweep and the countdown share one rule: expiry is the later of the last activity and the mark, plus the idle limit", () => {
    expect(temporaryExpiresAt(1000, 500, HOUR)).toBe(1000 + HOUR);
    expect(temporaryExpiresAt(1000, 5000, HOUR)).toBe(5000 + HOUR);
  });
});

describe("the store's dispatch side effects", () => {
  test("mark, keep and dismiss ride the mutations of the same name", async () => {
    const w = await setup();
    const conv = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, agent_type: "claude_code", session_id: "s1", started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", is_private: true }));
    await dispatch(w, "markTemporary", String(conv));
    expect(await phase(w.t, conv)).toBe("active");
    await dispatch(w, "keepTemporary", String(conv));
    expect((await rowOf(w.t, conv)).phase).toBe("permanent");
    expect((await rowOf(w.t, conv)).permanent_reason).toBe("kept");
    await dispatch(w, "dismissTemporaryNotice", String(conv));
  });

  test("Delete now hides the session for a day, and a session whose agent runs answers busy without throwing", async () => {
    const w = await setup();
    const idle = await temporary(w, 10 * 60_000);
    expect(await dispatch(w, "deleteTemporaryNow", String(idle))).toMatchObject({ status: "expired" });
    expect(await phase(w.t, idle)).toBe("expired");
    expect((await convOf(w.t, idle)).temporary_expired_at).toBeGreaterThan(0);

    const busy = await temporary(w, 10 * 60_000);
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { session_id: "b", conversation_id: busy, user_id: w.me, pid: 1, started_at: 1, last_heartbeat: Date.now(), agent_status: "working" }));
    expect(await dispatch(w, "deleteTemporaryNow", String(busy))).toMatchObject({ status: "busy" });
    expect(await phase(w.t, busy)).toBe("active");
  });

  test("Delete now on a session something points at commits makePermanent and answers permanent", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000);
    await w.t.run((ctx: any) => row(ctx, "tasks", { user_id: w.me, team_id: w.team, created_from_conversation: conv }));
    expect(await dispatch(w, "deleteTemporaryNow", String(conv))).toMatchObject({ status: "permanent", reason: "task" });
    expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "task" });
    expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
  });

  test("Delete now on a hosted session that stays busy still commits the stop of its running turn", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { agent_type: "codecast", cloud_placement: "pending" });
    const turn = await w.t.run((ctx: any) => row(ctx, "assistant_turns", { conversation_id: conv, user_id: w.me, status: "running", started_at: Date.now() - 60_000 }));
    expect(await dispatch(w, "deleteTemporaryNow", String(conv))).toMatchObject({ status: "busy" });
    expect((await w.t.run((ctx: any) => ctx.db.get(turn))).status).not.toBe("running");
    expect(await phase(w.t, conv)).toBe("active");
    expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
  });

  test("the idle limit is written through setTemporaryIdle, and a stub id that is no conversation yet writes nothing", async () => {
    const w = await setup();
    await dispatch(w, "setTemporaryIdle", 4 * HOUR);
    expect(await w.as(w.me).query(api.sessionDelete.temporarySettings, {})).toMatchObject({ idle_ms: 4 * HOUR });
    await dispatch(w, "markTemporary", "a-stub-session-id");
    await dispatch(w, "keepTemporary", "a-stub-session-id");
  });
});
