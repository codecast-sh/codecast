// A trigger's run under a Codex profile, as the backend sees it: which daemons may be handed one, the profile its
// conversation is born with (the one the thread started under), and what a limit park leaves of it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { OLD_DAEMON_PIN_ERROR, runSummaryForOthers } from "@codecast/shared/contracts/triggerAgent";
import { autoSwitchCheck } from "./accountSwitch";
import { bornRunProfile } from "./codexProfileLaunch";
import { makeFakeDb } from "./testDb";
import { TOKEN, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const claim = (w: any, id: any, extra: Record<string, unknown> = {}, daemon = "d1") => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: id, daemon_id: daemon, ...extra });
const codexTask = (w: any, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: "codex", codex_profile: "work", ...extra })));

describe("which daemon is handed a Codex profile run", () => {
  test("one that knows the pins but not Codex profile runs is refused it on the trigger's log, and one that does is handed it", async () => {
    const w = await pinWorld([]);
    const id = await codexTask(w);
    expect(await claim(w, id, { run_pins: true, profile_pins: true })).toBeNull();
    expect((await w.row(id)).last_run_summary).toBe(`Failed: ${OLD_DAEMON_PIN_ERROR}`);
    expect((await w.row(id)).status).toBe("scheduled"); // left due: a machine on a newer codecast still finds it
    const taken = await claim(w, id, { run_pins: true, profile_pins: true, codex_profile_runs: true });
    expect(taken).toMatchObject({ codex_profile: "work" });
  });

  test("its poll hands it behind the runs the daemon can start, and one that says so first", async () => {
    const w = await pinWorld([]);
    await codexTask(w, { title: "profiled", short_id: "tr-p" });
    await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { title: "plain", short_id: "tr-q", run_at: Date.now() - 500 })));
    const titles = async (extra: Record<string, unknown>) => ((await w.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN, limit: 10, ...extra })) as any[]).map((t) => t.title);
    expect(await titles({ run_pins: true, profile_pins: true })).toEqual(["plain", "profiled"]);
    expect(await titles({ run_pins: true, profile_pins: true, codex_profile_runs: true })).toEqual(["profiled", "plain"]);
  });

  test("a trigger with no Codex profile is not held back by a daemon that lacks the flag", async () => {
    const w = await pinWorld([]);
    const id = await codexTask(w, { codex_profile: undefined });
    expect(await claim(w, id, { run_pins: true, profile_pins: true })).not.toBeNull();
  });

  test("the refusal an older daemon's trigger log holds does not name the profile to anyone but its owner", () => {
    const shown = runSummaryForOthers(`Failed: ${OLD_DAEMON_PIN_ERROR}`, { codex_profile: "work", last_run_failed: true });
    expect(shown).not.toContain("work");
    expect(runSummaryForOthers("Codex profile \"work\" is not on this machine. The run was not started on another account: a pin is a choice about who pays", { codex_profile: "work", last_run_failed: true })).not.toContain("work");
  });
});

