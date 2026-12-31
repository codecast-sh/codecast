import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { enqueuePendingMessage } from "./pendingMessages";
import { performSetIdleSummary } from "./idleSummary";
import { computeSessionsLiveness } from "./conversations";
import { performSetThreadState } from "./lib/threadStateWrite";
import { ME, MIN, NOW, EPOCH, conv as projConv, db as projDb } from "./conversations.projection.testkit";

setDefaultTimeout(60_000);

// Fire and forget (docs/architecture/fire-and-forget.md): the composer's Ship
// it and `cast spawn --ship` start a session that is born out of sight, stays
// out of sight through machine wakes and its own done, and comes back the
// ways a closed session does: a block, a stall, a turn that asked.

const TOKEN = "faf-test-token";

async function world() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const u = await ctx.db.insert("users", { emailVerificationTime: 1, name: "Riley" } as any);
    await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    return u;
  });
  const as = t.withIdentity({ subject: `${user}|test` });
  const start = async (prompt = "Make the badge count stashed sessions", extra: Record<string, unknown> = {}) => {
    const out: any = await as.mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "claude_code", project_path: "/Users/riley/src/app", session_id: `faf-${Math.random()}`, fire_and_forget: true, first_message: prompt, ...extra }], patches: {} });
    return { conversation_id: out?.result ?? out };
  };
  const row = (id: any) => t.run(async (ctx) => (await ctx.db.get(id)) as any);
  const firstTurn = (id: any) => t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()).find((m: any) => m.conversation_id === id) as any);
  const settle = async (id: any, status: string) => {
    const ts = Date.now() - 60_000;
    await t.run(async (ctx) => {
      const c: any = await ctx.db.get(id);
      await ctx.db.patch(id, { has_pending_messages: false, message_count: 6 } as any);
      await ctx.db.insert("managed_sessions", { session_id: c.session_id, conversation_id: id, user_id: user, pid: 1, started_at: ts, agent_status: status, agent_status_updated_at: ts, last_heartbeat: Date.now() } as any);
    });
    return t.mutation(internal.notifications.checkNeedsInput, { conversation_id: id, status_ts: ts });
  };
  return { t, user, as, start, row, firstTurn, settle };
}

const hidden = (r: any) => {
  expect(r.fire_and_forget).toBe(true);
  expect(r.inbox_stash_hidden).toBe(true);
  expect(r.inbox_stashed_at).toBeGreaterThan(0);
  expect(r.inbox_closed_at).toBe(r.inbox_stashed_at);
  // The exact stamp that tells the birth hide from a later Close.
  expect(r.inbox_closed_at).toBe(r.started_at);
};
const shown = (r: any) => {
  expect(r.inbox_stashed_at ?? undefined).toBeUndefined();
  expect(r.inbox_dismissed_at ?? undefined).toBeUndefined();
};

describe("starting fire and forget", () => {
  test("the composer's start is born out of sight, unattended, and its first turn carries the brief", async () => {
    const w = await world();
    const { conversation_id } = await w.start();
    const r = await w.row(conversation_id);
    hidden(r);
    expect(r.unattended).toBe(true);
    expect(r.project_path).toBe("/Users/riley/src/app");
    const turn = await w.firstTurn(conversation_id);
    expect(turn.content.startsWith("Make the badge count stashed sessions")).toBe(true);
    expect(turn.content).toContain("## Fire and forget");
    expect(turn.content).toContain("cast flow run");
    expect(turn.content).toContain("Riley started this session fire and forget");
  });

  test("`cast spawn --ship` makes the same start", async () => {
    const w = await world();
    const out: any = await w.t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, prompt: "fix the typo", agent_type: "claude_code", project_path: "/Users/riley/src/app", fire_and_forget: true } as any);
    hidden(await w.row(out.conversation_id));
    expect((await w.firstTurn(out.conversation_id)).content).toContain("## Fire and forget");
  });

  test("a start with no request or no project is refused", async () => {
    const w = await world();
    await expect(w.start("   ")).rejects.toThrow(/what to change/);
    await expect(w.as.mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "claude_code", fire_and_forget: true, first_message: "x" }], patches: {} })).rejects.toThrow(/project/);
  });

  test("it keeps the composer's picks: Hidden stays private", async () => {
    const w = await world();
    const { conversation_id } = await w.start("fix it", { private: true });
    const r = await w.row(conversation_id);
    hidden(r);
    expect(r.is_private).toBe(true);
  });

  test("a replayed create queues the first turn once", async () => {
    const w = await world();
    const args = { agent_type: "claude_code", project_path: "/Users/riley/src/app", session_id: "faf-replay", fire_and_forget: true, first_message: "fix it" };
    await w.as.mutation(api.dispatch.dispatch, { action: "createSession", args: [args], patches: {} });
    const again: any = await w.as.mutation(api.dispatch.dispatch, { action: "createSession", args: [args], patches: {} });
    const id = again?.result ?? again;
    const turns = await w.t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.conversation_id === id));
    expect(turns).toHaveLength(1);
  });
});

