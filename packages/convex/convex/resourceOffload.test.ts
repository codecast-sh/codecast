import { expect, test, setDefaultTimeout } from "bun:test";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import schema from "./schema";
import { storeResourceSnapshot } from "./machineResources";
import { settleLateResume } from "./lib/migrationReissue";
import { landedStage } from "@codecast/shared/contracts/moveRehearsal";
import type { MachineResourceSnapshot } from "@codecast/shared/contracts";

setDefaultTimeout(60_000);

const start = makeFunctionReference<"mutation">("resourceOffload:start");
const preflight = makeFunctionReference<"query">("resourceOffload:preflight");
const modules = {
  "./dispatch.ts": () => import("./dispatch"), "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"), "./resourceOffload.ts": () => import("./resourceOffload"), "./sessionMigrations.ts": () => import("./sessionMigrations"), "./moveRehearsals.ts": () => import("./moveRehearsals"),
};
async function setup() {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const data = await t.run(async ctx => {
    const user = await ctx.db.insert("users", {});
    const other = await ctx.db.insert("users", {});
    await ctx.db.insert("devices", { user_id: user, device_id: "mac", label: "Mac", platform: "darwin", last_seen: now });
    const target = await ctx.db.insert("devices", { user_id: user, device_id: "linux", label: "Linux", platform: "linux", is_remote: true, last_seen: now });
    const conv = await ctx.db.insert("conversations", { user_id: user, session_id: "s1", owner_device_id: "mac", agent_type: "claude_code", status: "active", is_private: true, message_count: 1, started_at: now, updated_at: now });
    const snapshot: MachineResourceSnapshot = { version: 1, deviceId: "mac", platform: "darwin", sample: { at: now, memoryTotal: 10000, memoryAvailable: 5000, memoryAvailableIsEstimate: true, pressure: "normal", load1: 100, logicalCpus: 8, processCount: 1 }, processes: [{ pid: 123, ppid: 1, name: "claude", kind: "agent", cpu: 20, rss: 100, sessionId: "s1" }], groups: [{ kind: "agent", cpu: 20, rss: 100, processCount: 1 }], omittedProcessCount: 0, collectionDurationMs: 1, limitations: [] };
    await storeResourceSnapshot(ctx, user, snapshot, now);
    return { user, other, conv, target, snapshot };
  });
  const args = { source_device_id: "mac", wait_for_idle_ms: 60_000, selections: [{ conversation_id: data.conv, session_id: "s1", destination_id: "linux", attested: [] as string[] }] };
  return { t, authed: t.withIdentity({ subject: data.user }), args, ...data };
}

test("authenticated preflight writes nothing; attested start produces only safe batches", async () => {
  const { t, authed, args, other } = await setup();
  await expect(t.mutation(start, args)).rejects.toThrow("Authentication required");
  await expect(t.withIdentity({ subject: other }).mutation(start, args)).rejects.toThrow("source laptop");
  const preview = await authed.query(preflight, args);
  expect(preview.checks[0].blockers).toEqual([]);
  expect(preview.checks[0].pending.length).toBeGreaterThan(0);
  expect(await t.run(ctx => ctx.db.query("migration_batches").collect())).toEqual([]);
  await expect(authed.mutation(start, args)).rejects.toThrow("Confirm:");
  args.selections[0].attested = preview.checks[0].pending;
  const run = await authed.mutation(start, args);
  expect(run.batches).toHaveLength(1);
  await expect(authed.mutation(start, args)).rejects.toThrow("queued or active move");
  expect((await t.run(ctx => ctx.db.query("migration_batches").collect()))[0].interrupt_on_timeout).toBe(false);
  expect((await t.run(ctx => ctx.db.query("session_migrations").collect()))[0].status).toBe("queued");
});

test("a pin or host failure after preview cannot be overridden by attestations", async () => {
  const { t, authed, args, conv, target } = await setup();
  args.selections[0].attested = (await authed.query(preflight, args)).checks[0].pending;
  await t.run(ctx => ctx.db.patch(conv, { inbox_pinned_at: Date.now() }));
  await expect(authed.mutation(start, args)).rejects.toThrow("Pinned");
  await t.run(async ctx => {
    await ctx.db.patch(conv, { inbox_pinned_at: undefined });
    await ctx.db.patch(target, { host_readiness: { at: Date.now(), setup: { ok: false, error: "service failed" } } });
  });
  await expect(authed.mutation(start, args)).rejects.toThrow("Host setup failed");
  expect(await t.run(ctx => ctx.db.query("migration_batches").collect())).toEqual([]);
});

