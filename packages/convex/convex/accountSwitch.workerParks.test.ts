import { describe, expect, test } from "bun:test";
import { autoSwitchCheck, throttleContinueCheck } from "./accountSwitch";
import { makeFakeDb } from "./testDb";

// An orchestrator waiting on a workflow: its workers run inside its process
// and hit the limit, the orchestrator itself never parks (2026-10-04, jx7e4fy).
function fixture(opts: { fleetStore?: boolean } = {}) {
  const now = Date.now();
  const usage = (percent: number) => ({
    fetched_at: now - 1_000,
    session: { percent: 10, resets_at: now + 3_600_000 },
    weekly: { percent, resets_at: now + 86_400_000 },
  });
  const device = {
    _id: "devices_primary", user_id: "users_owner", device_id: "mac", last_seen: now,
    cc_auto_switch: true,
    cc_accounts: {
      active_email: "spent@example.com", active_since: now - 3_600_000,
      ...(opts.fleetStore === false ? {} : { fleet_store: true }),
      profiles: [
        { name: "spent", email: "spent@example.com", usage: usage(100) },
        { name: "roomy", email: "roomy@example.com", usage: usage(20) },
      ],
    },
    cc_auto_switch_state: {} as any,
  };
  const parent = {
    _id: "conversations_parent", user_id: "users_owner", session_id: "s-parent", agent_type: "claude_code",
    owner_device_id: "mac", updated_at: now - 60_000, model: "claude-opus-5-5",
  };
  const worker = (id: string) => ({
    _id: id, user_id: "users_owner", session_id: `s-${id}`, agent_type: "claude_code", owner_device_id: "mac",
    is_subagent: true, runs_in_parent: true, parent_conversation_id: parent._id, model: "claude-opus-5-5",
    pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 30_000, updated_at: now - 30_000,
  });
  const tables: Record<string, any[]> = {
    devices: [device], conversations: [parent, worker("conversations_w1"), worker("conversations_w2")],
    daemon_commands: [], pending_messages: [],
  };
  const db = makeFakeDb(tables);
  const scheduler = { async runAt() {}, async runAfter() {} };
  const run = () => (autoSwitchCheck as any)._handler({ db, scheduler }, { user_id: "users_owner" });
  return { now, device, tables, db, run, row: (id: string) => tables.conversations.find((c) => c._id === id) };
}

