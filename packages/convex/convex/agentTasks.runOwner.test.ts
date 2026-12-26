import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { claimTask, completeTaskRun, failTaskRun, nestLooseTriggerRuns, reclaimStaleTasks } from "./agentTasks";
import { hashToken } from "./apiTokens";
import { makeFakeDb } from "./testDb";

// A once trigger armed from a session and run fresh (`--spawn`) is that
// session's worker: the run nests under it, and the outcomes the owner must
// act on (a death, a failure, a limit park's resume) reach the owner as a
// turn, never as a loose inbox card nobody owns. tr-887 on 2026-09-18 is the
// shape these pin: three runs into one usage limit, three cards, no report.

const NOW = 1_800_000_000_000;
const USER = "users_owner";
const OWNER = "conversations_owner";
const RUN = "conversations_run";
const RUN_UUID = "run-uuid-1";
const TOKEN = "run-owner-test-token";
const DAEMON = "laptop-daemon";
let time: ReturnType<typeof spyOn>;

beforeEach(() => { time = spyOn(Date, "now").mockReturnValue(NOW); });
afterEach(() => { time.mockRestore(); });

function task(overrides: Record<string, any> = {}) {
  return {
    _id: "agent_tasks_owned",
    _creationTime: 1,
    user_id: USER,
    short_id: "tr-887",
    created_by_conversation_id: OWNER,
    title: "Report how session parking behaved",
    prompt: "Report it.",
    schedule_type: "once",
    status: "running",
    lease_holder: DAEMON,
    lease_expires_at: NOW + 60_000,
    run_at: NOW - 1,
    run_count: 0,
    retry_count: 0,
    max_retries: 3,
    mode: "apply",
    created_at: 1,
    ...overrides,
  };
}

async function world(overrides: Record<string, any> = {}, tableOverrides: Record<string, any[]> = {}) {
  const tables: Record<string, any[]> = {
    agent_tasks: [task(overrides)],
    conversations: [
      { _id: OWNER, user_id: USER, session_id: "owner-session", status: "active", owner_device_id: "laptop" },
      { _id: RUN, _creationTime: NOW - 1000, user_id: USER, session_id: RUN_UUID, status: "active", short_id: "jx74v0r", agent_task_id: "agent_tasks_owned" },
    ],
    devices: [{ _id: "devices_laptop", user_id: USER, device_id: "laptop", is_remote: false, last_seen: NOW - 1000,
      cc_accounts: { profiles: [{ name: "a", usage: { session: { resets_at: NOW + 3_600_000 } } }] } }],
    api_tokens: [{ _id: "api_tokens_owner", user_id: USER, token_hash: await hashToken(TOKEN) }],
    pending_messages: [],
    ...tableOverrides,
  };
  const db = makeFakeDb(tables);
  const ctx = { db, scheduler: { runAfter: async () => {} } };
  return { ctx, tables };
}

const complete = (ctx: any, args: Record<string, any>) => (completeTaskRun as any)._handler(ctx, {
  api_token: TOKEN, task_id: "agent_tasks_owned", ...args,
});
const fail = (ctx: any, args: Record<string, any> = {}) => (failTaskRun as any)._handler(ctx, {
  api_token: TOKEN, task_id: "agent_tasks_owned", daemon_id: DAEMON, run_session_uuid: RUN_UUID, ...args,
});
const run = (tables: Record<string, any[]>) => tables.conversations.find((c) => c._id === RUN);
const wakes = (tables: Record<string, any[]>) => tables.pending_messages.filter((m) => m.conversation_id === OWNER);

