// What a claim hands a daemon, and who may take it: the pins of the run about to start or resume, the same on a first
// claim and a retried one, what an older daemon is refused, and what a firing that launches nothing leaves behind.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { OLD_DAEMON_PIN_ERROR } from "@codecast/shared/contracts/triggerAgent";
import { T0, TOKEN, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const PARKED = "11111111-2222-3333-4444-555555555555";
const run = { session_id: PARKED, cc_account: "work", cc_pin_fixed: true, cc_account_auto: false };
const claim = (w: any, id: any, extra: Record<string, unknown> = {}, daemon = "d1") => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: id, daemon_id: daemon, ...extra });
const parkedTask = (w: any, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { parked_run_session_uuid: PARKED, ...extra })));
const define = (w: any, name: string, fields: Record<string, unknown>) =>
  w.t.run((ctx: any) => ctx.db.insert("agent_definitions", { user_id: w.ids.user, workspace: `user:${w.ids.user}`, short_id: `ad-${name}`, name, description: "d", created_at: 1, ...fields }));

describe("a retried claim", () => {
  test("hands back the pins the first answer held, the parked run's and not the trigger's", async () => {
    const w = await pinWorld([run]);
    const id = await parkedTask(w, { cc_account: "other" });
    const first = await claim(w, id, { run_pins: true });
    const retry = await claim(w, id, { run_pins: true });
    expect(first.cc_account).toBe("work");
    expect(retry).toMatchObject({ cc_account: "work", parked_run_session_uuid: PARKED });
  });
});

describe("a daemon older than the pins", () => {
  test("is refused a parked run whose session is pinned, though the trigger itself holds no pin", async () => {
    const w = await pinWorld([run]);
    const id = await parkedTask(w);
    expect(await claim(w, id)).toBeNull();
    expect((await w.row(id)).last_run_summary).toBe(`Failed: ${OLD_DAEMON_PIN_ERROR}`);
    expect((await claim(w, id, { run_pins: true })).cc_account).toBe("work");
  });

  test("still resumes a parked run that began unpinned, even when the trigger has been pinned since", async () => {
    const w = await pinWorld([{ session_id: PARKED }]);
    const id = await parkedTask(w, { cc_account: "added-later" });
    // The run resumes unpinned, so there is nothing a daemon without pins could get wrong.
    const claimed = await claim(w, id);
    expect(claimed).toMatchObject({ parked_run_session_uuid: PARKED });
    expect(claimed.cc_account).toBeUndefined();
  });

  test("is refused a trigger whose definition is read-only on a client without the fence, and one with limits it cannot hold", async () => {
    const w = await pinWorld([]);
    await define(w, "scout", { agent: "codex", mode: "propose" });
    const readOnly = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: undefined, agent_definition: "scout" })));
    expect(await claim(w, readOnly)).toBeNull();
    expect((await w.row(readOnly)).last_run_summary).toContain("older than this trigger");
    await define(w, "builder", { agent: "codex", mode: "apply" });
    const applying = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-2", agent_type: undefined, agent_definition: "builder" })));
    expect(await claim(w, applying)).not.toBeNull();
    // A codex row that was read-only before definitions existed still runs for the old daemon, until a definition limits it.
    const legacy = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-3", agent_type: "codex", mode: "propose" })));
    expect(await claim(w, legacy)).not.toBeNull();
    const limited = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-4", agent_type: "codex", mode: "propose", agent_definition: "scout" })));
    expect(await claim(w, limited)).toBeNull();
  });
});

describe("a firing that launches nothing", () => {
  test("a precheck skip drops the parked session, so the next firing starts new and unpinned triggers do not resume the old one", async () => {
    const w = await pinWorld([]);
    const id = await parkedTask(w, { schedule_type: "recurring", interval_ms: 86_400_000, precheck: "false" });
    await claim(w, id, { run_pins: true });
    expect(await w.t.mutation(api.agentTasks.skipTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", command: "false", timed_out: false, duration_ms: 1, reason: "nothing to do" })).toBe(true);
    expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
    await w.t.run((ctx: any) => ctx.db.patch(id, { run_at: T0 - 1 }));
    expect((await claim(w, id, { run_pins: true })).parked_run_session_uuid).toBeUndefined();
  });
});

describe("a parked run whose trigger changed agent meanwhile", () => {
  test("is not resumed: the claim answers the new agent's pins, with no parked session, and the row forgets it", async () => {
    const w = await pinWorld([run]);
    const id = await parkedTask(w, { agent_type: "codex", cc_account: undefined });
    const claimed = await claim(w, id, { run_pins: true });
    expect(claimed.parked_run_session_uuid).toBeUndefined();
    expect(claimed.cc_account).toBeUndefined();
    expect((await w.row(id)).parked_run_session_uuid).toBeUndefined();
    // A claude trigger keeps resuming it.
    const same = await parkedTask(w, { short_id: "tr-2", agent_type: "claude", cc_account: undefined });
    expect(await claim(w, same, { run_pins: true })).toMatchObject({ parked_run_session_uuid: PARKED, cc_account: "work" });
  });
});