describe("workers parked on a limit recover through their parent", () => {
  test("worker-only parks switch the fleet and send the continue to the parent", async () => {
    const f = fixture();
    expect(await f.run()).toMatchObject({ acted: "switch", profile: "roomy", conversations: 1 });
    const args = JSON.parse(f.tables.daemon_commands[0].args);
    // The parent restarts onto the store: its process holds the spent account.
    expect(args).toMatchObject({ profile: "roomy", conversation_ids: ["conversations_parent"] });
    // The workers leave the blocked set once acted on; the parent row is never marked parked.
    expect(f.row("conversations_w1").pending_api_error).toBe(false);
    expect(f.row("conversations_w2").pending_api_error).toBe(false);
    expect(f.row("conversations_parent").pending_api_error).toBeUndefined();
  });

  test("a parent held to its trigger's pin is not recovered through its workers, and a parent with none is", async () => {
    const pinned = fixture();
    Object.assign(pinned.row("conversations_parent"), { cc_account: "spent", cc_pin_fixed: true });
    expect(await pinned.run()).toMatchObject({ acted: "nothing_blocked" });
    expect(pinned.tables.daemon_commands).toHaveLength(0);
    expect(pinned.row("conversations_parent").cc_pin_fixed).toBe(true);
    const free = fixture();
    expect(await free.run()).toMatchObject({ acted: "switch" });
  });

  test("workers stay blocked through a cooldown so the follow-up pass still sees them", async () => {
    const f = fixture();
    f.device.cc_auto_switch_state = { last_action_at: f.now - 30_000, last_action: "switch:spent" };
    expect(await f.run()).toMatchObject({ acted: "cooldown" });
    expect(f.row("conversations_w1").pending_api_error).toBe(true);
  });

  test("a parent parked on its own carries the recovery, and its workers are dismissed as before", async () => {
    const f = fixture();
    Object.assign(f.row("conversations_parent"), { pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: f.now - 20_000 });
    expect(await f.run()).toMatchObject({ acted: "switch", conversations: 1 });
    expect(JSON.parse(f.tables.daemon_commands[0].args).conversation_ids).toEqual(["conversations_parent"]);
    expect(f.row("conversations_w1").pending_api_error).toBe(false);
  });

  test("off the fleet store a switch would restart the parent and kill its workers, so workers are dismissed", async () => {
    const f = fixture({ fleetStore: false });
    expect(await f.run()).toMatchObject({ acted: "nothing_blocked" });
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  // A `cast spawn --subagent` worker is nested by its link but runs its own
  // process: its parent cannot redo its work, so it restarts as itself.
  test("a worker with its own process is revived as itself, never routed to its parent", async () => {
    const f = fixture();
    for (const id of ["conversations_w1", "conversations_w2"]) Object.assign(f.row(id), { runs_in_parent: false });
    expect(await f.run()).toMatchObject({ acted: "switch", profile: "roomy", conversations: 2 });
    expect([...JSON.parse(f.tables.daemon_commands[0].args).conversation_ids].sort()).toEqual(["conversations_w1", "conversations_w2"]);
    expect(JSON.stringify(f.tables.daemon_commands)).not.toContain("conversations_parent");
  });

  // A row from before runs_in_parent answers by the legacy rule: an agent-<hex>
  // transcript runs in its parent, a uuid session with a parent link does not.
  test("legacy rows fall back to their session id", async () => {
    const f = fixture();
    Object.assign(f.row("conversations_w1"), { runs_in_parent: undefined, session_id: "agent-a1b2c3d4e5f6" });
    Object.assign(f.row("conversations_w2"), { runs_in_parent: undefined, session_id: "0b6e2c1a-5d2f-4c1e-9a7b-3f2e1d0c9b8a" });
    expect(await f.run()).toMatchObject({ acted: "switch", profile: "roomy" });
    expect([...JSON.parse(f.tables.daemon_commands[0].args).conversation_ids].sort()).toEqual(["conversations_parent", "conversations_w2"]);
  });
});

// A workflow run's stations nest under the run's log (parent_session), so a
// station parked on a limit looked like a worker whose parent could take its
// place. The log has no agent: the continue woke a fresh one in it that
// explored and asked what it was for (jx73gnf, jx78264, 2026-10-23).
describe("a workflow run's log is never revived", () => {
  test("stations parked under a run log are continued as themselves, never the log", async () => {
    const f = fixture();
    for (const id of ["conversations_w1", "conversations_w2"]) Object.assign(f.row(id), { runs_in_parent: false });
    Object.assign(f.row("conversations_parent"), { is_workflow_primary: true, workflow_run_id: "workflow_runs_1", session_id: "wf-workflow_runs_1" });
    expect(await f.run()).toMatchObject({ acted: "switch", profile: "roomy", conversations: 2 });
    const args = JSON.parse(f.tables.daemon_commands[0].args);
    // Each station is a process of its own: it restarts onto the store and gets the continue.
    expect(args).toMatchObject({ profile: "roomy" });
    expect([...args.conversation_ids].sort()).toEqual(["conversations_w1", "conversations_w2"]);
    expect(JSON.stringify(f.tables.daemon_commands)).not.toContain("conversations_parent");
    expect(f.tables.pending_messages).toHaveLength(0);
  });

  test("a run log carrying a limit flag of its own is not in the blocked set", async () => {
    const f = fixture();
    f.tables.conversations.splice(1);
    Object.assign(f.row("conversations_parent"), {
      is_workflow_primary: true, session_id: "wf-workflow_runs_1", pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: f.now - 20_000,
    });
    expect(await f.run()).toMatchObject({ acted: "nothing_blocked" });
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("a real session that hosted a run is still revived", async () => {
    const f = fixture();
    f.tables.conversations.splice(1);
    Object.assign(f.row("conversations_parent"), {
      is_workflow_primary: true, pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: f.now - 20_000,
    });
    expect(await f.run()).toMatchObject({ acted: "switch", conversations: 1 });
    expect(JSON.parse(f.tables.daemon_commands[0].args).conversation_ids).toEqual(["conversations_parent"]);
  });
});

// A pass that leaves a parked station out must not clear its park: the run waits on the flag, and a cleared flag
// read the hand stopped on its limit as one that finished. Eleven onefix correctness reviews on Codex passed on
// nothing but Codex's limit reply, and their changes went to a person to approve (2026-11-14).
describe("a parked workflow station keeps its park until it is revived as itself", () => {
  // A station runs a process of its own under the run's log.
  const asRunLog = (f: ReturnType<typeof fixture>) => {
    for (const id of ["conversations_w1", "conversations_w2"]) Object.assign(f.row(id), { runs_in_parent: false });
    return Object.assign(f.row("conversations_parent"), { is_workflow_primary: true, workflow_run_id: "workflow_runs_1", session_id: "wf-workflow_runs_1" });
  };

  test("a Codex station parked on its limit stays parked for the Codex pass", async () => {
    const f = fixture();
    asRunLog(f);
    for (const id of ["conversations_w1", "conversations_w2"]) Object.assign(f.row(id), { agent_type: "codex", model: "gpt-5.5" });
    // No Codex inventory here, so the Codex pass books its re-check at Codex's own reset.
    expect(await f.run()).toMatchObject({ acted: "exhausted" });
    expect(f.row("conversations_w1").pending_api_error).toBe(true);
    expect(f.row("conversations_w2").pending_api_error).toBe(true);
    expect(JSON.stringify(f.tables.daemon_commands)).not.toContain("conversations_parent");
  });

  test("the throttle check leaves a parked station alone and dismisses a plain worker", async () => {
    const f = fixture();
    asRunLog(f);
    const other = { _id: "conversations_lead", user_id: "users_owner", session_id: "s-lead", agent_type: "claude_code", owner_device_id: "mac", updated_at: f.now - 60_000 };
    const worker = { ...f.row("conversations_w2"), _id: "conversations_plain", session_id: "s-plain", parent_conversation_id: other._id, runs_in_parent: true };
    f.tables.conversations.push(other, worker);
    const result = await (throttleContinueCheck as any)._handler({ db: f.db, scheduler: { async runAt() {}, async runAfter() {} } }, { user_id: "users_owner" });
    expect(result).toMatchObject({ dismissed: 1 });
    expect(f.row("conversations_w1").pending_api_error).toBe(true);
    expect(f.row("conversations_w2").pending_api_error).toBe(true);
    expect(f.row("conversations_plain").pending_api_error).toBe(false);
  });

  test("off the fleet store a station is still revived as itself", async () => {
    const f = fixture({ fleetStore: false });
    asRunLog(f);
    expect(await f.run()).toMatchObject({ acted: "switch", profile: "roomy", conversations: 2 });
    expect([...JSON.parse(f.tables.daemon_commands[0].args).conversation_ids].sort()).toEqual(["conversations_w1", "conversations_w2"]);
    expect(f.row("conversations_w1").pending_api_error).toBe(true);
  });

  test("a station killed with its run is never revived", async () => {
    const f = fixture();
    asRunLog(f);
    Object.assign(f.row("conversations_w1"), { inbox_killed_at: f.now - 10_000 });
    expect(await f.run()).toMatchObject({ acted: "switch", conversations: 1 });
    expect(JSON.parse(f.tables.daemon_commands[0].args).conversation_ids).toEqual(["conversations_w2"]);
  });
});