describe("a once spawn run and its owner", () => {
  test("the run nests under the session that armed the trigger", async () => {
    const { ctx, tables } = await world();
    await complete(ctx, { summary: "All parked and resumed.", run_session_uuid: RUN_UUID });
    expect(run(tables)).toMatchObject({ agent_task_id: "agent_tasks_owned", parent_conversation_id: OWNER, is_subagent: true });
  });

  test("a clean report is posted to the owner without a wake", async () => {
    const { ctx, tables } = await world();
    await complete(ctx, { summary: "All parked and resumed.", run_session_uuid: RUN_UUID });
    expect(wakes(tables)).toHaveLength(0);
    expect(tables.agent_tasks[0].status).toBe("completed");
  });

  test("--wake turns a clean report into the owner's turn", async () => {
    const { ctx, tables } = await world({ wake_creator: true });
    await complete(ctx, { summary: "All parked and resumed.", run_session_uuid: RUN_UUID });
    expect(wakes(tables)).toHaveLength(1);
    expect(wakes(tables)[0].content).toContain("All parked and resumed.");
    expect(wakes(tables)[0].origin).toBe("scheduler");
  });

  test("--needs-attention wakes the owner", async () => {
    const { ctx, tables } = await world();
    await complete(ctx, { summary: "One park never resumed.", needs_attention: true, run_session_uuid: RUN_UUID });
    expect(wakes(tables)).toHaveLength(1);
    expect(wakes(tables)[0].content).toContain("needs attention");
  });

  test("a run that ends without reporting wakes the owner", async () => {
    const { ctx, tables } = await world();
    await complete(ctx, { daemon_id: DAEMON, run_session_uuid: RUN_UUID });
    expect(wakes(tables)).toHaveLength(1);
    expect(wakes(tables)[0].content).toContain("ended without reporting");
  });

  test("a failure that names the trigger's account or the accounts saved reaches the owner's session without them", async () => {
    // The arming session may be seen by a team: the names are the trigger owner's, and stay in the trigger's own log.
    const { ctx, tables } = await world({ cc_account: "work-acct", retry_count: 3 });
    await fail(ctx, { error: 'no saved account named "work-acct" on this machine (saved: spare-one, work-acct). Sign into it, then run: cast accounts save work-acct' });
    expect(wakes(tables)).toHaveLength(1);
    expect(wakes(tables)[0].content).toContain("failed");
    for (const name of ["work-acct", "spare-one", "saved:"]) expect(wakes(tables)[0].content).not.toContain(name);
    expect(tables.agent_tasks[0].last_run_summary).toContain("work-acct");
  });

  test("the terminal failure wakes the owner; the retries before it do not", async () => {
    const { ctx, tables } = await world({ retry_count: 1 });
    await fail(ctx, { error: "Exceeded max runtime (10min)" });
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", retry_count: 2 });
    expect(wakes(tables)).toHaveLength(0);

    Object.assign(tables.agent_tasks[0], { status: "running", lease_holder: DAEMON });
    await fail(ctx, { error: "Exceeded max runtime (10min)" });
    expect(tables.agent_tasks[0].status).toBe("failed");
    expect(wakes(tables)).toHaveLength(1);
    expect(wakes(tables)[0].content).toContain("Exceeded max runtime");
    expect(wakes(tables)[0].content).toContain("jx74v0r");
  });

});

