// What a claim hands a daemon, and who may take it: the pins of the run about to start or resume, the same on a first
// claim and a retried one, what an older daemon is refused, and what a firing that launches nothing leaves behind.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { OLD_DAEMON_PIN_ERROR } from "@codecast/shared/contracts/triggerAgent";
import { insertTask } from "./lib/triggerInsert";
import { T0, TOKEN, atLimit, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const PARKED = "11111111-2222-3333-4444-555555555555";
const run = { session_id: PARKED, cc_account: "work", cc_pin_fixed: true, cc_account_auto: false, ...atLimit };
const claim = (w: any, id: any, extra: Record<string, unknown> = {}, daemon = "d1") => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: id, daemon_id: daemon, ...extra });
const parkedTask = (w: any, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { parked_run_session_uuid: PARKED, ...extra })));
const define = (w: any, name: string, fields: Record<string, unknown>) =>
  w.t.run((ctx: any) => ctx.db.insert("agent_definitions", { user_id: w.ids.user, workspace: `user:${w.ids.user}`, short_id: `ad-${name}`, name, description: "d", created_at: 1, ...fields }));

describe("the poll of a daemon older than the pins", () => {
  const poll = async (w: any, extra: Record<string, unknown> = {}) => ((await w.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN, limit: 10, ...extra })) as any[]).map((t) => t.title);

  test("is handed the runs it can start first, each refused one behind them once, and then never again", async () => {
    const w = await pinWorld([]);
    const add = (title: string, i: number, extra: Record<string, unknown> = {}) => w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { title, short_id: `tr-${title}`, run_at: T0 - 100_000 + i, ...extra })));
    const refused: any[] = [];
    for (let i = 0; i < 12; i++) refused.push(await add(`pinned${i}`, i, { cc_account: "work" }));
    await add("plain", 50);
    const first = await poll(w);
    expect(first[0]).toBe("plain");
    expect(first).toHaveLength(11); // the refused have a window of their own
    // What it does with each: a claim, which is refused and says why on the trigger.
    for (const id of refused.slice(0, 10)) expect(await claim(w, id)).toBeNull();
    expect(await poll(w)).toEqual(["plain", "pinned10", "pinned11"]);
    for (const id of refused.slice(10)) await claim(w, id);
    expect(await poll(w)).toEqual(["plain"]);
    expect((await w.row(refused[11])).last_run_summary).toBe(`Failed: ${OLD_DAEMON_PIN_ERROR}`);
    // An updated machine still finds them due, oldest first.
    expect((await poll(w, { run_pins: true })).slice(0, 2)).toEqual(["pinned0", "pinned1"]);
  });
});

describe("a retried claim", () => {
  test("hands back the run's own pins, from the one place the first answer took them", async () => {
    const w = await pinWorld([run]);
    const id = await parkedTask(w, { cc_account: "work" });
    const first = await claim(w, id, { run_pins: true });
    // The first answer was lost and the owner has since moved the pin: the retry is the owner's, as the next claim would be.
    await w.t.run((ctx: any) => ctx.db.patch(id, { cc_account: "spare" }));
    const retry = await claim(w, id, { run_pins: true });
    expect(first).toMatchObject({ cc_account: "work", parked_run_session_uuid: PARKED });
    expect(retry.cc_account).toBe("spare");
    expect(retry.parked_run_session_uuid).toBeUndefined();
  });
});

describe("a daemon older than the pins", () => {
  test("is refused a parked run held to a pin, and not one whose pin the owner took off", async () => {
    const w = await pinWorld([run]);
    const pinned = await parkedTask(w, { cc_account: "work" });
    expect(await claim(w, pinned)).toBeNull();
    expect((await w.row(pinned)).last_run_summary).toBe(`Failed: ${OLD_DAEMON_PIN_ERROR}`);
    expect((await claim(w, pinned, { run_pins: true })).cc_account).toBe("work");
    const unpinned = await parkedTask(w, { short_id: "tr-2", cc_account: undefined });
    expect(await claim(w, unpinned)).not.toBeNull();
  });

  test("resumes a run a person moved off the pin on the account that run holds, and an older daemon, which cannot launch on it, is refused", async () => {
    const w = await pinWorld([{ session_id: PARKED, cc_account: "spare", cc_account_auto: false, ...atLimit }]);
    const id = await parkedTask(w, { cc_account: "work" });
    expect(await claim(w, id, { run_pins: true })).toMatchObject({ parked_run_session_uuid: PARKED, cc_account: "spare" });
    // It would otherwise resume on the machine's login, which is not where the person put it.
    const old = await parkedTask(w, { short_id: "tr-2", cc_account: "work" });
    expect(await claim(w, old)).toBeNull();
    expect((await w.row(old)).last_run_summary).toBe(`Failed: ${OLD_DAEMON_PIN_ERROR}`);
  });


  test("is refused a trigger whose definition is read-only on a client without the fence, and one with limits it cannot hold", async () => {
    const w = await pinWorld([]);
    await define(w, "scout", { agent: "codex", mode: "propose" });
    const readOnly = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: undefined, agent_definition: "scout" })));
    expect(await claim(w, readOnly)).toBeNull();
    expect((await w.row(readOnly)).last_run_summary).toContain("older than this trigger");
    await define(w, "builder", { agent: "codex", mode: "apply" });
    // Codex named by the definition alone, or stored in another spelling: the old daemon's script would be Claude's.
    for (const agent_type of [undefined, "Codex", " codex"]) {
      const applying = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-2", agent_type, agent_definition: "builder" })));
      expect(await claim(w, applying)).toBeNull();
      expect((await w.row(applying)).last_run_summary).toBe(`Failed: ${OLD_DAEMON_PIN_ERROR}`);
      expect(await claim(w, applying, { run_pins: true })).not.toBeNull();
    }
    const stored = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-5", agent_type: "codex", agent_definition: "builder" })));
    expect(await claim(w, stored)).not.toBeNull();
    // A codex row that was read-only before definitions existed still runs for the old daemon, until a definition limits it.
    const legacy = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-3", agent_type: "codex", mode: "propose" })));
    expect(await claim(w, legacy)).not.toBeNull();
    const limited = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-4", agent_type: "codex", mode: "propose", agent_definition: "scout" })));
    expect(await claim(w, limited)).toBeNull();
  });
});

