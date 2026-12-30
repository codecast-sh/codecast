import { beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { inboxEpoch, selectWorkingSet } from "@codecast/shared/contracts";
import schema from "./schema";
import { api } from "./_generated/api";
import { computeInboxSessions } from "./conversations";
import { performSetThreadState } from "./lib/threadStateWrite";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

// A helper its parent's end already released, driven through the calls a daemon makes: the inbox lists it while it
// works past its done pin, and drops it when that turn ends (lib/pinReopened, shared finishedChild).
describe("a released helper that takes a turn after its done pin", () => {
  const AT_WORK = ["working", "thinking", "compacting", "permission_blocked", "waiting", "dormant", "connected", "starting", "resuming"] as const;
  let w: Awaited<ReturnType<typeof world>>;
  beforeEach(async () => { w = await world(); });

  async function world() {
    const t = convexTest(schema, allModules);
    const now = Date.now();
    const ids = await t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name: "Ada", email: "ada@line.dev" } as any);
      const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x", features: { org: true, session_owners: true } } as any);
      await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
      const conv = (f: any) => ctx.db.insert("conversations", { user_id: user, team_id: team, is_private: false, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: now - 3_600_000, updated_at: now, message_count: 5, status: "active", skip_title_generation: true, ...f } as any);
      const parent = await conv({ status: "completed", inbox_killed_at: now - 60_000 });
      const helper = await conv({ session_id: "helper", is_subagent: true, parent_conversation_id: parent, parent_released_at: now - 60_000, last_turn_at: now - 120_000, last_turn_origin: "machine" });
      await ctx.db.insert("managed_sessions", { session_id: "helper", user_id: user, pid: 1, conversation_id: helper, started_at: 1, last_heartbeat: now, agent_status: "working", agent_status_updated_at: now - 120_000 } as any);
      return { user, helper };
    });
    const as = t.withIdentity({ subject: `${ids.user}|session` });
    const row = () => t.run(async (ctx) => (await ctx.db.get(ids.helper as any)) as any);
    return {
      t, now, row, ...ids,
      pin: () => t.run(async (ctx) => { await performSetThreadState(ctx as any, (await ctx.db.get(ids.helper as any)) as any, "Reviewed", "done"); }),
      status: (agent_status: any, client_ts: number) => as.mutation(api.managedSessions.updateAgentStatus, { conversation_id: ids.helper, agent_status, client_ts } as any),
      beat: (agent_status: any, client_ts: number) => as.mutation(api.managedSessions.heartbeatBatch, { sessions: [{ session_id: "helper", agent_status, client_ts }] } as any),
      turn: (timestamp: number, batch = true) => {
        const message = { role: "user" as const, content: "<task-notification>\n<status>completed</status>\n</task-notification>", timestamp };
        return batch ? as.mutation(api.messages.addMessages, { conversation_id: ids.helper, messages: [message] } as any) : as.mutation(api.messages.addMessage, { conversation_id: ids.helper, ...message } as any);
      },
      // The server's own list, and a replica choosing from the same row: the two agree.
      listed: async () => {
        const { sessions } = await t.run(async (ctx) => computeInboxSessions(ctx as any, ids.user as any, { includeLiveness: false }));
        const server = sessions.some((r: any) => String(r._id) === String(ids.helper));
        const replica = selectWorkingSet([{ ...(await row()), owners_model: true, implicit_owner: ids.user }] as any, inboxEpoch(Date.now()), ids.user as any).members.size === 1;
        expect(replica).toBe(server);
        return server;
      },
    };
  }

  for (const batch of [true, false]) test(`it is listed from the turn's first message to its end, three seconds past the pin (${batch ? "batch" : "one message"})`, async () => {
    expect(await w.listed()).toBe(true);
    await w.pin();
    await w.status("idle", w.now + 1_000);
    expect(await w.listed()).toBe(false);
    await w.turn(w.now + 3_000, batch); // the daemon has not reported a status for it yet
    expect(await w.listed()).toBe(true);
    let at = w.now + 3_000;
    for (const status of AT_WORK) {
      await w.status(status, (at += 10));
      expect([status, await w.listed()]).toEqual([status, true]);
    }
    await w.status("idle", at + 10);
    expect([await w.listed(), (await w.row()).thread_state_status]).toEqual([false, "done"]);
  });

  test("a heartbeat that reports the settle ends it too, and a settle from before the turn does not", async () => {
    await w.pin();
    await w.turn(w.now + 20_000);
    await w.status("idle", w.now + 19_000);
    expect(await w.listed()).toBe(true);
    await w.beat("working", w.now + 21_000);
    await w.beat("idle", w.now + 22_000);
    expect(await w.listed()).toBe(false);
  });

  test("a notice that reaches the server after its turn settled does not list it", async () => {
    await w.pin();
    await w.status("idle", w.now + 25_000);
    await w.turn(w.now + 20_000);
    expect(await w.listed()).toBe(false);
  });

  test("pinned done again, it is finished; with a message queued, it is listed", async () => {
    await w.pin();
    await w.turn(w.now + 3_000);
    await w.pin();
    expect(await w.listed()).toBe(false);
    await w.t.run(async (ctx) => { await ctx.db.patch(w.helper as any, { has_pending_messages: true } as any); });
    expect(await w.listed()).toBe(true);
  });
});