// A repeating spawn schedule has no owner, because a line per firing would
// bury the creator's thread. It still has a PARENT: the run nests under the
// session that armed it, so an hourly job is read under that session instead
// of being a card an hour. Nesting hides the row from the inbox, so the
// outcomes nobody would otherwise see — a death, an ask, a terminal failure —
// wake the parent. A clean report stays silent, which is the point of --spawn.
describe("a recurring spawn run and its parent", () => {
  const recurring = (overrides: Record<string, any> = {}) =>
    world({ schedule_type: "recurring", interval_ms: 3_600_000, ...overrides });

  test("the run nests under the session that armed the trigger", async () => {
    const { ctx, tables } = await recurring();
    await complete(ctx, { summary: "Nothing to report.", run_session_uuid: RUN_UUID });
    expect(run(tables)).toMatchObject({ parent_conversation_id: OWNER, is_subagent: true });
  });

  test("a clean report wakes nobody and posts nowhere", async () => {
    const { ctx, tables } = await recurring();
    await complete(ctx, { summary: "Nothing to report.", run_session_uuid: RUN_UUID });
    expect(wakes(tables)).toHaveLength(0);
  });

  test("--needs-attention wakes the parent", async () => {
    const { ctx, tables } = await recurring();
    await complete(ctx, { summary: "The collector is returning 403.", needs_attention: true, run_session_uuid: RUN_UUID });
    expect(wakes(tables)).toHaveLength(1);
    expect(wakes(tables)[0].content).toContain("The collector is returning 403.");
  });

  test("a run that ends without reporting wakes the parent", async () => {
    const { ctx, tables } = await recurring();
    await complete(ctx, { daemon_id: DAEMON, run_session_uuid: RUN_UUID });
    expect(wakes(tables)).toHaveLength(1);
    expect(wakes(tables)[0].content).toContain("ended without reporting");
  });

  test("the terminal failure wakes the parent; the retries before it do not", async () => {
    const { ctx, tables } = await recurring({ retry_count: 1 });
    await fail(ctx, { error: "boom" });
    expect(wakes(tables)).toHaveLength(0);

    Object.assign(tables.agent_tasks[0], { status: "running", lease_holder: DAEMON });
    await fail(ctx, { error: "boom" });
    expect(wakes(tables)).toHaveLength(1);
    expect(wakes(tables)[0].content).toContain("boom");
  });

  // The parent's inbox state does not decide nesting: a stashed, killed or
  // subagent parent still owns the run, and the outcomes a person must see
  // wake it, which brings it back. A loose card per firing is what this ends.
  for (const [label, extra] of [
    ["stashed", { inbox_stashed_at: NOW - 1000 }],
    ["killed", { inbox_killed_at: NOW - 1000 }],
    ["subagent", { parent_conversation_id: "conversations_root", is_subagent: true }],
  ] as const) {
    test(`a ${label} parent still takes the run`, async () => {
      const { ctx, tables } = await world(
        { schedule_type: "recurring", interval_ms: 3_600_000 },
        {
          conversations: [
            { _id: OWNER, user_id: USER, session_id: "owner-session", status: "active", owner_device_id: "laptop", ...extra },
            { _id: RUN, _creationTime: NOW - 1000, user_id: USER, session_id: RUN_UUID, status: "active", short_id: "jx74v0r", agent_task_id: "agent_tasks_owned" },
          ],
        },
      );
      await complete(ctx, { daemon_id: DAEMON, run_session_uuid: RUN_UUID });
      expect(run(tables)).toMatchObject({ parent_conversation_id: OWNER, is_subagent: true });
      expect(wakes(tables)).toHaveLength(1);
    });
  }

  test("another user's session never takes the run", async () => {
    const { ctx, tables } = await world(
      { schedule_type: "recurring", interval_ms: 3_600_000 },
      {
        conversations: [
          { _id: OWNER, user_id: "users_other", session_id: "owner-session", status: "active" },
          { _id: RUN, user_id: USER, session_id: RUN_UUID, status: "active", short_id: "jx74v0r" },
        ],
      },
    );
    await complete(ctx, { summary: "Nothing to report.", run_session_uuid: RUN_UUID });
    expect(run(tables).parent_conversation_id).toBeUndefined();
  });
});

// A trigger armed from a bare shell has no session to nest its runs under.
// A repeating one is born hidden, so it is not a card per firing, and comes
// back only when a person must see it. A once run stays a card: its single
// result is the deliverable.
describe("a spawn run with no parent", () => {
  const orphan = (overrides: Record<string, any> = {}) =>
    world({ created_by_conversation_id: undefined, ...overrides }, {
      conversations: [{ _id: RUN, user_id: USER, session_id: RUN_UUID, status: "active", short_id: "jx74v0r" }],
    });
  const recurring = { schedule_type: "recurring", interval_ms: 14_400_000 };

  test("a repeating run is born hidden and a clean report leaves it hidden", async () => {
    const { ctx, tables } = await orphan(recurring);
    await complete(ctx, { summary: "Nothing to report.", run_session_uuid: RUN_UUID });
    expect(run(tables).parent_conversation_id).toBeUndefined();
    expect(run(tables).inbox_stashed_at).toBe(NOW);
  });

  test("a repeating run that ends without reporting comes back", async () => {
    const { ctx, tables } = await orphan(recurring);
    await complete(ctx, { daemon_id: DAEMON, run_session_uuid: RUN_UUID });
    expect(run(tables).inbox_stashed_at).toBeUndefined();
  });

  test("a repeating run that asks for attention comes back", async () => {
    const { ctx, tables } = await orphan(recurring);
    await complete(ctx, { summary: "Needs a person.", needs_attention: true, run_session_uuid: RUN_UUID });
    expect(run(tables).inbox_stashed_at).toBeUndefined();
  });

  test("a once run stays a card", async () => {
    const { ctx, tables } = await orphan();
    await complete(ctx, { summary: "Done.", run_session_uuid: RUN_UUID });
    expect(run(tables).inbox_stashed_at).toBeUndefined();
  });
});