test("stale resource evidence and duplicate selections cannot start a transfer", async () => {
  const { t, authed, args } = await setup();
  await expect(authed.mutation(start, { ...args, selections: [...args.selections, ...args.selections] })).rejects.toThrow("once");
  await t.run(async ctx => {
    const report = (await ctx.db.query("machine_resources").collect())[0];
    await ctx.db.patch(report._id, { received_at: Date.now() - 300000 });
  });
  await expect(authed.mutation(start, args)).rejects.toThrow("The laptop last reported its resources 5 min ago");
});

test("live children and combined destination memory prevent unsafe bulk starts", async () => {
  const { t, authed, args, conv, user, snapshot } = await setup();
  const child = await t.run(ctx => ctx.db.insert("conversations", { user_id: user, session_id: "child", parent_conversation_id: conv, is_subagent: true, agent_type: "claude_code", status: "active", is_private: true, message_count: 0, started_at: Date.now(), updated_at: Date.now() }));
  // A child row with no process of its own (a Task subagent that ran inside the parent) moves with it.
  expect((await authed.query(preflight, args)).checks[0].blockers.join()).not.toContain("unfinished subagents");
  await t.run(async ctx => {
    const report = (await ctx.db.query("machine_resources").collect())[0];
    await ctx.db.patch(report._id, { snapshot: { ...snapshot, processes: [...snapshot.processes, { ...snapshot.processes[0], pid: 200, sessionId: "child" }] } });
  });
  expect((await authed.query(preflight, args)).checks[0].blockers.join()).toContain("unfinished subagents");
  const second = await t.run(async ctx => {
    await ctx.db.patch(child, { status: "completed" });
    const second = await ctx.db.insert("conversations", { user_id: user, session_id: "s2", owner_device_id: "mac", agent_type: "claude_code", status: "active", is_private: true, message_count: 1, started_at: Date.now(), updated_at: Date.now() });
    const report = (await ctx.db.query("machine_resources").collect())[0];
    await ctx.db.patch(report._id, { snapshot: { ...snapshot, processes: [...snapshot.processes, { ...snapshot.processes[0], pid: 124, sessionId: "s2" }] } });
    await storeResourceSnapshot(ctx, user, { ...snapshot, deviceId: "linux", platform: "linux", processes: [], sample: { ...snapshot.sample, memoryAvailable: 150 } });
    return second;
  });
  args.selections.push({ conversation_id: second, session_id: "s2", destination_id: "linux", attested: [] });
  const preview = await authed.query(preflight, args);
  expect(preview.checks.every((c: any) => c.blockers.some((b: string) => b.includes("selected group")))).toBe(true);
  expect(await t.run(ctx => ctx.db.query("migration_batches").collect())).toEqual([]);
});


test("one session that fails its checks stays with its own reason while the rest of the batch moves", async () => {
  const { t, authed, args, conv, user, snapshot } = await setup();
  const second = await t.run(async ctx => {
    await ctx.db.insert("conversations", { user_id: user, session_id: "child", parent_conversation_id: conv, is_subagent: true, agent_type: "claude_code", status: "active", is_private: true, message_count: 0, started_at: Date.now(), updated_at: Date.now() });
    const second = await ctx.db.insert("conversations", { user_id: user, session_id: "s2", owner_device_id: "mac", agent_type: "claude_code", status: "active", is_private: true, message_count: 1, started_at: Date.now(), updated_at: Date.now() });
    const report = (await ctx.db.query("machine_resources").collect())[0];
    await ctx.db.patch(report._id, { snapshot: { ...snapshot, processes: [...snapshot.processes, { ...snapshot.processes[0], pid: 124, sessionId: "s2" }, { ...snapshot.processes[0], pid: 125, sessionId: "child" }] } });
    return second;
  });
  args.selections.push({ conversation_id: second, session_id: "s2", destination_id: "linux", attested: [] });
  const pending = (await authed.query(preflight, args)).checks.map((c: any) => c.pending);
  args.selections.forEach((s, i) => { s.attested = pending[i]; });
  const result = await authed.mutation(start, { ...args, client_batch_id: "rb_mixed", batch_ids: [{ destination_id: "linux", batch_id: "mg-mixed123" }] });
  expect(result.error).toBeUndefined();
  const rows = await t.run(ctx => ctx.db.query("session_migrations").collect());
  expect(rows.map(r => [r.session_id, r.status, r.error ?? null])).toEqual([["s2", "queued", null], ["s1", "failed", "This session has unfinished subagents"]]);
  expect(await t.run(ctx => ctx.db.query("migration_batches").collect())).toHaveLength(1);
  expect(await t.run(ctx => ctx.db.query("daemon_commands").collect())).toHaveLength(1);
});

