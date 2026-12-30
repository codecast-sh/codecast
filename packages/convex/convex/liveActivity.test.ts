import { describe, expect, test } from "bun:test";
import {
  buildLiveActivityPayload,
  performLiveActivityRefresh,
  resolveLiveActivityPush,
} from "./liveActivity";
import { collectLiveActivitySessions, liveActivitySessionOf } from "./lib/liveActivitySessions";
import {
  LIVE_ACTIVITY_ATTRIBUTES_TYPE,
  LIVE_ACTIVITY_PUSH_INTERVAL_MS,
  LIVE_ACTIVITY_START_GRACE_MS,
  LIVE_ACTIVITY_SWEEP_INTERVAL_MS,
  deriveLiveActivityState,
} from "@codecast/shared/contracts";
import { NOW, freezeTime, pushes, restoreClockAndRelayEnvAfterEach, sweeps, world } from "./liveActivity.testkit";

restoreClockAndRelayEnvAfterEach();

describe("resolveLiveActivityPush", () => {
  const base = {
    now: NOW,
    quiet: false,
    stateKey: "S1",
    statusKey: "conv1:working|0",
    hasStartToken: true,
    activityBound: false,
    startSentAt: null,
    lastPushAt: null,
    lastStateKey: null,
    lastStatusKey: null,
    dismissedStatusKey: null,
    present: false,
  };
  test("something live and nothing running starts", () => {
    expect(resolveLiveActivityPush(base)).toEqual({ action: "start" });
  });
  test("a person at their desktop gets no start (it alerts their phone); the sweep re-checks", () => {
    expect(resolveLiveActivityPush({ ...base, present: true })).toEqual({
      action: "wait",
      at: NOW + LIVE_ACTIVITY_SWEEP_INTERVAL_MS,
    });
  });
  test("presence never holds an update or an end", () => {
    const bound = { ...base, present: true, activityBound: true, lastStateKey: "S0", lastStatusKey: "conv1:waiting|0" };
    expect(resolveLiveActivityPush(bound)).toEqual({ action: "update", urgent: true });
    expect(resolveLiveActivityPush({ ...bound, quiet: true })).toEqual({ action: "end" });
  });
  test("no start token and nothing bound does nothing", () => {
    expect(resolveLiveActivityPush({ ...base, hasStartToken: false })).toEqual({ action: "none" });
  });
  test("a start in flight waits out the grace", () => {
    const at = NOW - 2_000;
    expect(resolveLiveActivityPush({ ...base, startSentAt: at })).toEqual({
      action: "wait",
      at: at + LIVE_ACTIVITY_START_GRACE_MS,
    });
  });
  test("a start whose grace ran out starts again", () => {
    expect(resolveLiveActivityPush({ ...base, startSentAt: NOW - LIVE_ACTIVITY_START_GRACE_MS })).toEqual({
      action: "start",
    });
  });
  test("the picture the person swiped away never restarts by itself", () => {
    expect(resolveLiveActivityPush({ ...base, dismissedStatusKey: base.statusKey })).toEqual({ action: "none" });
    expect(resolveLiveActivityPush({ ...base, dismissedStatusKey: "conv1:waiting|0" })).toEqual({ action: "start" });
  });
  test("bound and unchanged is a no-op", () => {
    expect(resolveLiveActivityPush({ ...base, activityBound: true, lastStateKey: "S1" })).toEqual({ action: "none" });
  });
  test("a routine change inside the interval waits for it", () => {
    const last = NOW - 5_000;
    expect(
      resolveLiveActivityPush({ ...base, activityBound: true, lastStateKey: "S0", lastStatusKey: base.statusKey, lastPushAt: last }),
    ).toEqual({ action: "wait", at: last + LIVE_ACTIVITY_PUSH_INTERVAL_MS });
  });
  test("a routine change past the interval updates at normal priority", () => {
    expect(
      resolveLiveActivityPush({
        ...base,
        activityBound: true,
        lastStateKey: "S0",
        lastStatusKey: base.statusKey,
        lastPushAt: NOW - LIVE_ACTIVITY_PUSH_INTERVAL_MS,
      }),
    ).toEqual({ action: "update", urgent: false });
  });
  test("a status change updates at once, interval or not", () => {
    expect(
      resolveLiveActivityPush({ ...base, activityBound: true, lastStateKey: "S0", lastStatusKey: "conv1:waiting|0", lastPushAt: NOW - 1 }),
    ).toEqual({ action: "update", urgent: true });
  });
  test("a relay coalesces urgent updates but never holds an end", () => {
    const bound = {
      ...base,
      activityBound: true,
      coalesceUrgent: true,
      lastStateKey: "S0",
      lastStatusKey: "conv1:waiting|0",
      lastPushAt: NOW - 1,
    };
    expect(resolveLiveActivityPush(bound)).toEqual({ action: "wait", at: NOW - 1 + LIVE_ACTIVITY_PUSH_INTERVAL_MS });
    expect(resolveLiveActivityPush({ ...bound, now: NOW + LIVE_ACTIVITY_PUSH_INTERVAL_MS })).toEqual({ action: "update", urgent: true });
    expect(resolveLiveActivityPush({ ...bound, quiet: true })).toEqual({ action: "end" });
  });
  test("quiet ends a bound activity and waits on an unbound start", () => {
    expect(resolveLiveActivityPush({ ...base, quiet: true, activityBound: true })).toEqual({ action: "end" });
    expect(resolveLiveActivityPush({ ...base, quiet: true, startSentAt: NOW - 1_000 })).toEqual({
      action: "wait",
      at: NOW - 1_000 + LIVE_ACTIVITY_START_GRACE_MS,
    });
    expect(resolveLiveActivityPush({ ...base, quiet: true })).toEqual({ action: "none" });
  });
});