// Runs stamped before the rule existed are brought under it once, by the
// same stamp new runs go through.
describe("the backfill of loose runs", () => {
  const backfill = (ctx: any, args: Record<string, any> = {}) => (nestLooseTriggerRuns as any)._handler(ctx, args);
  const looseWorld = (overrides: Record<string, any>, runExtra: Record<string, any> = {}) =>
    world({ schedule_type: "recurring", interval_ms: 86_400_000, status: "scheduled", ...overrides }, {
      conversations: [
        { _id: OWNER, user_id: USER, session_id: "owner-session", status: "active", parent_conversation_id: "conversations_root", is_subagent: true },
        { _id: RUN, user_id: USER, session_id: RUN_UUID, status: "completed", short_id: "jx73047", agent_task_id: "agent_tasks_owned", ...runExtra },
      ],
    });

  test("a loose run nests under the session that armed it", async () => {
    const { ctx, tables } = await looseWorld({});
    expect(await backfill(ctx)).toMatchObject({ loose: 1, nested: 1 });
    expect(run(tables)).toMatchObject({ parent_conversation_id: OWNER, is_subagent: true });
  });

  test("a loose run with no parent is hidden", async () => {
    const { ctx, tables } = await looseWorld({ created_by_conversation_id: undefined });
    expect(await backfill(ctx)).toMatchObject({ loose: 1, hidden: 1 });
    expect(run(tables).inbox_stashed_at).toBe(NOW);
  });

  test("a run blocked on the human stays visible", async () => {
    const { ctx, tables } = await looseWorld({ created_by_conversation_id: undefined }, { thread_state_status: "blocked" });
    await backfill(ctx);
    expect(run(tables).inbox_stashed_at).toBeUndefined();
  });

  test("a dry run writes nothing", async () => {
    const { ctx, tables } = await looseWorld({});
    expect(await backfill(ctx, { dry: true })).toMatchObject({ loose: 1, nested: 0 });
    expect(run(tables).parent_conversation_id).toBeUndefined();
  });
});

describe("a run parked at a usage limit", () => {
  const parked = () => world({}, {
    conversations: [
      { _id: OWNER, user_id: USER, session_id: "owner-session", status: "active", owner_device_id: "laptop" },
      { _id: RUN, user_id: USER, session_id: RUN_UUID, status: "active", short_id: "jx74v0r", pending_api_error_kind: "limit" },
    ],
  });

  test("the daemon's timeout re-arms the trigger at the window reset instead of spending a retry", async () => {
    const { ctx, tables } = await parked();
    await fail(ctx, { error: "Exceeded max runtime (10min)" });
    expect(tables.agent_tasks[0]).toMatchObject({
      status: "scheduled",
      retry_count: 0,
      run_at: NOW + 3_600_000 + 120_000,
      parked_run_session_uuid: RUN_UUID,
      last_run_failed: true,
    });
    expect(tables.agent_tasks[0].lease_holder).toBeUndefined();
    expect(wakes(tables)).toHaveLength(0);
  });

  test("the process ending on the banner is the same park, not a completion", async () => {
    const { ctx, tables } = await parked();
    await complete(ctx, { daemon_id: DAEMON, run_session_uuid: RUN_UUID });
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", parked_run_session_uuid: RUN_UUID, run_count: 0 });
    expect(wakes(tables)).toHaveLength(0);
  });

  test("with no reset reported the park waits an hour", async () => {
    const { ctx, tables } = await parked();
    tables.devices[0].cc_accounts = { profiles: [{ name: "a" }] };
    await fail(ctx, { error: "Exceeded max runtime (10min)" });
    expect(tables.agent_tasks[0].run_at).toBe(NOW + 3_600_000 + 120_000);
  });

  test("the next claim hands the daemon the session to resume, and the row keeps it until the run is alive", async () => {
    const { ctx, tables } = await parked();
    await fail(ctx, { error: "Exceeded max runtime (10min)" });
    const claimed = await (claimTask as any)._handler(ctx, { api_token: TOKEN, task_id: "agent_tasks_owned", daemon_id: DAEMON });
    expect(claimed.parked_run_session_uuid).toBe(RUN_UUID);
    expect(tables.agent_tasks[0].parked_run_session_uuid).toBe(RUN_UUID);
  });
});

