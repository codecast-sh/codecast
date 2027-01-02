import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { memoryNoticeClientId, reviveClientId } from "@codecast/shared/contracts";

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
// Cli memoryScope.ts tells a working agent which of its programs was ended for memory.
describe("the notice of a program ended for memory", () => {
  for (const [name, lifecycle, arrives] of [["an agent at work", {}, 1], ["a killed session", { inbox_killed_at: 1_000 }, 0], ["a session held to its brief", { one_brief: true }, 0]] as const) {
    test(`${arrives ? "reaches" : "never reaches"} ${name}`, async () => {
      const { send, queued, row } = await setup({}, lifecycle);
      const answer = await send(memoryNoticeClientId("e1"));
      expect(answer === null).toBe(!arrives);
      expect(await queued()).toHaveLength(arrives);
      expect((await row())?.inbox_killed_at).toBe((lifecycle as { inbox_killed_at?: number }).inbox_killed_at);
    });
  }
});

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
test("a switch's late continue reaches a session on a machine kept for its records", async () => {
  for (const id of ["acct-switch-cmd1-c", "acct-revive-c-1", "auto-switch-continue-c-1"]) {
    const w = await setup({ cc_auto_continue: true });
    await w.t.run(async (ctx) => {
      await ctx.db.patch((await ctx.db.query("devices").first())!._id, { is_remote: true, reserved_for: "records" } as any);
      await ctx.db.patch(w.conv, { owner_device_id: "mac" } as any);
    });
    expect(await w.send(id)).not.toBeNull();
    expect(await w.queued()).toHaveLength(1);
  }
});