describe("staying out of sight, and coming back", () => {
  test("a machine wake and its own done leave it hidden", async () => {
    const w = await world();
    const { conversation_id } = await w.start();
    await w.t.run(async (ctx) => {
      await enqueuePendingMessage(ctx as any, await ctx.db.get(conversation_id), w.user, { content: "Check failed; fix it", origin: "scheduler" });
      await performSetThreadState(ctx as any, (await ctx.db.get(conversation_id)) as any, "Shipped: badge counts stashed sessions", "done");
    });
    hidden(await w.row(conversation_id));
  });

  test("a declared block brings it back", async () => {
    const w = await world();
    const { conversation_id } = await w.start();
    await w.t.run(async (ctx) => {
      await performSetThreadState(ctx as any, (await ctx.db.get(conversation_id)) as any, "Deploy failed: the migration refused", "blocked");
    });
    shown(await w.row(conversation_id));
  });

  test("a turn that ends with no pin stays hidden until the classifier says it asked", async () => {
    const w = await world();
    const { conversation_id } = await w.start();
    await w.settle(conversation_id, "idle");
    hidden(await w.row(conversation_id));
    await w.t.run(async (ctx) => { await performSetIdleSummary(ctx, { conversation_id, settle_verdict: "needs_input" }); });
    shown(await w.row(conversation_id));
  });

  test("a stall brings it back", async () => {
    const w = await world();
    const { conversation_id } = await w.start();
    await w.settle(conversation_id, "permission_blocked");
    shown(await w.row(conversation_id));
  });

  test("a person's own send brings it back", async () => {
    const w = await world();
    const { conversation_id } = await w.start();
    await w.t.run(async (ctx) => {
      await enqueuePendingMessage(ctx as any, await ctx.db.get(conversation_id), w.user, { content: "how is it going?", human: true });
    });
    shown(await w.row(conversation_id));
  });
});

describe("the inbox", () => {
  let nowSpy: ReturnType<typeof spyOn> | null = null;
  afterEach(() => { nowSpy?.mockRestore(); nowSpy = null; });

  test("running or retired under its birth hide it is in no list; once back it files by its facts", async () => {
    nowSpy = spyOn(Date, "now").mockReturnValue(NOW);
    const at = EPOCH - 30 * MIN;
    const born = { fire_and_forget: true, started_at: at, inbox_closed_at: at, inbox_stashed_at: at, inbox_stash_hidden: true, updated_at: EPOCH - MIN };
    const { liveness } = await computeSessionsLiveness({ db: projDb({
      conversations: [
        projConv("running", born),
        projConv("plain", { inbox_stashed_at: at, inbox_stash_hidden: true, updated_at: EPOCH - MIN }),
        projConv("back", { fire_and_forget: true, inbox_closed_at: at, thread_state_status: "blocked", thread_state_at: EPOCH - MIN, updated_at: EPOCH - MIN }),
      ],
      managed_sessions: [
        { _id: "ms_running", user_id: ME, conversation_id: "conversations_running", last_heartbeat: EPOCH - 1000, agent_status: "working", agent_status_updated_at: EPOCH - MIN },
      ],
    }) }, ME as any);
    expect(liveness.conversations_running.bucket).toBe("hidden");
    expect(liveness.conversations_plain.bucket).toBe("stashed");
    expect(liveness.conversations_back.bucket).toBe("needs_input");
  });
});