// The daemon that held a run's lease restarted mid-run (2026-09-19, tr-917):
// its monitor is gone, the lease lapses, and the sweep must judge the run by
// its conversation, not re-fire it. A run whose agent already stopped is
// finished work; a run parked at a limit is a park. Only a run still going
// (or never linked) is worth a retry.
describe("a lapsed lease on a spawn run", () => {
  const lapsed = (conv: Record<string, any> = {}, agentStatus?: string) => world({ lease_expires_at: NOW - 1 }, {
    conversations: [
      { _id: OWNER, user_id: USER, session_id: "owner-session", status: "active", owner_device_id: "laptop" },
      { _id: RUN, _creationTime: NOW - 1000, user_id: USER, session_id: RUN_UUID, status: "active", short_id: "jx74v0r", agent_task_id: "agent_tasks_owned", ...conv },
    ],
    managed_sessions: agentStatus ? [{ _id: "managed_run", user_id: USER, session_id: RUN_UUID, conversation_id: RUN, agent_status: agentStatus }] : [],
  });
  const reclaim = (ctx: any) => (reclaimStaleTasks as any)._handler(ctx, {});

  test("a run whose agent stopped settles as an unreported exit and wakes the owner", async () => {
    const { ctx, tables } = await lapsed({}, "stopped");
    await reclaim(ctx);
    expect(tables.agent_tasks[0]).toMatchObject({ status: "completed", retry_count: 0, run_count: 1 });
    expect(wakes(tables)).toHaveLength(1);
    expect(wakes(tables)[0].content).toContain("ended without reporting");
    expect(run(tables).parent_conversation_id).toBe(OWNER);
  });

  test("a run parked at a limit re-arms at the reset", async () => {
    const { ctx, tables } = await lapsed({ pending_api_error_kind: "limit" });
    await reclaim(ctx);
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", retry_count: 0, run_at: NOW + 3_600_000 + 120_000, parked_run_session_uuid: RUN_UUID });
    expect(wakes(tables)).toHaveLength(0);
  });

  test("a run still going is retried as before", async () => {
    const { ctx, tables } = await lapsed({}, "working");
    await reclaim(ctx);
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", retry_count: 1, run_at: NOW });
    expect(wakes(tables)).toHaveLength(0);
  });

  // ct-92447 (2026-11-12): on a lossy link a claim's or a skip's answer was lost, the lease lapsed during the precheck,
  // and the sweep judged it by a run from two days earlier: tr-4820 retired as "Run jx77010 failed", tr-4693 after
  // three lost firings while its precheck ran fine.
  test("a lease that lapsed before this firing started a run fires again and never counts toward retiring", async () => {
    const { ctx, tables } = await lapsed({ _creationTime: NOW - 2 * 86_400_000 }, "stopped");
    tables.agent_tasks[0].retry_count = 3;
    tables.agent_tasks[0].firing_claimed_at = NOW - 6 * 60_000;
    await reclaim(ctx);
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", retry_count: 3, run_at: NOW, lease_holder: undefined });
    // The earlier run is not settled again, and nobody is told this firing failed.
    expect(wakes(tables)).toHaveLength(0);
    expect(tables.agent_tasks[0].run_count).toBe(0);
  });

  // ct-92447 (2026-11-12): MacBook-Pro-2 slept 669s mid-run; its daemon's lease lapsed, the sweep re-fired the run
  // and counted it, and three sleeps retire a healthy trigger.
  test("a lapse while the bound device is asleep waits for it: nothing re-fires, nothing counts", async () => {
    const { ctx, tables } = await lapsed({ _creationTime: NOW - 60_000 }, "working");
    Object.assign(tables.agent_tasks[0], { created_device_id: "laptop", firing_claimed_at: NOW - 6 * 60_000, retry_count: 2 });
    tables.devices[0].last_seen = NOW - 11 * 60_000;
    await reclaim(ctx);
    expect(tables.agent_tasks[0]).toMatchObject({ status: "running", retry_count: 2, lease_holder: DAEMON });
    expect(wakes(tables)).toHaveLength(0);
  });

  test("a bound device that is online, or gone for over a day, is judged as before", async () => {
    for (const lastSeen of [NOW - 1000, NOW - 25 * 3_600_000]) {
      const { ctx, tables } = await lapsed({ _creationTime: NOW - 60_000 }, "working");
      Object.assign(tables.agent_tasks[0], { created_device_id: "laptop", firing_claimed_at: NOW - 6 * 60_000 });
      tables.devices[0].last_seen = lastSeen;
      await reclaim(ctx);
      expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", retry_count: 1 });
    }
  });

  test("a run this firing started is still judged by its own conversation", async () => {
    const { ctx, tables } = await lapsed({ _creationTime: NOW - 60_000 }, "working");
    tables.agent_tasks[0].firing_claimed_at = NOW - 6 * 60_000;
    await reclaim(ctx);
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", retry_count: 1 });
  });

  test("a retried claim whose answer was lost gets the same firing; another daemon or a later one does not", async () => {
    const { ctx, tables } = await world({ status: "scheduled", lease_holder: undefined, lease_expires_at: undefined });
    const claim = (daemon_id: string) => (claimTask as any)._handler(ctx, { api_token: TOKEN, task_id: "agent_tasks_owned", daemon_id });
    expect(await claim(DAEMON)).toMatchObject({ status: "running" });
    expect(await claim(DAEMON)).toMatchObject({ status: "running", lease_holder: DAEMON });
    expect(await claim("other-daemon")).toBeNull();
    time.mockReturnValue(NOW + 5 * 60_000);
    expect(await claim(DAEMON)).toBeNull();
  });

  test("the claim stamps when this firing began", async () => {
    const { ctx, tables } = await world({ status: "scheduled", lease_holder: undefined, lease_expires_at: undefined });
    await (claimTask as any)._handler(ctx, { api_token: TOKEN, task_id: "agent_tasks_owned", daemon_id: DAEMON });
    expect(tables.agent_tasks[0].firing_claimed_at).toBe(NOW);
  });
});

