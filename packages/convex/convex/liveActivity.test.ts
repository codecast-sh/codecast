import { afterEach, describe, expect, test } from "bun:test";
import {
  buildLiveActivityPayload,
  performLiveActivityRefresh,
  resolveLiveActivityPush,
  liveActivitySessionOf,
  requestRefresh,
} from "./liveActivity";
import { LIVE_ACTIVITY_URGENT_COALESCE_MS, coalesceLiveActivityRefresh, scheduleLiveActivityRefresh } from "./lib/liveActivityRefresh";
import { getFunctionName } from "convex/server";
import {
  LIVE_ACTIVITY_ATTRIBUTES_TYPE,
  LIVE_ACTIVITY_PUSH_INTERVAL_MS,
  LIVE_ACTIVITY_START_GRACE_MS,
  LIVE_ACTIVITY_SWEEP_INTERVAL_MS,
  deriveLiveActivityState,
} from "@codecast/shared/contracts";

// ── In-memory Convex-ish ctx ─────────────────────────────────────────────────
// Same pattern as notifications.needsInput.test.ts, plus the one range shape
// the live-session read uses (`by_user_heartbeat`: eq + gt).

type Rec = Record<string, any>;

function createCtx(seed: Record<string, Rec[]>) {
  const tables: Record<string, Rec[]> = {};
  const counters: Record<string, number> = {};
  for (const [table, rows] of Object.entries(seed)) tables[table] = rows.map((r) => ({ ...r }));
  const allRows = () => Object.values(tables).flat();

  const db = {
    async get(id: string) {
      return allRows().find((r) => r._id === id) ?? null;
    },
    async insert(table: string, doc: Rec) {
      counters[table] = (counters[table] ?? 0) + 1;
      const _id = `${table}_${counters[table]}`;
      (tables[table] ??= []).push({ _id, _creationTime: Date.now(), ...doc });
      return _id;
    },
    async patch(id: string, patch: Rec) {
      const row = allRows().find((r) => r._id === id);
      if (!row) throw new Error(`patch: no row ${id}`);
      for (const [k, val] of Object.entries(patch)) {
        if (val === undefined) delete row[k];
        else row[k] = val;
      }
    },
    async delete(id: string) {
      for (const rows of Object.values(tables)) {
        const i = rows.findIndex((r) => r._id === id);
        if (i !== -1) return void rows.splice(i, 1);
      }
      throw new Error(`delete: no row ${id}`);
    },
    query(table: string) {
      const preds: Array<(r: Rec) => boolean> = [];
      const q: any = {
        eq(field: string, val: any) {
          preds.push((r) => String(r[field]) === String(val));
          return q;
        },
        gt(field: string, val: any) {
          preds.push((r) => (r[field] ?? -Infinity) > val);
          return q;
        },
      };
      let desc = false;
      const filterQ = {
        field: (name: string) => ({ __field: name }),
        eq: (a: any, b: any) => ({ __eq: [a, b] }),
      };
      const operand = (r: Rec, x: any) => (x && typeof x === "object" && "__field" in x ? r[x.__field] : x);
      const run = () => {
        const rows = (tables[table] ?? []).filter((r) => preds.every((p) => p(r)));
        if (desc) rows.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
        return rows;
      };
      const chain: any = {
        withIndex(_name: string, builder?: (qq: any) => unknown) {
          if (builder) builder(q);
          return chain;
        },
        filter(builder: (fq: any) => any) {
          const expr = builder(filterQ);
          preds.push((r) => String(operand(r, expr.__eq[0])) === String(operand(r, expr.__eq[1])));
          return chain;
        },
        order(dir: string) {
          desc = dir === "desc";
          return chain;
        },
        async collect() {
          return run();
        },
        async first() {
          return run()[0] ?? null;
        },
        async take(n: number) {
          return run().slice(0, n);
        },
      };
      return chain;
    },
  };

  const scheduled: Array<{ delay: number; fn: unknown; args: Rec }> = [];
  const scheduler = {
    async runAfter(delay: number, fn: unknown, args: Rec) {
      scheduled.push({ delay, fn, args });
    },
  };
  return { ctx: { db, scheduler }, tables, scheduled };
}

const NOW = 1_754_000_000_000;
const realNow = Date.now;
const RELAY_ENV_KEYS = ["PUSH_RELAY_URL", "PUSH_RELAY_TOKEN", "PUSH_RELAY_FULL_CONTENT", "PUSH_RELAY_LIVE_ACTIVITY_FULL_CONTENT"];
const originalRelayEnv = Object.fromEntries(RELAY_ENV_KEYS.map((key) => [key, process.env[key]]));
afterEach(() => {
  Date.now = realNow;
  for (const key of RELAY_ENV_KEYS) {
    if (originalRelayEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalRelayEnv[key];
  }
});
function freezeTime(at: number) {
  Date.now = () => at;
}

// The pushes the refresh handed to the scheduler (internal.liveActivity.push
// carries an `event`); the sweeps it armed carry a `due`.
const pushes = (w: ReturnType<typeof createCtx>) => w.scheduled.filter((s) => s.args.event);
const sweeps = (w: ReturnType<typeof createCtx>) => w.scheduled.filter((s) => s.args.due !== undefined);

function world(over: {
  row?: Rec | null;
  sessions?: Rec[];
  conversations?: Rec[];
  messages?: Rec[];
  user?: Rec;
  presence?: Rec[];
  devices?: Rec[];
} = {}) {
  return createCtx({
    user_presence: over.presence ?? [],
    devices: over.devices ?? [],
    users: [{ _id: "u1", notifications_enabled: true, push_token: "tok", ...(over.user ?? {}) }],
    live_activities:
      over.row === null
        ? []
        : [
            {
              _id: "la1",
              user_id: "u1",
              environment: "sandbox",
              push_to_start_token: "start-token",
              updated_at: NOW - 100_000,
              ...(over.row ?? {}),
            },
          ],
    managed_sessions: over.sessions ?? [
      {
        _id: "ms1",
        user_id: "u1",
        session_id: "s1",
        conversation_id: "conv1",
        last_heartbeat: NOW - 5_000,
        agent_status: "working",
        agent_status_updated_at: NOW - 30_000,
      },
    ],
    conversations: over.conversations ?? [
      {
        _id: "conv1",
        _creationTime: NOW - 600_000,
        user_id: "u1",
        title: "Fix the parser",
        agent_type: "claude",
        project_path: "/Users/me/src/codecast",
        status: "active",
        message_count: 5,
        updated_at: NOW - 5_000,
        last_message_role: "assistant",
      },
    ],
    messages: over.messages ?? [
      { _id: "m1", conversation_id: "conv1", role: "assistant", content: "Working on it", timestamp: NOW - 5_000 },
    ],
    agent_tasks: [],
  });
}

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