describe("buildLiveActivityPayload", () => {
  const state = deriveLiveActivityState(
    [{ id: "a", title: "Fix the parser", agent: "claude", status: "waiting", startedAt: NOW - 1000, updatedAt: NOW }],
    NOW,
  );
  test("a start names the attributes type and carries an alert", () => {
    const p: any = buildLiveActivityPayload({ event: "start", content_state: state, urgent: true, now: NOW });
    expect(p.aps.event).toBe("start");
    expect(p.aps["attributes-type"]).toBe(LIVE_ACTIVITY_ATTRIBUTES_TYPE);
    expect(p.aps.attributes).toEqual({});
    expect(p.aps.alert.title).toBe("Fix the parser");
    expect(p.aps["content-state"]).toBe(state);
    expect(p.aps["stale-date"]).toBeGreaterThan(Math.floor(NOW / 1000));
    expect(p.aps["relevance-score"]).toBe(100);
    expect(p.aps.timestamp).toBe(Math.floor(NOW / 1000));
  });
  test("an update carries neither attributes nor alert", () => {
    const p: any = buildLiveActivityPayload({ event: "update", content_state: state, urgent: false, now: NOW });
    expect(p.aps["attributes-type"]).toBeUndefined();
    expect(p.aps.alert).toBeUndefined();
    expect(p.aps["dismissal-date"]).toBeUndefined();
  });
  test("an end names when the strip may leave", () => {
    const p: any = buildLiveActivityPayload({ event: "end", content_state: state, urgent: true, now: NOW });
    expect(p.aps["dismissal-date"]).toBeGreaterThan(Math.floor(NOW / 1000));
  });
  test("an end because the strip was turned off leaves at once", () => {
    const p: any = buildLiveActivityPayload({ event: "end", content_state: state, urgent: true, now: NOW, dismiss_now: true });
    expect(p.aps["dismissal-date"]).toBe(Math.floor(NOW / 1000));
  });
});