describe("a limit park waits on the account the run used", () => {
  const H = 3_600_000;
  const D = 24 * H;
  const parkedOn = (run: Record<string, any>, device: Record<string, any>) => world({}, {
    conversations: [
      { _id: OWNER, user_id: USER, session_id: "owner-session", status: "active", owner_device_id: "laptop" },
      { _id: RUN, user_id: USER, session_id: RUN_UUID, status: "active", short_id: "jx74v0r", pending_api_error_kind: "limit", owner_device_id: "laptop", ...run },
    ],
    devices: [{ _id: "devices_laptop", user_id: USER, device_id: "laptop", is_remote: false, last_seen: NOW - 1000, cc_auto_continue: true, ...device }],
  });

  test("a pinned run re-arms at its own account's longest pegged window, not the earliest reset anywhere", async () => {
    const { ctx, tables } = await parkedOn({ cc_account: "b" }, {
      cc_accounts: {
        active_email: "a@example.com",
        profiles: [
          { name: "a", email: "a@example.com", usage: { fetched_at: NOW, session: { percent: 100, resets_at: NOW + 10 * 60_000 } } },
          { name: "b", email: "b@example.com", usage: { fetched_at: NOW, session: { percent: 100, resets_at: NOW + 30 * 60_000 }, weekly: { percent: 100, resets_at: NOW + 2 * D } } },
        ],
      },
    });
    await fail(ctx, { error: "Exceeded max runtime (10min)" });
    expect(tables.agent_tasks[0]).toMatchObject({ status: "scheduled", run_at: NOW + 2 * D + 120_000, parked_run_session_uuid: RUN_UUID });
  });

  test("an unpinned run reads the fleet account; another account's sooner reset is ignored", async () => {
    const { ctx, tables } = await parkedOn({}, {
      cc_accounts: {
        active_email: "a@example.com",
        profiles: [
          { name: "a", email: "a@example.com", usage: { fetched_at: NOW, session: { percent: 100, resets_at: NOW + H }, weekly: { percent: 100, resets_at: NOW + 3 * D } } },
          { name: "b", email: "b@example.com", usage: { fetched_at: NOW, session: { percent: 100, resets_at: NOW + 10 * 60_000 } } },
        ],
      },
    });
    await fail(ctx, { error: "Exceeded max runtime (10min)" });
    expect(tables.agent_tasks[0].run_at).toBe(NOW + 3 * D + 120_000);
  });

  test("with recovery on, the trigger re-arms no earlier than the loop's booked check", async () => {
    const accounts = { active_email: "a@example.com", profiles: [{ name: "a", email: "a@example.com", usage: { fetched_at: NOW, session: { percent: 100, resets_at: NOW + H } } }] };
    const on = await parkedOn({}, { cc_accounts: accounts, cc_auto_switch_state: { next_check_at: NOW + 5 * H } });
    await fail(on.ctx, { error: "Exceeded max runtime (10min)" });
    expect(on.tables.agent_tasks[0].run_at).toBe(NOW + 5 * H + 120_000);
    // Recovery off: the booking is stale by definition and the account's own reset stands.
    const off = await parkedOn({}, { cc_accounts: accounts, cc_auto_continue: false, cc_auto_switch_state: { next_check_at: NOW + 5 * H } });
    await fail(off.ctx, { error: "Exceeded max runtime (10min)" });
    expect(off.tables.agent_tasks[0].run_at).toBe(NOW + H + 120_000);
  });
});