test("an older runner cannot claim destination continuation before resume executes", async () => {
  const { t, authed, args } = await setup();
  args.selections[0].attested = (await authed.query(preflight, args)).checks[0].pending;
  await authed.mutation(start, args);
  const migration = await t.run(async ctx => {
    const row = (await ctx.db.query("session_migrations").collect())[0];
    await ctx.db.patch(row._id, { status: "resuming" });
    return row._id;
  });
  const confirm = makeFunctionReference<"mutation">("sessionMigrations:confirmSession");
  expect(await authed.mutation(confirm, { migration_id: migration, ok: true })).toMatchObject({ status: "failed" });
  expect((await t.run(ctx => ctx.db.get(migration)))?.error).toContain("continuation was not confirmed");
});

test("a Run here whose resume is pending stays landed through the real confirm, and settles when the resume reports", async () => {
  const { t, authed, user, conv } = await setup();
  const confirm = makeFunctionReference<"mutation">("sessionMigrations:confirmSession");
  const now = Date.now();
  const land = (resume: Record<string, unknown>, interrupt_on_timeout = false) => t.run(async ctx => {
    const batch_id = `mg-${Math.random().toString(36).slice(2, 10)}`;
    const command = await ctx.db.insert("daemon_commands", { user_id: user, command: "resume_session", args: JSON.stringify({ conversation_id: conv }), created_at: now, target_device_id: "mac", ...resume } as any);
    await ctx.db.insert("migration_batches", { user_id: user, batch_id, to_device_id: "mac", wait_for_idle_ms: 600_000, interrupt_on_timeout, concurrency: 1, executor_device_ids: ["mac"], created_at: now, updated_at: now } as any);
    const id = await ctx.db.insert("session_migrations", { user_id: user, batch_id, position: 0, conversation_id: conv, session_id: "s1", direction: "to_local", from_device_id: "linux", to_device_id: "mac", executor_device_id: "mac", status: "resuming", attempt: 1, resume_command_id: command, created_at: now, updated_at: now } as any);
    return { id, command };
  });
  const read = (id: any) => t.run(ctx => ctx.db.get(id)) as Promise<any>;
  const unclaimed = await land({});
  const stage = landedStage("Mac", false);
  expect(await authed.mutation(confirm, { migration_id: unclaimed.id, ok: true, stage })).toMatchObject({ status: "done" });
  expect(await read(unclaimed.id)).toMatchObject({ status: "done", stage });
  // A runner that claims it runs there is corrected from the command itself.
  const claimed = await land({ claimed_at: now, executed_at: now, error: "expired_ttl" });
  await authed.mutation(confirm, { migration_id: claimed.id, ok: true, stage: "running on Mac" });
  expect((await read(claimed.id)).stage).toBe(landedStage("the destination", true));
  await t.run(async ctx => settleLateResume(ctx, (await ctx.db.get(claimed.command))!));
  expect(await read(claimed.id)).toMatchObject({ status: "done", stage: "running on the destination" });
  const refused = await land({ executed_at: now, error: "No local checkout" });
  expect(await authed.mutation(confirm, { migration_id: refused.id, ok: true })).toMatchObject({ status: "failed" });
  // The runner last saw it starting. The refusal counts whether it comes before the confirmation or after, on either kind of move.
  const error = "moved, but the resume there failed: No local checkout";
  for (const interrupts of [true, false]) for (const refusedFirst of [true, false]) {
    const move = await land({ claimed_at: now }, interrupts);
    const refuse = () => t.run(async ctx => {
      await ctx.db.patch(move.command, { executed_at: now, error: "No local checkout" });
      await settleLateResume(ctx, (await ctx.db.get(move.command))!, now, "No local checkout");
    });
    if (refusedFirst) await refuse();
    expect(await authed.mutation(confirm, { migration_id: move.id, ok: true, stage: landedStage("Mac", true) })).toMatchObject({ status: refusedFirst ? "failed" : "done" });
    if (!refusedFirst) await refuse();
    expect(await read(move.id)).toMatchObject({ status: "failed", error });
  }
  // A move to a cloud host is not counted while its resume is open, and says it is open until the answer comes, either way.
  for (const ok of [true, false]) for (const refusal of [undefined, "No local checkout"]) {
    const move = await land({ claimed_at: now });
    await t.run(ctx => ctx.db.patch(move.id, { direction: "to_cloud" }));
    expect(await authed.mutation(confirm, { migration_id: move.id, ok, ...(ok ? {} : { error: "still starting it" }) })).toMatchObject({ status: "failed" });
    expect(await read(move.id)).toMatchObject({ status: "failed", stage: landedStage("the destination", true) });
    await t.run(async ctx => settleLateResume(ctx, (await ctx.db.get(move.command))!, now, refusal));
    const row = await read(move.id);
    expect([row.status, row.stage, row.error]).toEqual(refusal ? ["failed", undefined, error] : ["done", "running on the destination", undefined]);
  }
  // Nobody took it: nothing is open, so the row does not say it is starting.
  const untaken = await land({});
  await t.run(ctx => ctx.db.patch(untaken.id, { direction: "to_cloud" }));
  await authed.mutation(confirm, { migration_id: untaken.id, ok: true });
  expect((await read(untaken.id)).stage).toBeUndefined();
});