describe("liveActivitySessionOf", () => {
  const conv = {
    _id: "conv1",
    _creationTime: NOW - 600_000,
    title: "Fix the parser",
    agent_type: "codex",
    project_path: "/x/codecast",
    subtitle: "parser.ts",
  };
  const verdict = (state: string, over: Rec = {}) => ({
    state,
    agentStatus: "working",
    activity: { isUnresponsive: false },
    awaitingInput: false,
    lastMsg: null,
    ...over,
  });
  test("a working row uses the pinned state's first line as its title", () => {
    const row = liveActivitySessionOf(
      { ...conv, thread_state: "Migrating the sync layer\nStatus: tests green" },
      verdict("working"),
      NOW,
    );
    expect(row).toMatchObject({ title: "Migrating the sync layer", detail: "parser.ts", project: "codecast", agent: "codex", status: "working" });
  });
  test("a blank title falls back to the project", () => {
    expect(liveActivitySessionOf({ ...conv, title: "   " }, verdict("working"), NOW)?.title).toBe("codecast");
  });
  test("a waiting row leads with the question", () => {
    const row = liveActivitySessionOf(
      conv,
      verdict("needs_input", {
        agentStatus: "idle",
        awaitingInput: true,
        lastMsg: {
          role: "assistant",
          tool_calls: [{ name: "AskUserQuestion", input: JSON.stringify({ questions: [{ question: "Ship it to prod?" }] }) }],
        },
      }),
      NOW,
    );
    expect(row?.status).toBe("waiting");
    expect(row?.detail).toContain("Ship it to prod?");
  });
  test("a waiting row whose agent passed on its last wake says what the session waits on, never the pass", () => {
    const passed = verdict("needs_input", { agentStatus: "idle", lastMsg: { role: "assistant", content: "[pass]" } });
    expect(liveActivitySessionOf({ ...conv, idle_summary: "Approve the release" }, passed, NOW)).toMatchObject({ status: "waiting", detail: "Approve the release" });
  });
  test("a dead process reads as failed, with the error when there is one", () => {
    expect(liveActivitySessionOf(conv, verdict("needs_input", { agentStatus: "stopped" }), NOW)).toMatchObject({
      status: "failed",
      detail: "The agent stopped",
    });
    expect(liveActivitySessionOf({ ...conv, session_error: "usage limit" }, verdict("working"), NOW)).toMatchObject({
      status: "failed",
      detail: "usage limit",
    });
  });
  test("parked and blank rows have no place on the strip", () => {
    expect(liveActivitySessionOf(conv, verdict("dormant"), NOW)).toBeNull();
    expect(liveActivitySessionOf(conv, verdict("idle"), NOW)).toBeNull();
  });
});

