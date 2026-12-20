// How status writes ask for a Lock Screen refresh, and how the asks coalesce
// on the phone row every status transaction reads.
import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { performLiveActivityRefresh, requestRefresh } from "./liveActivity";
import { LIVE_ACTIVITY_URGENT_COALESCE_MS, coalesceLiveActivityRefresh, scheduleLiveActivityRefresh } from "./lib/liveActivityRefresh";
import { LIVE_ACTIVITY_PUSH_INTERVAL_MS } from "@codecast/shared/contracts";
import { NOW, createCtx, freezeTime, pushes, restoreClockAndRelayEnvAfterEach, sweeps, world } from "./liveActivity.testkit";

restoreClockAndRelayEnvAfterEach();

describe("scheduleLiveActivityRefresh", () => {
  test("status writers read the shared phone row but never write it", async () => {
    freezeTime(NOW);
    const w = world();
    const ctx = { scheduler: w.ctx.scheduler, db: { ...w.ctx.db, patch: () => { throw new Error("phone row written inside status transaction"); } } };
    await scheduleLiveActivityRefresh(ctx, "u1" as any, { urgent: true });
    expect(w.scheduled).toHaveLength(1);
    expect(w.scheduled[0]).toMatchObject({ delay: 0, args: { user_id: "u1", urgent: true } });
    expect(getFunctionName(w.scheduled[0].fn as any)).toBe("liveActivity:requestRefresh");
  });

  test("a status write schedules nothing when no refresh could follow", async () => {
    freezeTime(NOW);
    for (const row of [null, { push_to_start_token: undefined }, { refresh_due_at: NOW - 1 }]) {
      const w = world({ row });
      await scheduleLiveActivityRefresh(w.ctx, "u1" as any, { urgent: true });
      expect(w.scheduled).toHaveLength(0);
    }
  });

  test("under the relay, a sandbox phone is never armed, so status writes cost its row nothing", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = "relay-token";
    freezeTime(NOW);
    const w = world({ row: { environment: "sandbox" } });
    let writes = 0;
    const patch = w.ctx.db.patch;
    w.ctx.db.patch = async (id: string, v: any) => { if (String(id).startsWith("la")) writes++; return patch(id, v); };
    for (let i = 0; i < 20; i++) {
      freezeTime(NOW + i * 100);
      await scheduleLiveActivityRefresh({ db: { ...w.ctx.db }, scheduler: w.ctx.scheduler }, "u1" as any, { urgent: true });
    }
    expect(w.scheduled).toHaveLength(0);
    expect(await coalesceLiveActivityRefresh(w.ctx, "u1" as any, { urgent: true })).toBe(false);
    expect(await coalesceLiveActivityRefresh(w.ctx, "u1" as any, { delayMs: 30_000 })).toBe(false);
    expect(writes).toBe(0);
    // A production phone under the same relay is still armed.
    const prod = world({ row: { environment: "production" } });
    await scheduleLiveActivityRefresh(prod.ctx, "u1" as any, { urgent: true });
    expect(prod.scheduled).toHaveLength(1);
  });

  test("a burst of status writes coalesces into one request, one refresh and one push", async () => {
    freezeTime(NOW);
    const w = world();
    // One heartbeat batch moving many of the user's sessions at once.
    for (let i = 0; i < 5; i++) await scheduleLiveActivityRefresh(w.ctx, "u1" as any, { urgent: true });
    expect(w.scheduled).toHaveLength(1);
    // Then separate transactions, each before and after the refresh is armed.
    await (requestRefresh as any)._handler(w.ctx, w.scheduled.splice(0)[0].args);
    for (let i = 0; i < 20; i++) {
      freezeTime(NOW + 1 + i);
      await scheduleLiveActivityRefresh({ db: { ...w.ctx.db }, scheduler: w.ctx.scheduler }, "u1" as any, { urgent: true });
    }
    expect(sweeps(w)).toHaveLength(1);
    expect(w.scheduled).toHaveLength(1);
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any, sweeps(w)[0].args.due)).toEqual({ action: "start" });
    expect(pushes(w)).toHaveLength(1);
  });
});