describe("a trigger moved to another machine after the old one read the queue", () => {
  test("is not claimed there, and stays due for the machine it is bound to now", async () => {
    const w = await pinWorld([]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { created_device_id: "old-mac" })));
    await w.t.run((ctx: any) => ctx.db.patch(id, { created_device_id: "new-mac" }));
    const before = await w.row(id);
    expect(await claim(w, id, { run_pins: true, device_id: "old-mac" })).toBeNull();
    expect(await w.row(id)).toEqual(before);
    expect(await claim(w, id, { run_pins: true, device_id: "new-mac" }, "d2")).toMatchObject({ created_device_id: "new-mac", status: "running" });
  });

  test("a trigger bound to no machine goes to whichever asks, and a daemon that does not say its machine claims as before", async () => {
    const w = await pinWorld([]);
    const free = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user)));
    expect(await claim(w, free, { run_pins: true, device_id: "any" })).not.toBeNull();
    const bound = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-2", created_device_id: "new-mac" })));
    expect(await claim(w, bound, { run_pins: true })).not.toBeNull();
  });
});

describe("a trigger whose definition is gone", () => {
  test("is refused to an older daemon, which would run it without the definition and the read-only mode it set, and the log says why", async () => {
    const w = await pinWorld([]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_definition: "vanished" })));
    expect(await claim(w, id)).toBeNull();
    expect((await w.row(id)).last_run_summary).toBe('Failed: agent definition "vanished" no longer exists. Restore it, or point the trigger at another with cast trigger update');
  });

  test("is claimed by a daemon that honors pins, which fails the run itself with the same reason, and by an older one while the definition is there", async () => {
    const w = await pinWorld([]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_definition: "vanished" })));
    expect(await claim(w, id, { run_pins: true })).not.toBeNull();
    await define(w, "scout", { mode: "apply" });
    const present = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-2", agent_definition: "scout" })));
    expect(await claim(w, present)).not.toBeNull();
  });
});

describe("a trigger written by any path", () => {
  const made = (w: any, args: Record<string, unknown>) => w.t.run((ctx: any) => insertTask(ctx, w.ids.user, { title: "t", prompt: "p", schedule_type: "once", run_at: T0, ...args } as any));

  test("is checked for what its client can hold where the row is inserted, not only by the mutation that asked", async () => {
    const w = await pinWorld([]);
    await expect(made(w, { agent_type: "codex", cc_account: "work" })).rejects.toThrow(/take no Claude account/);
    await expect(made(w, { agent_type: "codex", mode: "propose" })).rejects.toThrow(/cannot be fenced read-only/);
    await expect(made(w, { agent_type: "claude", cc_account: "work" })).resolves.toBeTruthy();
  });
});

describe("a firing that launches nothing", () => {
  test("a precheck skip keeps the parked session, which the next firing takes up", async () => {
    const w = await pinWorld([]);
    const id = await parkedTask(w, { schedule_type: "recurring", interval_ms: 86_400_000, precheck: "false" });
    await claim(w, id, { run_pins: true });
    const parked = (await w.row(id)).parked_run_session_uuid;
    expect(parked).toBeDefined();
    expect(await w.t.mutation(api.agentTasks.skipTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", command: "false", timed_out: false, duration_ms: 1, reason: "nothing to do" })).toBe(true);
    expect(await w.row(id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: parked });
    await w.t.run((ctx: any) => ctx.db.patch(id, { run_at: T0 - 1 }));
    expect((await claim(w, id, { run_pins: true })).parked_run_session_uuid).toBe(parked);
  });
});
