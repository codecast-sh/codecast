// Before merge. The wait a woken machine gets spans more than two sweeps, so a sweep in between has to see it beating, and
// binding a managed session to a conversation keeps the session id it leaves for the tombstones.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { RETURN_WAIT_MS, TEMPORARY_SWEEP_MS } from "./lib/temporaryHold";
import { HOUR, convOf, live, phase, row, rowOf, setup, sweep, temporary, type World } from "./temporarySessions.testkit";

const setBackAt = (w: World, conv: any, at: number) =>
  w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("temporary_sessions").withIndex("by_conversation", (q: any) => q.eq("conversation_id", conv)).first())._id, { device_back_at: at }));
const token = async (w: World) => {
  const t = "8".repeat(64);
  await w.t.run(async (ctx: any) => ctx.db.insert("api_tokens", { user_id: w.me, token_hash: await hashToken(t), name: "cli", created_at: 1, last_used_at: 1 }));
  return t;
};

describe("the wait a woken machine gets", () => {
  test("is longer than two sweep intervals, and the sweep runs at the interval the wait assumes", () => {
    expect(RETURN_WAIT_MS).toBeGreaterThan(2 * TEMPORARY_SWEEP_MS);
    const crons = fs.readFileSync(path.join(import.meta.dir, "crons.ts"), "utf8");
    const line = crons.split("\n").find((l) => l.includes('"temporary session sweep"'));
    expect(line).toContain(`{ minutes: ${TEMPORARY_SWEEP_MS / 60_000} }`);
  });

  test("a device first seen back two sweeps ago still holds a silent mid-turn row", async () => {
    const w = await setup();
    const conv = await temporary(w, 3 * HOUR, { owner_device_id: "laptop" });
    await live(w, conv, "working", 2 * HOUR);
    await w.t.run((ctx: any) => row(ctx, "devices", { user_id: w.me, device_id: "laptop", last_seen: Date.now() - 1000 }));
    await setBackAt(w, conv, Date.now() - 2 * TEMPORARY_SWEEP_MS);
    await sweep(w.t);
    expect(await phase(w.t, conv)).toBe("active");
  });
});

describe("binding a managed session to a conversation", () => {
  test("stub, then A, then B through updateSessionConversation: A is kept for the tombstones", async () => {
    const w = await setup();
    const t = await token(w);
    const conv = await temporary(w, 3 * HOUR, { session_id: "stub-3" });
    await w.t.mutation(api.conversations.updateSessionId, { api_token: t, conversation_id: conv, session_id: "real-e" } as any);
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { session_id: "real-f", user_id: w.me, pid: 1, started_at: 1, last_heartbeat: Date.now(), agent_status: "idle" }));
    await w.t.mutation(api.managedSessions.updateSessionConversation, { api_token: t, session_id: "real-f", conversation_id: conv } as any);
    expect((await convOf(w.t, conv)).session_id).toBe("real-f");
    expect((await rowOf(w.t, conv)).earlier_session_ids).toEqual(["real-e"]);
  });
});