describe("the conversation a Codex profile run is born with", () => {
  const born = async (w: any, taskId: any, extra: Record<string, unknown>) => {
    const id = await w.as.mutation(api.conversations.createConversation, {
      user_id: w.ids.user, agent_type: "codex", session_id: `thread-${Math.random().toString(36).slice(2)}`, project_path: "/r", api_token: TOKEN, agent_task_id: taskId, ...extra,
    } as any);
    return await w.row(id);
  };

  test("names the profile and model the thread started under, held by no Claude account rule", async () => {
    const w = await pinWorld([]);
    const task = await codexTask(w);
    const row = await born(w, task, { codex_profile: "work", codex_profile_model: "gpt-x" });
    expect(row).toMatchObject({ codex_profile: "work", codex_profile_model: "gpt-x", model: "gpt-x", cc_pin_fixed: false, agent_task_id: task });
  });

  test("keeps that profile when the owner edits the trigger between the claim and the row", async () => {
    const w = await pinWorld([]);
    const task = await codexTask(w);
    await claim(w, task, { run_pins: true, profile_pins: true, codex_profile_runs: true });
    await w.t.run((ctx: any) => ctx.db.patch(task, { codex_profile: "other" }));
    const row = await born(w, task, { codex_profile: "work" });
    expect(row.codex_profile).toBe("work");
    expect(row.cc_pin_fixed).toBe(false);
    // The trigger moves to a profile of its own after the row is made: its next run, not this one.
    await w.t.run((ctx: any) => ctx.db.patch(task, { codex_profile: "third" }));
    expect((await w.row(row._id)).codex_profile).toBe("work");
    // Without the daemon's word, the stamp would have named the profile the trigger holds now.
    const stamped = await born(w, task, {});
    expect(stamped.codex_profile).toBe("third");
  });

  test("takes no profile from a row that is no Codex run, a name that is no profile id, or a model that is no model id, or from a trigger that is not the caller's own Codex one", () => {
    const base = { agent_type: "codex", codex_profile: "work" };
    expect(bornRunProfile({ ...base, agent_type: "claude_code" }, true)).toEqual({});
    expect(bornRunProfile(base, false)).toEqual({});
    expect(bornRunProfile({ ...base, codex_profile: "Work Home" }, true)).toEqual({});
    expect(bornRunProfile({ ...base, codex_profile_model: "no model!" }, true)).toEqual({ codex_profile: "work", cc_pin_fixed: false });
  });

  test("names no profile on the word of a daemon that names a trigger of someone else's, or one that does not run Codex", async () => {
    const w = await pinWorld([]);
    const others = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.mate, { agent_type: "codex", codex_profile: "work" })));
    expect((await born(w, others, { codex_profile: "work" })).codex_profile).toBeUndefined();
    const claudeTask = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: "claude" })));
    expect((await born(w, claudeTask, { codex_profile: "work" })).codex_profile).toBeUndefined();
  });

  test("takes the profile for a trigger that runs Codex through its definition, even after its owner took the profile off", async () => {
    const w = await pinWorld([]);
    await w.t.run((ctx: any) => ctx.db.insert("agent_definitions", { user_id: w.ids.user, workspace: `user:${w.ids.user}`, short_id: "ad-cx", name: "cx", description: "d", created_at: 1, agent: "codex" }));
    const task = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: undefined, agent_definition: "cx" })));
    expect((await born(w, task, { codex_profile: "work" })).codex_profile).toBe("work");
  });
});

describe("a Codex run parked at a usage limit", () => {
  const parked = (park: Record<string, unknown>) => {
    const now = Date.now();
    const session = {
      _id: "conversations_run", user_id: "users_owner", session_id: "thread-1", agent_type: "codex", agent_task_id: "agent_tasks_t",
      owner_device_id: "mac", updated_at: now - 30_000, pending_api_error: true, pending_api_error_at: now - 30_000, pending_api_error_kind: "limit", ...park,
    };
    const device = {
      _id: "devices_primary", user_id: "users_owner", device_id: "mac", last_seen: now, cc_auto_switch: true, settings: { codex_reset_credit_auto: true },
      codex_accounts: { active_email: "here@example.com", active_since: now - 3_600_000, profiles: [{ name: "here", email: "here@example.com", usage: { fetched_at: now, reset_credits: { available: 2 } } }] },
      cc_accounts: { active_email: "here@example.com", active_since: now - 3_600_000, fleet_store: true, profiles: [{ name: "here", email: "here@example.com", usage: { fetched_at: now - 1_000, session: { percent: 10, resets_at: now + 3_600_000 }, weekly: { percent: 50, resets_at: now + 86_400_000 } } }] },
      cc_auto_switch_state: {} as any,
    };
    const tables: Record<string, any[]> = { devices: [device], conversations: [session], daemon_commands: [], pending_messages: [] };
    const db = makeFakeDb(tables);
    return { tables, run: () => (autoSwitchCheck as any)._handler({ db, scheduler: { async runAt() {}, async runAfter() {} } }, { user_id: "users_owner" }) };
  };

  test("the account recovery never continues the profile's thread, so the next firing is the only run", async () => {
    const profiled = parked({ codex_profile: "work", cc_pin_fixed: false });
    expect(await profiled.run()).toMatchObject({ acted: "nothing_blocked" });
    expect(profiled.tables.daemon_commands).toHaveLength(0);
    expect(profiled.tables.pending_messages).toHaveLength(0);
    // The same park with no profile is the machine's own login's, which the recovery does act on.
    const own = parked({});
    expect(await own.run()).toMatchObject({ acted: "redeem_reset_credit" });
    expect(own.tables.daemon_commands).toHaveLength(1);
  });

  test("the next claim hands no parked session to resume: it starts a new thread on the same profile", async () => {
    const w = await pinWorld([]);
    const id = await codexTask(w, { parked_run_session_uuid: "thread-1", last_run_failed: true });
    const view = await claim(w, id, { run_pins: true, profile_pins: true, codex_profile_runs: true });
    expect(view.parked_run_session_uuid).toBeUndefined();
    expect(view.codex_profile).toBe("work");
  });
});
