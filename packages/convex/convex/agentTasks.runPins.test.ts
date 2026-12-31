// A trigger's pin holds for every launch of its run, not only the first: the run's own conversation carries it, so a
// reply, a revived pane and limit recovery read the same account the trigger named and never the fleet's.
import { describe, expect, test } from "bun:test";
import { pinForResume } from "./accountSwitch";
import { hashToken } from "./apiTokens";
import { isBlockedConversation, parkedAccountResetAt, resumePinFor } from "./ccAccountsShared";
import { stampRunConversation } from "./lib/agentTaskRows";
import { pinModelLimitParks } from "./lib/modelLimitPins";
import { insertSwitchCommands } from "./lib/switchCommands";
import { makeFakeDb } from "./testDb";

const ME = "users_me" as any;
const H = 3_600_000;

async function seed(task: any, conv: any, devices: any[] = []) {
  const tables: Record<string, any[]> = {
    users: [{ _id: ME, name: "Me" }],
    api_tokens: [{ _id: "api_tokens_me", user_id: ME, token_hash: await hashToken("me-token") }],
    team_memberships: [], teams: [], devices, daemon_commands: [], pending_messages: [],
    conversations: [{ _id: "conversations_run", _creationTime: 5, user_id: ME, session_id: "u1", agent_type: "claude_code", ...conv }],
    agent_tasks: [task], agent_task_revisions: [], counters: [],
  };
  return { tables, ctx: { db: makeFakeDb(tables), scheduler: { runAfter: async () => null } } as any };
}
const task = (o: Record<string, any> = {}) => ({
  _id: "agent_tasks_check", _creationTime: 1, user_id: ME, short_id: "tr-1", title: "n", prompt: "r", schedule_type: "recurring",
  interval_ms: 600_000, status: "scheduled", run_count: 0, retry_count: 0, max_retries: 3, mode: "apply", created_at: 1, agent_type: "claude", ...o,
});
const usage = (resetsInH: number, now: number) => ({ session: { used_percent: 100, utilization: 100, resets_at: now + resetsInH * H } });

describe("a run's conversation carries its trigger's pins", () => {
  test("stamping copies the account and marks it fixed", async () => {
    const { ctx, tables } = await seed(task({ cc_account: "work" }), {});
    await stampRunConversation(ctx, ME, tables.agent_tasks[0] as any, "u1", { spawned: true });
    expect(tables.conversations[0]).toMatchObject({ cc_account: "work", cc_pin_fixed: true });
    expect(tables.conversations[0].claude_profile).toBeUndefined();
  });

  test("stamping copies a provider profile, and an unpinned trigger leaves the row alone", async () => {
    const a = await seed(task({ claude_profile: "claude-go" }), {});
    await stampRunConversation(a.ctx, ME, a.tables.agent_tasks[0] as any, "u1", { spawned: true });
    expect(a.tables.conversations[0]).toMatchObject({ claude_profile: "claude-go", cc_pin_fixed: true });
    const b = await seed(task(), {});
    await stampRunConversation(b.ctx, ME, b.tables.agent_tasks[0] as any, "u1", { spawned: true });
    expect(b.tables.conversations[0].cc_pin_fixed).toBeUndefined();
    expect(b.tables.conversations[0].cc_account).toBeUndefined();
  });

  test("stamping puts an OpenCode profile on the row, held by no Claude account rule and named to its owner only, and a profile the row already has is the one the run launched under", async () => {
    const a = await seed(task({ agent_type: "opencode", opencode_profile: "go" }), {});
    await stampRunConversation(a.ctx, ME, a.tables.agent_tasks[0] as any, "u1", { spawned: true });
    expect(a.tables.conversations[0].opencode_profile).toBe("go");
    expect(a.tables.conversations[0].cc_pin_fixed).toBe(false);
    const b = await seed(task({ agent_type: "opencode", opencode_profile: "other" }), { opencode_profile: "go" });
    await stampRunConversation(b.ctx, ME, b.tables.agent_tasks[0] as any, "u1", { spawned: true });
    expect(b.tables.conversations[0].opencode_profile).toBe("go");
  });

  test("a machine pin the row held becomes the trigger's, and stamping again changes nothing", async () => {
    const { ctx, tables } = await seed(task({ cc_account: "work" }), { cc_account: "fleet", cc_account_auto: true });
    await stampRunConversation(ctx, ME, tables.agent_tasks[0] as any, "u1", { spawned: true });
    await stampRunConversation(ctx, ME, tables.agent_tasks[0] as any, "u1", { spawned: true });
    expect(tables.conversations[0]).toMatchObject({ cc_account: "work", cc_account_auto: false, cc_pin_fixed: true });
  });
});