// A run's notification is a banner, a bell row and a phone push; each opens
// the conversation the row names. Without one the click opened nothing
// (tr-1267's flagged drift verdict, 2026-10-11).
describe("a run's notification opens the run", () => {
  const user = { _id: USER, push_token: "push-token", notifications_enabled: true };

  test("a flagged completion names the run conversation", async () => {
    const { ctx, tables } = await world({ created_by_conversation_id: undefined }, { users: [user], notifications: [] });
    await complete(ctx, { summary: "separated: worse", needs_attention: true, run_session_uuid: RUN_UUID });
    expect(tables.notifications).toHaveLength(1);
    expect(tables.notifications[0]).toMatchObject({ type: "task_completed", conversation_id: RUN });
  });

  test("an inject run's notice opens the schedule's home", async () => {
    const { ctx, tables } = await world({ originating_conversation_id: OWNER }, { users: [user], notifications: [] });
    await complete(ctx, { summary: "separated: worse", needs_attention: true, run_session_uuid: RUN_UUID });
    expect(tables.notifications[0]).toMatchObject({ conversation_id: OWNER });
  });

  test("a terminal failure names the run conversation", async () => {
    const { ctx, tables } = await world({ retry_count: 3, created_by_conversation_id: undefined }, { users: [user], notifications: [] });
    await fail(ctx, { error: "Exceeded max runtime (10min)" });
    expect(tables.notifications[0]).toMatchObject({ type: "task_failed", conversation_id: RUN });
  });
  test("a flagged owned run wakes its owner without notifying the human", async () => {
    const { ctx, tables } = await world({}, { users: [user], notifications: [] });
    await complete(ctx, { summary: "Restore the CLI workflow.", needs_attention: true, run_session_uuid: RUN_UUID });
    expect(wakes(tables)).toHaveLength(1);
    expect(tables.notifications).toHaveLength(0);
  });

  test("an owned terminal failure wakes its owner without notifying the human", async () => {
    const { ctx, tables } = await world({ retry_count: 3 }, { users: [user], notifications: [] });
    await fail(ctx, { error: "Runner unavailable" });
    expect(wakes(tables)).toHaveLength(1);
    expect(tables.notifications).toHaveLength(0);
  });

  test("clean completion and recoverable failure stay quiet", async () => {
    const clean = await world({ created_by_conversation_id: undefined }, { users: [user], notifications: [] });
    await complete(clean.ctx, { summary: "Everything passed.", run_session_uuid: RUN_UUID });
    expect(clean.tables.notifications).toHaveLength(0);
    const retry = await world({ created_by_conversation_id: undefined }, { users: [user], notifications: [] });
    await fail(retry.ctx, { error: "Temporary disconnect" });
    expect(retry.tables.notifications).toHaveLength(0);
    expect(retry.tables.agent_tasks[0].status).toBe("scheduled");
  });

  test("the bell works without phone push and explains the requested action", async () => {
    const { ctx, tables } = await world({ created_by_conversation_id: undefined }, {
      users: [{ _id: USER }], notifications: [],
    });
    await complete(ctx, { summary: "Renew the expired credential.", needs_attention: true, run_session_uuid: RUN_UUID });
    expect(tables.notifications).toHaveLength(1);
    expect(tables.notifications[0].message).toBe("Renew the expired credential. — Report how session parking behaved");
  });

  test("muted task activity stays quiet", async () => {
    const { ctx, tables } = await world({ created_by_conversation_id: undefined }, {
      users: [{ ...user, notification_preferences: { task_activity: false } }], notifications: [],
    });
    await complete(ctx, { summary: "Review this.", needs_attention: true, run_session_uuid: RUN_UUID });
    expect(tables.notifications).toHaveLength(0);
  });

  test("another report updates the unread alert instead of creating another", async () => {
    const { ctx, tables } = await world({ created_by_conversation_id: undefined }, {
      users: [user], notifications: [{
        _id: "notifications_existing", recipient_user_id: USER,
        entity_id: "agent_tasks_owned", type: "task_completed", read: false,
        message: "Earlier report", conversation_id: OWNER, created_at: NOW - 1000,
      }],
    });
    await complete(ctx, { summary: "Renew the expired credential.", needs_attention: true, run_session_uuid: RUN_UUID });
    expect(tables.notifications).toHaveLength(1);
    expect(tables.notifications[0]).toMatchObject({
      _id: "notifications_existing", conversation_id: RUN, created_at: NOW,
      message: "Renew the expired credential. — Report how session parking behaved",
    });
  });

  test("a read alert does not swallow a later request", async () => {
    const { ctx, tables } = await world({ created_by_conversation_id: undefined }, {
      users: [user], notifications: [{
        _id: "notifications_read", recipient_user_id: USER,
        entity_id: "agent_tasks_owned", type: "task_completed", read: true,
        message: "Earlier report", conversation_id: RUN, created_at: NOW - 1000,
      }],
    });
    await complete(ctx, { summary: "A new action is needed.", needs_attention: true, run_session_uuid: RUN_UUID });
    expect(tables.notifications).toHaveLength(2);
  });

  test("an exhausted lease reports to the owning agent", async () => {
    const { ctx, tables } = await world({ retry_count: 3, lease_expires_at: NOW - 1 }, {
      users: [user], notifications: [],
    });
    await (reclaimStaleTasks as any)._handler(ctx, {});
    expect(wakes(tables)).toHaveLength(1);
    expect(tables.notifications).toHaveLength(0);
    expect(tables.agent_tasks[0].status).toBe("failed");
  });

  test("a failure before a run exists opens the trigger history", async () => {
    const { ctx, tables } = await world({
      created_by_conversation_id: undefined, retry_count: 3,
    }, { users: [{ _id: USER }], notifications: [], conversations: [] });
    await fail(ctx, { error: "Runner could not start", run_session_uuid: undefined });
    expect(tables.notifications).toHaveLength(1);
    expect(tables.notifications[0]).toMatchObject({
      type: "task_failed", link: "https://codecast.sh/triggers/agent_tasks_owned",
    });
  });

});