describe("coalesceLiveActivityRefresh", () => {
  test("an overdue pending refresh keeps its place when another status arrives", async () => {
    freezeTime(NOW);
    const w = world({ row: { refresh_due_at: NOW - 1 } });
    expect(await coalesceLiveActivityRefresh(w.ctx, "u1" as any, { urgent: true })).toBe(false);
    expect(w.tables.live_activities[0].refresh_due_at).toBe(NOW - 1);
    expect(w.scheduled).toHaveLength(0);
  });

  test("no row, or a row with nothing to address, schedules nothing", async () => {
    freezeTime(NOW);
    const none = world({ row: null });
    expect(await coalesceLiveActivityRefresh(none.ctx, "u1" as any, { urgent: true })).toBe(false);
    const bare = world({ row: { push_to_start_token: undefined } });
    expect(await coalesceLiveActivityRefresh(bare.ctx, "u1" as any, { urgent: true })).toBe(false);
    expect(bare.scheduled).toHaveLength(0);
  });
  test("urgent fires after the coalescing window and stamps the row; a routine ask yields to it", async () => {
    freezeTime(NOW);
    const w = world();
    expect(await coalesceLiveActivityRefresh(w.ctx, "u1" as any, { urgent: true })).toBe(true);
    expect(w.scheduled[0]).toMatchObject({ delay: LIVE_ACTIVITY_URGENT_COALESCE_MS, args: { user_id: "u1", due: NOW + LIVE_ACTIVITY_URGENT_COALESCE_MS } });
    expect(w.tables.live_activities[0].refresh_due_at).toBe(NOW + LIVE_ACTIVITY_URGENT_COALESCE_MS);
    expect(await coalesceLiveActivityRefresh(w.ctx, "u1" as any, {})).toBe(false);
    expect(w.scheduled).toHaveLength(1);
  });
  test("an urgent ask supersedes a routine one already pending", async () => {
    freezeTime(NOW);
    const w = world({ row: { activity_id: "act1", activity_token: "t", refresh_due_at: NOW + 40_000 } });
    expect(await coalesceLiveActivityRefresh(w.ctx, "u1" as any, { urgent: true })).toBe(true);
    expect(w.tables.live_activities[0].refresh_due_at).toBe(NOW + LIVE_ACTIVITY_URGENT_COALESCE_MS);
  });
  test("inside a relay hold, an urgent ask runs an early look and leaves the pending fire alone", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = "relay-token";
    freezeTime(NOW);
    const ready = NOW - 1_000 + LIVE_ACTIVITY_PUSH_INTERVAL_MS;
    const bound = { environment: "production", activity_id: "act1", activity_token: "t", last_push_at: NOW - 1_000, refresh_due_at: ready };
    const w = world({ row: bound });
    expect(await coalesceLiveActivityRefresh(w.ctx, "u1" as any, { urgent: true })).toBe(true);
    expect(w.tables.live_activities[0].refresh_due_at).toBe(ready);
    expect(w.scheduled).toHaveLength(1);
    expect(w.scheduled[0]).toMatchObject({ delay: 0, args: { user_id: "u1" } });
    expect(w.scheduled[0].args.due).toBeUndefined();
    // A refused send's retry time holds it the same way, bound or not.
    const held = world({ row: { environment: "production", retry_after_at: NOW + 30_000, refresh_due_at: NOW + 30_000 } });
    expect(await coalesceLiveActivityRefresh(held.ctx, "u1" as any, { urgent: true })).toBe(true);
    expect(held.tables.live_activities[0].refresh_due_at).toBe(NOW + 30_000);
    // Past the interval it owns the next fire.
    const due = world({ row: { ...bound, last_push_at: NOW - LIVE_ACTIVITY_PUSH_INTERVAL_MS } });
    expect(await coalesceLiveActivityRefresh(due.ctx, "u1" as any, { urgent: true })).toBe(true);
    expect(due.tables.live_activities[0].refresh_due_at).toBe(NOW + LIVE_ACTIVITY_URGENT_COALESCE_MS);
  });
  test("inside a relay hold, the last session going quiet still ends the strip at once", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = "relay-token";
    freezeTime(NOW);
    const ready = NOW - 1_000 + LIVE_ACTIVITY_PUSH_INTERVAL_MS;
    const w = world({ row: { environment: "production", activity_id: "act1", activity_token: "act-token", last_state_key: "S0", last_status_key: "conv1:working|0", last_push_at: NOW - 1_000, refresh_due_at: ready } });
    await w.ctx.db.patch("conv1", { inbox_killed_at: NOW });
    await scheduleLiveActivityRefresh({ db: { ...w.ctx.db }, scheduler: w.ctx.scheduler }, "u1" as any, { urgent: true });
    await (requestRefresh as any)._handler(w.ctx, w.scheduled.splice(0)[0].args);
    const look = w.scheduled.splice(0)[0];
    expect(getFunctionName(look.fn as any)).toBe("liveActivity:refresh");
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any, look.args.due)).toEqual({ action: "end" });
    expect(pushes(w)).toHaveLength(1);
    expect(pushes(w)[0]).toMatchObject({ delay: 0, args: { event: "end", activity_id: "act1" } });
  });
  test("under the relay, a storm of status changes writes the phone row about once per push", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = "relay-token";
    // Titles reach the strip, so every change below moves the picture.
    process.env.PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT = "1";
    freezeTime(NOW);
    const w = world({ row: { environment: "production", activity_id: "act1", activity_token: "act-token", last_state_key: "S0", last_status_key: "conv1:idle|0", last_push_at: NOW - 1_000 } });
    let writes = 0;
    const patch = w.ctx.db.patch;
    w.ctx.db.patch = async (id: string, v: any) => { if (String(id).startsWith("la")) writes++; return patch(id, v); };
    let pushed = 0;
    // A status change every 100ms for 60s, each tick first running what the
    // scheduler has made due, as Convex would.
    for (let t = 0; t < 60_000; t += 100) {
      freezeTime(NOW + t);
      for (const job of w.scheduled.splice(0)) {
        const name = getFunctionName(job.fn as any);
        if (name === "liveActivity:requestRefresh") await (requestRefresh as any)._handler(w.ctx, job.args);
        else if (name === "liveActivity:refresh" && (job.args.due === undefined || NOW + t >= job.args.due)) await performLiveActivityRefresh(w.ctx, "u1" as any, job.args.due);
        else if (job.args.event) pushed++;
        else w.scheduled.push(job);
      }
      // The picture moves on every change, so every push slot has something to send.
      await w.ctx.db.patch("conv1", { title: `step ${t}` });
      await scheduleLiveActivityRefresh({ db: { ...w.ctx.db }, scheduler: w.ctx.scheduler }, "u1" as any, { urgent: true });
    }
    // Firing on every change rewrote the row about 900 times here. Each push
    // slot costs a request, a refresh and its re-armed sweep.
    expect(pushed).toBeGreaterThanOrEqual(3);
    expect(writes).toBeLessThanOrEqual(4 * (pushed + 1));
  });
  test("a daemon reporting many sessions at once writes an unbound phone's row about twice a second, not twice a report", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = "relay-token";
    freezeTime(NOW);
    // No strip yet and the person at a desktop: every refresh decides to wait
    // a sweep, and an urgent ask supersedes a sweep.
    const presence = [{ _id: "p1", user_id: "u1", surface: "desktop", focused: true, last_seen: NOW - 1_000, last_input_at: NOW - 500 }];
    const w = world({ row: { environment: "production" }, presence });
    let writes = 0;
    const patch = w.ctx.db.patch;
    w.ctx.db.patch = async (id: string, v: any) => { if (String(id).startsWith("la")) writes++; return patch(id, v); };
    // A status report every 10ms for 3s, each tick first running what the
    // scheduler has made due, as Convex would.
    for (let t = 0; t < 3_000; t += 10) {
      freezeTime(NOW + t);
      for (const job of w.scheduled.splice(0)) {
        const name = getFunctionName(job.fn as any);
        if (name === "liveActivity:requestRefresh") await (requestRefresh as any)._handler(w.ctx, job.args);
        else if (name === "liveActivity:refresh" && (job.args.due === undefined || NOW + t >= job.args.due)) await performLiveActivityRefresh(w.ctx, "u1" as any, job.args.due);
        else if (!job.args.event) w.scheduled.push(job);
      }
      await scheduleLiveActivityRefresh({ db: { ...w.ctx.db }, scheduler: w.ctx.scheduler }, "u1" as any, { urgent: true });
    }
    expect(pushes(w)).toHaveLength(0);
    // Firing at once wrote the row 2 times per report here (600).
    expect(writes).toBeLessThanOrEqual(8);
  });
});
