// Review item 2: a session on a machine that went offline mid-turn is busy until that machine reports again. A stale heartbeat
// whose last status was working, active or permission_blocked is never expired, killed or deleted.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { agentIsRunning, deleteTemporarySessionRows } from "./lib/temporarySessions";
import { HOUR, convOf, live, phase, row, rowOf, setup, sweep, temporary, due } from "./temporarySessions.testkit";

const kills = (w: any) => w.t.run(async (ctx: any) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === "kill_session"));

describe("item 2: a stale heartbeat in a working status", () => {
  for (const status of ["working", "permission_blocked", "thinking"]) {
    test(`a two-hour-old ${status} heartbeat is neither expired nor killed, and a Delete now leaves it alone`, async () => {
      const w = await setup();
      const conv = await temporary(w, 3 * HOUR);
      await live(w, conv, status, 2 * HOUR);
      await sweep(w.t);
      expect(await phase(w.t, conv)).toBe("active");
      expect((await convOf(w.t, conv)).temporary_expired_at).toBeUndefined();
      expect(await kills(w)).toHaveLength(0);
      const r = await w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: conv });
      expect(r.status).toBe("busy");
      expect(await kills(w)).toHaveLength(0);
    });
  }

  test("a session already expired is not hard-deleted once its machine reports a working status, however stale", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("expired");
    await live(w, conv, "working", 2 * HOUR);
    await due(w.t);
    await sweep(w.t);
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await phase(w.t, conv)).toBe("expired");
  });

  test("the same check runs right before the conversation row goes: a machine that reports once the delete has begun stops it", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await sweep(w.t);
    await due(w.t);
    // The check ended clean and the row is "deleting"; then the machine reports a working turn.
    await w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("temporary_sessions").first())._id, { phase: "deleting" }));
    await live(w, conv, "working", 2 * HOUR);
    const out = await w.t.run(async (ctx: any) => deleteTemporarySessionRows(ctx, await ctx.db.query("temporary_sessions").first(), { left: 1000 }));
    expect(out).toBe("busy");
    expect(await convOf(w.t, conv)).not.toBeNull();
    expect(await phase(w.t, conv)).toBe("deleting");
  });

  test("a stale heartbeat in a parked status (idle) or a decayed waiting one does not hold the session", async () => {
    const w = await setup();
    const idle = await temporary(w, 3 * HOUR);
    await live(w, idle, "idle", 2 * HOUR);
    const waiting = await temporary(w, 3 * HOUR);
    await live(w, waiting, "waiting", 2 * HOUR);
    await sweep(w.t);
    expect(await phase(w.t, idle)).toBe("expired");
    expect(await phase(w.t, waiting)).toBe("expired");
  });
});

describe("item 2: every machine of the person is read, not the first", () => {
  test("a session held by the second machine is busy", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR);
    await w.t.run(async (ctx: any) => {
      await row(ctx, "cast_machines", { user_id: w.me, held_conversation_ids: [] });
      await row(ctx, "cast_machines", { user_id: w.me, held_conversation_ids: [conv] });
    });
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
    expect(await w.t.run(async (ctx: any) => agentIsRunning(ctx, await ctx.db.get(conv), Date.now()))).toBe(true);
    expect((await rowOf(w.t, conv))?.phase).toBe("active");
  });
});