describe("a fixed pin never moves", () => {
  const now = Date.now();
  const device = {
    cc_accounts: {
      active_email: "fleet@x",
      profiles: [
        { name: "fleet", email: "fleet@x", has_token: true, usage: { session: { used_percent: 10, utilization: 10, resets_at: now + H } } },
        { name: "work", email: "work@x", has_token: true, usage: usage(5, now) },
      ],
    },
  } as any;
  const parked = { pending_api_error: true, pending_api_error_kind: "limit", cc_account: "work", cc_account_auto: false };

  test("resumePinFor moves a person's pin off a spent account and leaves a fixed one", () => {
    expect(resumePinFor({ ...parked }, device, now)).not.toBe("work");
    expect(resumePinFor({ ...parked, cc_pin_fixed: true }, device, now)).toBe("work");
    expect(resumePinFor({ cc_account: "work", cc_pin_fixed: true }, device, now)).toBe("work");
    // A pooled copy its machine is not running on, or that left it: an ordinary pin lets go, a trigger's stays and the run stops there.
    const pooled = { ...device, cc_accounts: { ...device.cc_accounts, profiles: [...device.cc_accounts.profiles, { name: "pool-shared", pool_share_id: "s1" }] } } as typeof device;
    for (const cc_account of ["pool-shared", "pool-gone"]) {
      expect(resumePinFor({ cc_account }, pooled, now)).not.toBe(cc_account);
      expect(resumePinFor({ cc_account, cc_pin_fixed: true }, pooled, now)).toBe(cc_account);
    }
  });

  test("the resume answer says the pin is fixed and leaves the row's account alone", async () => {
    const { ctx, tables } = await seed(task({ cc_account: "work" }), { ...parked, cc_pin_fixed: true }, [{ _id: "d1", user_id: ME, device_id: "dev", ...device }]);
    const answer = await (pinForResume as any)._handler({ ...ctx, auth: { getUserIdentity: async () => ({ subject: `${ME}|sess`, tokenIdentifier: "x" }) } }, { conversation_id: "conversations_run", device_id: "dev" });
    expect(answer).toMatchObject({ cc_account: "work", cc_account_auto: false, cc_pin_fixed: true });
    expect(tables.conversations[0].cc_account).toBe("work");
  });

  test("a limit park waits for the pinned account's reset, not the fleet's", () => {
    const hours = (r: number | undefined) => ((r ?? 0) - now) / H;
    const dev = { ...device, cc_accounts: { ...device.cc_accounts, profiles: device.cc_accounts.profiles.map((p: any) => ({ ...p, usage: p.name === "fleet" ? usage(1, now) : usage(5, now) })) } };
    expect(hours(parkedAccountResetAt(dev, { cc_account: "work" }, now))).toBeCloseTo(5, 1);
    expect(hours(parkedAccountResetAt(dev, {}, now))).toBeCloseTo(1, 1);
  });

  test("model-room recovery moves a machine's pin and leaves a fixed one", async () => {
    const T0 = Date.now();
    const meter = (fable: number) => ({ fetched_at: T0 - 60_000, session: { percent: 5, resets_at: T0 + 4 * H }, weekly: { percent: 11, resets_at: T0 + 72 * H }, weekly_scoped: { percent: fable, resets_at: T0 + 72 * H, label: "Fable" } });
    const prof = (name: string, fable: number) => ({ name, email: `${name}@example.com`, usage: meter(fable), token: { stored_at: T0 - H, expires_at: T0 + 300 * 24 * H } });
    const primary = { _id: "d1", device_id: "dev", user_id: ME, cc_accounts: { active_email: "fleet@example.com", profiles: [prof("fleet", 100), prof("work", 100), prof("room", 22)] } } as any;
    const run = async (conv: Record<string, unknown>) => {
      const { ctx, tables } = await seed(task(), { pending_api_error: true, pending_api_error_kind: "limit", owner_device_id: "dev", ...conv }, [primary]);
      const moved = await pinModelLimitParks(ctx, ME, { parks: [{ conv: tables.conversations[0] as any, family: "fable" }], online: [primary], primary, now: T0 });
      return { moved, conv: tables.conversations[0] };
    };
    const machine = await run({ cc_account: "work", cc_account_auto: true });
    expect(machine.moved.map((m) => m.profile)).toEqual(["room"]);
    const fixed = await run({ cc_account: "work", cc_account_auto: true, cc_pin_fixed: true });
    expect(fixed.moved).toEqual([]);
    expect(fixed.conv.cc_account).toBe("work");
  });

  test("releases a fixed run from its pin only for a person's switch of the runs they named", async () => {
    const dev = { _id: "d1", device_id: "dev", user_id: ME, cc_accounts: device.cc_accounts } as any;
    const run = async (opts: Record<string, unknown>) => {
      const { ctx, tables } = await seed(task({ cc_account: "work" }), { ...parked, owner_device_id: "dev", cc_pin_fixed: true }, [dev]);
      const out = await insertSwitchCommands(ctx, ME, { blocked: [tables.conversations[0] as any], online: [dev], primary: dev, now, ...opts } as any);
      return { out, fixed: tables.conversations[0].cc_pin_fixed };
    };
    expect(await run({ profile: "fleet", continueBlocked: true, releasePins: true })).toMatchObject({ out: { routed: 1 }, fixed: false }); // false: a person moved it
    expect(await run({ profile: "fleet", continueBlocked: true })).toMatchObject({ out: { routed: 0 }, fixed: true });
    // Naming the runs without naming an account is a continue, which never releases anything.
    expect(await run({ continueBlocked: true, releasePins: true })).toMatchObject({ out: { routed: 0, messaged: 1 }, fixed: true });
  });

  test("a switch leaves a fixed run where it is and a continue goes out on its own account", async () => {
    const dev = { _id: "d1", device_id: "dev", user_id: ME, cc_accounts: device.cc_accounts } as any;
    const run = async (conv: Record<string, unknown>, opts: Record<string, unknown>) => {
      const { ctx, tables } = await seed(task({ cc_account: "work" }), { ...parked, owner_device_id: "dev", ...conv }, [dev]);
      const out = await insertSwitchCommands(ctx, ME, { blocked: [tables.conversations[0] as any], online: [dev], primary: dev, now, ...opts } as any);
      return { out, conv: tables.conversations[0], commands: tables.daemon_commands ?? [] };
    };
    for (const opts of [{ profile: "fleet", continueBlocked: true }, { continueBlocked: true }]) {
      const loose = await run({ cc_account_auto: true }, opts);
      expect(loose.out.routed).toBe(1);
      const fixed = await run({ cc_pin_fixed: true }, opts);
      expect(fixed.out.routed).toBe(0);
      // A plain continue goes out on the same account as a message, never through a restart that re-pins it.
      expect(fixed.out.messaged).toBe(opts.profile ? 0 : 1);
      expect(fixed.out.restarted).toBe(0);
      expect(fixed.conv.cc_account).toBe("work");
    }
  });

  test("a blocked fixed run is still a blocked conversation, so the trigger can park it", () => {
    expect(isBlockedConversation({ ...parked, agent_type: "claude_code" } as any)).toBe(true);
  });
});
