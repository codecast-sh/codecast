import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { RECORDS_KEPT_NOTE } from "./lib/blockedWorkers";
import { reviveClientId } from "@codecast/shared/contracts";

setDefaultTimeout(60_000);

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./pendingMessages.ts": () => import("./pendingMessages"),
  "./agentTasks.ts": () => import("./agentTasks"),
  "./messages.ts": () => import("./messages"),
  "./conversations.ts": () => import("./conversations"),
  "./dispatch.ts": () => import("./dispatch"),
};

const TOKEN = "revive-gate-test-token";

// A daemon's crash revive is a "continue" codecast types on the person's
// behalf. It goes out only under a recovery mode they chose; a machine that
// never chose one (the default) gets none, whichever daemon version asks.
async function setup(recovery: { cc_auto_continue?: boolean }, lifecycle: { inbox_killed_at?: number; one_brief?: boolean } = {}) {
  const t = convexTest(schema, modules);
  const { conv } = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { emailVerificationTime: 1 } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: Date.now(), last_used_at: Date.now() } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: "mac", label: "Mac", platform: "darwin", last_seen: Date.now(), ...recovery } as any);
    const conv = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", started_at: Date.now(), ...lifecycle } as any);
    return { conv };
  });
  const send = (client_id: string) =>
    t.mutation(api.pendingMessages.sendMessageToSession, { conversation_id: conv, content: "continue", client_id, api_token: TOKEN });
  const queued = () => t.run((ctx) => ctx.db.query("pending_messages").collect());
  const row = () => t.run((ctx) => ctx.db.get(conv));
  return { t, conv, send, queued, row };
}

describe("crash revives follow the recovery mode", () => {
  test("a machine that never chose a mode gets no revive", async () => {
    const { conv, send, queued } = await setup({});
    expect(await send(reviveClientId(conv, Date.now()))).toBeNull();
    expect(await queued()).toHaveLength(0);
  });

  test("a machine that turned recovery on is revived", async () => {
    const { conv, send, queued } = await setup({ cc_auto_continue: true });
    expect(await send(reviveClientId(conv, Date.now()))).not.toBeNull();
    expect(await queued()).toHaveLength(1);
  });

  test("a person's own message is never held back", async () => {
    const { send, queued } = await setup({});
    expect(await send("typed-by-hand")).not.toBeNull();
    expect(await queued()).toHaveLength(1);
  });
});

// A machine queues the continues an account switch owes and sends each when it has room, so one can go out long after
// its session was killed (Codecast Worker 3 held one for a retired reviewer, 2026-12-30).
describe("a queued continue never reopens a killed session", () => {
  const killedAt = 1_000;
  for (const id of ["acct-switch-cmd1-c", "acct-revive-c-1", "auto-switch-continue-c-1", "revive-c-1"]) {
    test(`${id.replace(/-c.*/, "")} goes nowhere`, async () => {
      const { send, queued, row } = await setup({ cc_auto_continue: true }, { inbox_killed_at: killedAt });
      expect(await send(id)).toBeNull();
      expect(await queued()).toHaveLength(0);
      expect((await row())?.inbox_killed_at).toBe(killedAt);
    });
  }

  test("the same continue reaches a session that was not killed", async () => {
    const { send, queued } = await setup({ cc_auto_continue: true });
    expect(await send("acct-switch-cmd1-c")).not.toBeNull();
    expect(await queued()).toHaveLength(1);
  });

  test("a message someone sends still reopens it", async () => {
    const { send, queued, row } = await setup({}, { inbox_killed_at: killedAt });
    expect(await send("typed-by-hand")).not.toBeNull();
    expect(await queued()).toHaveLength(1);
    expect((await row())?.inbox_killed_at).toBeUndefined();
  });
});

// The send an installed cast makes for a session its machine already queued: the same call on every version.
describe("a session held to its brief takes no continue of recovery's own", () => {
  const RECOVERY = ["acct-switch-cmd1-c", "auto-switch-continue-c-1", "continue-blocked-c-1", "revive-c-1", "move-continue-c-1"];
  test.each(RECOVERY)("%s goes nowhere", async (id) => {
    const { send, queued } = await setup({ cc_auto_continue: true }, { one_brief: true });
    expect(await send(id)).toBeNull();
    expect(await queued()).toHaveLength(0);
  });
  test.each(RECOVERY)("%s reaches an ordinary session", async (id) => {
    const { send, queued } = await setup({ cc_auto_continue: true });
    expect(await send(id)).not.toBeNull();
    expect(await queued()).toHaveLength(1);
  });
  test("a message someone writes gets through, and so does a person's own press on it", async () => {
    const { send, queued } = await setup({ cc_auto_continue: true }, { one_brief: true });
    expect(await send("typed-by-hand")).not.toBeNull();
    expect(await send("acct-revive-x-c")).not.toBeNull();
    expect(await queued()).toHaveLength(2);
  });
});

// The same late send, to a session whose machine became one kept for its records after the switch was asked for.
describe("a queued continue leaves a machine kept for its records alone", () => {
  async function onRecords(allow?: { move?: boolean }, asked?: { only?: boolean; move?: boolean }) {
    const w = await setup({ cc_auto_continue: true });
    await w.t.run(async (ctx) => {
      const device = (await ctx.db.query("devices").first())!;
      await ctx.db.patch(device._id, {
        is_remote: true, last_seen: 1, reserved_for: "records",
        ...(allow ? { records_allow: [{ conversation_id: w.conv, ...allow }] } : {}),
      } as any);
      await ctx.db.patch(w.conv, { owner_device_id: "mac" } as any);
      if (asked) await ctx.db.insert("daemon_commands", {
        user_id: device.user_id, command: "switch_account", created_at: Date.now(), executed_at: Date.now(), target_device_id: "mac",
        args: JSON.stringify({ conversation_ids: [w.conv], ...(asked.only ? { only: w.conv, move: asked.move } : {}) }),
      } as any);
    });
    return { ...w, wake: () => w.t.run(async (ctx) => (await ctx.db.query("devices").first())!.wake_requested_at ?? null) };
  }

  for (const id of ["acct-switch-cmd1-c", "acct-revive-c-1", "auto-switch-continue-c-1"]) {
    test(`${id.replace(/-c.*/, "")} queues nothing and wakes nothing, and the session says why`, async () => {
      const { send, queued, row, wake } = await onRecords();
      expect(await send(id)).toBeNull();
      expect([await queued(), await wake()]).toEqual([[], null]);
      expect((await row())?.session_error).toBe(RECORDS_KEPT_NOTE);
    });
  }

  test("a session on the reservation's list goes on when the switch named it alone, and only as far as its entry says", async () => {
    const goes = async (...a: Parameters<typeof onRecords>) => (await (await onRecords(...a)).send("acct-switch-cmd1-c")) !== null;
    expect(await goes({ move: true }, { only: true, move: true })).toBe(true);
    expect(await goes({}, { only: true, move: false })).toBe(true);
    expect(await goes({}, { only: true, move: true })).toBe(false);
    expect(await goes({ move: true }, {})).toBe(false);
    expect(await goes({ move: true })).toBe(false);
  });

  test("a person's own message still reaches it", async () => {
    const { send, queued } = await onRecords();
    expect(await send("typed-by-hand")).not.toBeNull();
    expect(await queued()).toHaveLength(1);
  });
});
