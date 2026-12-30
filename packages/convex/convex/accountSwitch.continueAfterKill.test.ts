// The server's backup continue for an account switch waits for the daemon to run the switch: a continue
// that landed before the kill went into the turn the kill interrupted and was lost, and the daemon's own
// continue then deduped against it, so the session never ran again (jx7e8bb, 2026-12-16).
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";
import { RECORDS_KEPT_NOTE } from "./lib/blockedWorkers";

async function setup(commandAgeMs: number, claimed = false) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ana" } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: user, session_id: "s-1", agent_type: "claude_code", status: "active",
      started_at: now, updated_at: now, message_count: 2, pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 60_000,
    } as any);
    const command = await ctx.db.insert("daemon_commands", {
      user_id: user, command: "switch_account", args: JSON.stringify({ profile: "pool-b", conversation_ids: [conv] }),
      created_at: now - commandAgeMs, target_device_id: "dev-1",
      ...(claimed ? { claimed_by: "proc-1", claimed_at: now - 1_000, claimed_device: "dev-1" } : {}),
    } as any);
    return { user, conv, command };
  });
  const enqueue = () => t.mutation(internal.accountSwitch.enqueueSwitchContinue, {
    user_id: ids.user, command_id: ids.command, conversation_ids: [ids.conv], index: 0,
  });
  const continues = () => t.run((ctx) => ctx.db.query("pending_messages").collect()) as Promise<any[]>;
  const retries = () => t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()) as Promise<any[]>;
  return { t, ids, enqueue, continues, retries };
}

describe("enqueueSwitchContinue", () => {
  test("holds the continue while the daemon has not run the switch, and checks again", async () => {
    const { enqueue, continues, retries } = await setup(1_000);
    await enqueue();
    expect(await continues()).toHaveLength(0);
    expect((await retries()).filter((f) => f.name.includes("enqueueSwitchContinue"))).toHaveLength(1);
  });

  test("sends the continue once the daemon has run the switch", async () => {
    const { t, ids, enqueue, continues } = await setup(1_000);
    await t.run((ctx) => ctx.db.patch(ids.command, { executed_at: Date.now(), result: JSON.stringify({ killed: 1, continued: 1 }) }));
    await enqueue();
    const rows = await continues();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ content: "continue", client_id: `acct-switch-${ids.command}-${ids.conv}` });
  });

  test("sends nothing to a session killed since the switch", async () => {
    const { t, ids, enqueue, continues } = await setup(1_000);
    await t.run(async (ctx) => {
      await ctx.db.patch(ids.command, { executed_at: Date.now(), result: JSON.stringify({ killed: 1, continued: 1 }) });
      await ctx.db.patch(ids.conv, { inbox_killed_at: Date.now() });
    });
    await enqueue();
    expect(await continues()).toHaveLength(0);
    expect((await t.run((ctx) => ctx.db.get(ids.conv)))?.inbox_killed_at).toBeDefined();
  });

  test("leaves the continues to a daemon that admits them by the machine's room", async () => {
    const { t, ids, enqueue, continues, retries } = await setup(1_000);
    await t.run((ctx) => ctx.db.patch(ids.command, { executed_at: Date.now(), result: JSON.stringify({ killed: 1, continued: 0, queued: 1, admission: "room" }) }));
    await enqueue();
    expect(await continues()).toHaveLength(0);
    expect((await retries()).filter((f) => f.name.includes("enqueueSwitchContinue"))).toHaveLength(0);
  });

  test("still holds it when a late daemon has claimed the switch but not run it", async () => {
    const { enqueue, continues } = await setup(3 * 60_000, true);
    await enqueue();
    expect(await continues()).toHaveLength(0);
  });

  test("sends it anyway once the switch has outlived its TTL unrun", async () => {
    const { enqueue, continues } = await setup(DAEMON_COMMAND_TTL_MS + 1_000);
    await enqueue();
    expect(await continues()).toHaveLength(1);
  });

  // The machine became one kept for its records between the switch and its backup continue.
  async function onRecordsMachine(allow?: { move?: boolean }) {
    const w = await setup(DAEMON_COMMAND_TTL_MS + 1_000);
    const other = await w.t.run(async (ctx) => {
      const now = Date.now();
      await ctx.db.insert("devices", {
        user_id: w.ids.user, device_id: "dev-1", label: "Host", is_remote: true, last_seen: 1, created_at: 1, reserved_for: "records",
        ...(allow ? { records_allow: [{ conversation_id: w.ids.conv, ...allow }] } : {}),
      } as any);
      await ctx.db.patch(w.ids.conv, { owner_device_id: "dev-1" } as any);
      return await ctx.db.insert("conversations", {
        user_id: w.ids.user, session_id: "s-2", agent_type: "claude_code", status: "active", started_at: now, updated_at: now, message_count: 2,
      } as any);
    });
    const send = (only?: typeof w.ids.conv) => w.t.mutation(internal.accountSwitch.enqueueSwitchContinue, {
      user_id: w.ids.user, command_id: w.ids.command, conversation_ids: [w.ids.conv, other], index: 0, ...(only ? { only } : {}),
    });
    const host = () => w.t.run((ctx) => ctx.db.query("devices").first()) as Promise<any>;
    return { ...w, send, host };
  }

  test("sends nothing to a machine that became records since, and goes on with the next session", async () => {
    const { t, ids, send, host, continues, retries } = await onRecordsMachine();
    await send();
    expect(await continues()).toHaveLength(0);
    expect((await host()).wake_requested_at).toBeUndefined();
    expect(((await t.run((ctx) => ctx.db.get(ids.conv))) as any).session_error).toBe(RECORDS_KEPT_NOTE);
    expect((await retries()).filter((f) => f.name.includes("enqueueSwitchContinue")).map((f) => f.args[0].index)).toEqual([1]);
  });

  test("still sends it to the one session the reservation lets move, when the switch named it alone", async () => {
    const allowed = await onRecordsMachine({ move: true });
    await allowed.send(allowed.ids.conv);
    expect(await allowed.continues()).toHaveLength(1);
    const unnamed = await onRecordsMachine({ move: true });
    await unnamed.send();
    expect(await unnamed.continues()).toHaveLength(0);
    const stays = await onRecordsMachine({});
    await stays.send(stays.ids.conv);
    expect(await stays.continues()).toHaveLength(0);
  });
});