describe("performLiveActivityRefresh", () => {
  test("no phone registered: nothing happens", async () => {
    freezeTime(NOW);
    const w = world({ row: null });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "none", reason: "no_row" });
    expect(w.scheduled).toHaveLength(0);
  });

  test("a live session and a start token: one start push, then a sweep", async () => {
    freezeTime(NOW);
    const w = world();
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "start" });
    const [push] = pushes(w);
    expect(push.args).toMatchObject({ event: "start", token: "start-token", environment: "sandbox", urgent: true });
    expect(push.args.content_state.headline).toBe("Fix the parser");
    expect(push.args.content_state.sessions[0]).toMatchObject({ id: "conv1", status: "working", project: "codecast" });
    expect(push.args.alert.title).toBe("Fix the parser");
    const row = w.tables.live_activities[0];
    expect(row.start_sent_at).toBe(NOW);
    expect(row.last_status_key).toBe("conv1:working|0");
    expect(sweeps(w)).toHaveLength(1);
    expect(sweeps(w)[0].delay).toBe(LIVE_ACTIVITY_SWEEP_INTERVAL_MS);
  });

  test("the person's own message from an active desktop starts no strip; stepping away does", async () => {
    freezeTime(NOW);
    const presence = [{ _id: "p1", user_id: "u1", surface: "desktop", focused: true, last_seen: NOW - 5_000, last_input_at: NOW - 2_000 }];
    const w = world({ presence });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "wait" });
    expect(pushes(w)).toHaveLength(0);
    expect(w.tables.live_activities[0].refresh_due_at).toBe(NOW + LIVE_ACTIVITY_SWEEP_INTERVAL_MS);

    // Four minutes on, no input: the desktop no longer reads as active.
    const later = NOW + 4 * 60_000;
    freezeTime(later);
    w.tables.managed_sessions[0].last_heartbeat = later - 5_000;
    w.tables.user_presence[0].last_seen = later - 5_000;
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "start" });
    expect(pushes(w)).toHaveLength(1);
  });

  test("before the device reports the id, a second refresh waits instead of starting again", async () => {
    freezeTime(NOW);
    const w = world({ row: { start_sent_at: NOW - 2_000, last_state_key: "old", last_status_key: "conv1:working|0", refresh_due_at: NOW } });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any, NOW)).toEqual({ action: "wait" });
    expect(pushes(w)).toHaveLength(0);
    expect(sweeps(w)[0].delay).toBe(LIVE_ACTIVITY_START_GRACE_MS - 2_000);
  });

  test("a fire whose due stamp moved on stands down", async () => {
    freezeTime(NOW);
    const w = world({ row: { refresh_due_at: NOW + 5 } });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any, NOW)).toEqual({ action: "none", reason: "superseded" });
    expect(w.scheduled).toHaveLength(0);
  });

  test("bound and unchanged pushes nothing but keeps the sweep alive", async () => {
    freezeTime(NOW);
    const w = world();
    await performLiveActivityRefresh(w.ctx, "u1" as any);
    const key = w.tables.live_activities[0].last_state_key;
    // The sweep the first refresh armed is the one that fires next.
    const sweep = sweeps(w)[0].args.due;
    w.scheduled.length = 0;
    await w.ctx.db.patch("la1", { activity_id: "act1", activity_token: "act-token", start_sent_at: undefined });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any, sweep)).toEqual({ action: "none" });
    expect(pushes(w)).toHaveLength(0);
    expect(sweeps(w)).toHaveLength(1);
    expect(w.tables.live_activities[0].last_state_key).toBe(key);
  });

  test("the agent settles into waiting: an urgent update through the activity token", async () => {
    freezeTime(NOW);
    const w = world({ row: { activity_id: "act1", activity_token: "act-token", last_state_key: "S0", last_status_key: "conv1:working|0", last_push_at: NOW - 1 } });
    await w.ctx.db.patch("ms1", { agent_status: "idle", agent_status_updated_at: NOW - 60_000 });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "update" });
    const [push] = pushes(w);
    expect(push.args).toMatchObject({ event: "update", token: "act-token", activity_id: "act1", urgent: true });
    expect(push.args.content_state.status).toBe("waiting");
    expect(push.args.content_state.headline).toBe("Fix the parser");
    expect(push.args.content_state.sessions[0].status).toBe("waiting");
    expect(w.tables.live_activities[0].last_status_key).toBe("conv1:waiting|0");
  });

  test("a reworded title inside the interval waits for it", async () => {
    freezeTime(NOW);
    const w = world({ row: { activity_id: "act1", activity_token: "act-token", last_state_key: "S0", last_status_key: "conv1:working|0", last_push_at: NOW - 3_000 } });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "wait" });
    expect(pushes(w)).toHaveLength(0);
    expect(sweeps(w)[0].delay).toBe(LIVE_ACTIVITY_PUSH_INTERVAL_MS - 3_000);
  });

  test("the last session is killed: the activity ends and the binding clears", async () => {
    freezeTime(NOW);
    const w = world({ row: { activity_id: "act1", activity_token: "act-token", last_state_key: "S0", last_status_key: "conv1:working|0" } });
    await w.ctx.db.patch("conv1", { inbox_killed_at: NOW });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "end" });
    const [push] = pushes(w);
    expect(push.args).toMatchObject({ event: "end", token: "act-token", activity_id: "act1" });
    expect(push.args.content_state.headline).toBe("All clear");
    const row = w.tables.live_activities[0];
    expect(row.activity_id).toBeUndefined();
    expect(row.activity_token).toBeUndefined();
    expect(row.last_state_key).toBeUndefined();
    expect(sweeps(w)).toHaveLength(0);
  });

  test("a finished session lingers, and the sweep is armed for its expiry", async () => {
    freezeTime(NOW);
    const w = world({ row: { activity_id: "act1", activity_token: "act-token" } });
    // The daemon carries a `cast state --status done` as the settle status.
    await w.ctx.db.patch("ms1", { agent_status: "done", agent_status_updated_at: NOW - 60_000 });
    await w.ctx.db.patch("conv1", { thread_state: "Shipped the fix", thread_state_status: "done", thread_state_at: NOW - 60_000 });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "update" });
    expect(pushes(w)[0].args.content_state.sessions[0]).toMatchObject({ status: "done", title: "Shipped the fix" });
    // The linger is 90s from the transition, 60s ago: the sweep fires in 30s.
    expect(sweeps(w)[0].delay).toBe(30_000);
  });

  test("the Lock Screen switch off ends a running activity", async () => {
    freezeTime(NOW);
    const w = world({
      row: { activity_id: "act1", activity_token: "act-token", last_state_key: "S0" },
      user: { notification_preferences: { live_activity: false } },
    });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "end" });
    // Turned off, not gone quiet: the strip leaves at once, no linger.
    expect(pushes(w)[0].args.dismiss_now).toBe(true);
  });

  test("the Push Notifications switch off ends a running activity at once, Lock Screen switch untouched", async () => {
    freezeTime(NOW);
    const w = world({
      row: { activity_id: "act1", activity_token: "act-token", last_state_key: "S0" },
      user: { notifications_enabled: false, notification_preferences: { mention: true } },
    });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "end" });
    const [push] = pushes(w);
    expect(push.args).toMatchObject({ event: "end", token: "act-token", dismiss_now: true });
  });

  test("Push Notifications off: a live session never starts the strip", async () => {
    freezeTime(NOW);
    const w = world({ user: { notifications_enabled: false } });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "none" });
    expect(pushes(w)).toHaveLength(0);
  });

  test("Push Notifications never set: no strip, like every other push", async () => {
    freezeTime(NOW);
    const w = world({ user: { notifications_enabled: undefined } });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "none" });
    expect(pushes(w)).toHaveLength(0);
  });

  test("a strip that went quiet on its own still lingers", async () => {
    freezeTime(NOW);
    const w = world({ row: { activity_id: "act1", activity_token: "act-token", last_state_key: "S0" } });
    await w.ctx.db.patch("conv1", { inbox_killed_at: NOW });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "end" });
    expect(pushes(w)[0].args.dismiss_now).toBeUndefined();
  });

  test("subagents, hidden rows and fleet workers never reach the strip", async () => {
    freezeTime(NOW);
    const w = world({ row: { activity_id: "act1", activity_token: "act-token", last_state_key: "S0" } });
    await w.ctx.db.patch("conv1", { is_subagent: true });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "end" });
  });
  test("a relayed start is stripped to project and status by default", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = "relay-token";
    freezeTime(NOW);
    const w = world({ row: { environment: "production" } });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "start" });
    const [push] = pushes(w);
    expect(push.args.content_state.headline).toBe("codecast");
    expect(push.args.content_state.sessions[0]).toMatchObject({ title: "codecast", project: "codecast", status: "working" });
    expect(push.args.alert.title).toBe("codecast");
    expect(JSON.stringify(push.args)).not.toContain("Fix the parser");
  });

  test("PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT=1 keeps the session words on a relayed start", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = "relay-token";
    process.env.PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT = "1";
    freezeTime(NOW);
    const w = world({ row: { environment: "production" } });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "start" });
    const [push] = pushes(w);
    expect(push.args.content_state.headline).toBe("Fix the parser");
    expect(push.args.content_state.sessions[0].title).toBe("Fix the parser");
    expect(push.args.alert.title).toBe("Fix the parser");
  });

  test("PUSH_RELAY_FULL_CONTENT=1 alone still strips a relayed Live Activity", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = "relay-token";
    process.env.PUSH_RELAY_FULL_CONTENT = "1";
    freezeTime(NOW);
    const w = world({ row: { environment: "production" } });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "start" });
    const [push] = pushes(w);
    expect(push.args.alert.title).toBe("codecast");
    expect(JSON.stringify(push.args)).not.toContain("Fix the parser");
  });

  test("a relayed burst sends the latest state when the coalescing window opens", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = "relay-token";
    process.env.PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT = "1";
    freezeTime(NOW);
    const w = world({ row: { environment: "production", activity_id: "act1", activity_token: "act-token", last_state_key: "S0", last_status_key: "conv1:working|0", last_push_at: NOW - 1_000 } });
    await w.ctx.db.patch("ms1", { agent_status: "idle", agent_status_updated_at: NOW - 60_000 });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "wait" });
    expect(pushes(w)).toHaveLength(0);

    freezeTime(NOW + 1_000);
    await w.ctx.db.patch("conv1", { title: "Latest relay title" });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "wait" });
    expect(pushes(w)).toHaveLength(0);

    freezeTime(NOW + LIVE_ACTIVITY_PUSH_INTERVAL_MS);
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "update" });
    expect(pushes(w)).toHaveLength(1);
    expect(pushes(w)[0].args.content_state.headline).toBe("Latest relay title");
    expect(pushes(w)[0].args.content_state.status).toBe("waiting");
  });

  test("an end bypasses a pending relayed update", async () => {
    process.env.PUSH_RELAY_URL = "https://convex.codecast.sh";
    process.env.PUSH_RELAY_TOKEN = "relay-token";
    freezeTime(NOW);
    const w = world({ row: { environment: "production", activity_id: "act1", activity_token: "act-token", last_state_key: "S0", last_status_key: "conv1:working|0", last_push_at: NOW - 1_000 } });
    await w.ctx.db.patch("ms1", { agent_status: "idle", agent_status_updated_at: NOW - 60_000 });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "wait" });
    await w.ctx.db.patch("conv1", { inbox_killed_at: NOW });
    expect(await performLiveActivityRefresh(w.ctx, "u1" as any)).toEqual({ action: "end" });
    expect(pushes(w)).toHaveLength(1);
    expect(pushes(w)[0].args.event).toBe("end");
  });
});