test("stable client batch identities survive replay without duplicate moves", async () => {
  const { t, authed, args } = await setup();
  args.selections[0].attested = (await authed.query(preflight, args)).checks[0].pending;
  const request = { ...args, client_batch_id: "rb_test", batch_ids: [{ destination_id: "linux", batch_id: "mg-stable123" }] };
  const first = await authed.mutation(start, request);
  expect(first.batches[0].batch_id).toBe("mg-stable123");
  expect((await authed.mutation(start, request)).replayed).toBe(true);
  expect(await t.run(ctx => ctx.db.query("migration_batches").collect())).toHaveLength(1);
  expect(await t.run(ctx => ctx.db.query("session_migrations").collect())).toHaveLength(1);
  await expect(authed.mutation(start, { ...request, wait_for_idle_ms: 120000 })).rejects.toThrow("already used");
});

test("a refused queued request is a durable failed batch and cannot bypass new preflight through retry", async () => {
  const { t, authed, args } = await setup();
  const request = { ...args, client_batch_id: "rb_refused", batch_ids: [{ destination_id: "linux", batch_id: "mg-refused123" }] };
  const result = await authed.mutation(start, request);
  expect(result.error).toContain("Confirm:");
  const rows = await t.run(ctx => ctx.db.query("session_migrations").collect());
  expect(rows[0].status).toBe("failed");
  expect(rows[0].error).toContain("Confirm:");
  expect(await t.run(ctx => ctx.db.query("daemon_commands").collect())).toHaveLength(0);
  expect((await authed.mutation(start, request)).replayed).toBe(true);
  await expect(authed.mutation(makeFunctionReference<"mutation">("sessionMigrations:retryFailed"), { batch_id: "mg-refused123" })).rejects.toThrow("Review resource offload again");
});


test("named dispatch creates and cancels a real batch with the exact optimistic acknowledgement", async () => {
  const { t, authed, args } = await setup();
  args.selections[0].attested = (await authed.query(preflight, args)).checks[0].pending;
  const dispatch = makeFunctionReference<"mutation">("dispatch:dispatch");
  const result = await authed.mutation(dispatch, { action: "startResourceOffload",
    args: [{ ...args, client_batch_id: "rb_dispatch" }],
    result: { batch_ids: [{ destination_id: "linux", batch_id: "mg-dispatch123" }] } });
  expect(result.batches[0].batch_id).toBe("mg-dispatch123");
  const requested_at = Date.now() - 25;
  await authed.mutation(dispatch, { action: "cancelResourceOffload", args: ["mg-dispatch123"], result: { requested_at } });
  const batches = await authed.query(makeFunctionReference<"query">("sessionMigrations:listBatches"), {});
  expect(batches[0].cancelled_at).toBe(requested_at);
  expect(batches[0].rows[0].status).toBe("cancelled");
  expect(batches[0].resource_offload.client_batch_id).toBe("rb_dispatch");
  expect(await t.run(ctx => ctx.db.query("migration_batches").collect())).toHaveLength(1);
}, 60000);

test("a running teammate holds its spawner; a spawned session outside a team does not", async () => {
  const { t, authed, args, conv, user, snapshot } = await setup();
  const mate = await t.run(ctx => ctx.db.insert("conversations", { user_id: user, session_id: "mate", spawned_by_conversation_id: conv, agent_type: "claude_code", status: "active", is_private: true, message_count: 0, started_at: Date.now(), updated_at: Date.now() }));
  await t.run(async ctx => {
    const report = (await ctx.db.query("machine_resources").collect())[0];
    await ctx.db.patch(report._id, { snapshot: { ...snapshot, processes: [...snapshot.processes, { ...snapshot.processes[0], pid: 300, sessionId: "mate" }] } });
  });
  expect((await authed.query(preflight, args)).checks[0].blockers.join()).not.toContain("unfinished subagents");
  await t.run(ctx => ctx.db.patch(mate, { agent_team_name: "crew" }));
  expect((await authed.query(preflight, args)).checks[0].blockers.join()).toContain("unfinished subagents");
  await expect(t.query(preflight, args)).rejects.toThrow("Authentication required");
});