// A parked session keeps beating as hibernated. An account with thousands of
// them passed Convex's 4,096-read limit and the phone app failed at launch.
describe("collectLiveActivitySessions", () => {
  test("parked sessions with nothing running are left out and cost no reads", async () => {
    const base = world();
    const PARKED = 5_000;
    const w = world({
      sessions: [
        ...base.tables.managed_sessions,
        ...Array.from({ length: PARKED }, (_, i) => ({
          _id: `parked${i}`, user_id: "u1", session_id: `p${i}`, conversation_id: `pconv${i}`,
          last_heartbeat: NOW - 5_000, agent_status: "hibernated", agent_status_updated_at: NOW - 60_000,
        })),
      ],
    });
    let reads = 0;
    const db = {
      ...w.ctx.db,
      get: (id: string) => { reads++; return w.ctx.db.get(id); },
      query: (table: string) => { reads++; return w.ctx.db.query(table); },
    };
    const sessions = await collectLiveActivitySessions({ db }, "u1" as any, NOW);
    expect(sessions.map((s) => s.id)).toEqual(["conv1"]);
    expect(reads).toBeLessThan(20);
  });

  test.each([
    ["working", ["conv1:working"]],
    ["hibernated", []],
  ])("a parked lead whose worker is %s", async (workerStatus, want) => {
    const base = world();
    const [lead] = base.tables.conversations;
    const [session] = base.tables.managed_sessions;
    const w = world({
      conversations: [
        { ...lead, updated_at: NOW - 20 * 60_000 },
        { ...lead, _id: "worker", is_subagent: true, parent_conversation_id: "conv1", updated_at: NOW - 5_000 },
      ],
      messages: [{ _id: "m1", conversation_id: "conv1", role: "assistant", content: "Delegated", timestamp: NOW - 20 * 60_000 }],
      sessions: [
        { ...session, agent_status: "hibernated", agent_status_updated_at: NOW - 5 * 60_000 },
        { ...session, _id: "ms2", session_id: "s2", conversation_id: "worker", agent_status: workerStatus },
      ],
    });
    const sessions = await collectLiveActivitySessions(w.ctx, "u1" as any, NOW);
    expect(sessions.map((s) => `${s.id}:${s.status}`)).toEqual(want);
  });
});
