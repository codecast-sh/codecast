// ct-104468: a person can ask to be told when a session's outcome lands.
// A teammate following a session that works toward something they asked for
// picks one notify setting on it, and then hears exactly once when the session
// settles done, and nothing while it works or sleeps on the way there. Neither
// existing setting does this: "needs_input" stays silent on done, and "all"
// rings on every reply.
import { afterEach, describe, expect, jest, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { makeFunctionReference } from "convex/server";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { noteWatchedActivity } from "./sessionWatch";
import { SESSION_NOTIFY_LEVELS } from "./lib/sessionWatch";

setDefaultTimeout(120_000);
afterEach(() => jest.useRealTimers());

// Run every mutation a write scheduled, once each, however far off its delay,
// until none is left, with the clock moved past every idle grace first: the needs-input check, a watch batch's flush, and
// whatever a notice is delivered through. Actions (the settle classifier calls
// a model) are left alone.
async function drain(t: ReturnType<typeof convexTest>, ran: Set<string>) {
  jest.setSystemTime(Date.now() + 5 * 60_000);
  for (let round = 0; round < 20; round++) {
    const pending = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
      .filter((f: any) => f.state.kind === "pending" && !ran.has(String(f._id))));
    if (pending.length === 0) return;
    for (const f of pending as any[]) {
      ran.add(String(f._id));
      const [file, name] = f.name.split(":");
      const mod: any = await allModules[`./${file}.ts`]?.();
      if (!mod?.[name]?.isMutation) continue;
      await t.mutation(makeFunctionReference<"mutation">(f.name) as any, f.args[0] ?? {}).catch(() => {});
    }
  }
}

async function setup() {
  jest.useFakeTimers({ now: Date.now() });
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana", notifications_enabled: true, push_token: "ExponentPushToken[ana]" } as any);
    const ben = await ctx.db.insert("users", { name: "Ben", notifications_enabled: true, push_token: "ExponentPushToken[ben]" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: ben, team_id: team, role: "member", joined_at: 2 } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ana,
      agent_type: "claude_code",
      session_id: "sess-1",
      started_at: now - 600_000,
      updated_at: now - 70_000,
      message_count: 2,
      is_private: false,
      status: "active",
      team_id: team,
      title: "Retire founder terminology",
      project_path: "/repo/app",
      git_root: "/repo/app",
    } as any);
    await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: "Don't rest till it's on main", timestamp: now - 80_000 } as any);
    await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: "On it.", timestamp: now - 70_000 } as any);
    await ctx.db.insert("managed_sessions", {
      session_id: "sess-1", conversation_id: conv, user_id: ana, pid: 1, started_at: now - 600_000,
      last_heartbeat: now - 5_000, agent_status: "working", agent_status_updated_at: now - 60_000,
    } as any);
    return { ana, ben, conv };
  });
  const ran = new Set<string>();
  const as = (user: Id<"users">) => t.withIdentity({ subject: `${user}|session` });
  const pings = (user: Id<"users">) =>
    t.run(async (ctx) => (await ctx.db.query("notifications").collect()).filter((n) => n.recipient_user_id === user));
  // The agent pins its state with a settle verdict, then the daemon reports the
  // matching status at the turn's end; every scheduled follow-up runs.
  const settle = async (status: "done" | "dormant", text: string) => {
    const at = Date.now() + 1;
    await t.run((ctx) => ctx.db.patch(ids.conv, {
      thread_state: text, thread_state_status: status, thread_state_at: at,
      settle_verdict: status, settle_verdict_at: at + 10_000, updated_at: at,
    } as any));
    await as(ids.ana).mutation(api.managedSessions.updateAgentStatus, { conversation_id: ids.conv, agent_status: status, client_ts: at });
    await drain(t, ran);
  };
  const backToWork = async (reply: string) => {
    await as(ids.ana).mutation(api.managedSessions.updateAgentStatus, { conversation_id: ids.conv, agent_status: "working", client_ts: Date.now() + 2 });
    await t.run(async (ctx) => {
      await ctx.db.insert("messages", { conversation_id: ids.conv, role: "assistant", content: reply, timestamp: Date.now() + 3 } as any);
      const conv = (await ctx.db.get(ids.conv))!;
      await ctx.db.patch(ids.conv, { message_count: (conv.message_count ?? 0) + 1 } as any);
      await noteWatchedActivity(ctx as any, (await ctx.db.get(ids.conv))!);
    });
    await drain(t, ran);
  };
  return { t, ...ids, as, pings, settle, backToWork };
}

// What one notify setting does to a follower over a session's road to done.
async function journey(level: string) {
  const { ben, conv, as, pings, settle, backToWork } = await setup();
  await as(ben).mutation(api.sessionWatch.setLevel, { conversation_id: conv, level: level as any });
  await settle("dormant", "Re-running the 11 suspect eval cases\nNext: open the PR once they pass");
  const whileSleeping = (await pings(ben)).length;
  await backToWork("Second round passed; opening the PR.");
  const whileWorking = (await pings(ben)).length - whileSleeping;
  await settle("done", "Merged to main");
  const atDone = (await pings(ben)).length - whileSleeping - whileWorking;
  return { whileSleeping, whileWorking, atDone };
}

describe("being told when a session's outcome lands", () => {
  test("some notify setting rings a follower once at done, and never while it sleeps or works", async () => {
    const results: Record<string, Awaited<ReturnType<typeof journey>>> = {};
    for (const level of SESSION_NOTIFY_LEVELS) results[level] = await journey(level);
    const fits = Object.entries(results).filter(([, r]) => r.whileSleeping === 0 && r.whileWorking === 0 && r.atDone === 1);
    // Print what each setting did, so a failure names the gap.
    if (fits.length === 0) console.log("per setting (pings while sleeping / working / at done):", JSON.stringify(results));
    expect(fits.map(([level]) => level)).not.toEqual([]);
  });

  test("\"done\" rings once with the pinned headline, and a re-check of the same settle rings nobody", async () => {
    const { t, ben, conv, as, pings, settle, backToWork } = await setup();
    await as(ben).mutation(api.sessionWatch.setLevel, { conversation_id: conv, level: "done" });
    await settle("dormant", "Re-running the 11 suspect eval cases\nNext: open the PR once they pass");
    await backToWork("Second round passed; opening the PR.");
    await settle("done", "Merged to main\nDone: PR merged");
    const rows = await pings(ben);
    expect(rows.length).toBe(1);
    expect(rows[0].message).toBe("Merged to main");
    await t.mutation(makeFunctionReference<"mutation">("notifications:checkOutcomeWatchers") as any, { conversation_id: conv });
    expect((await pings(ben)).length).toBe(1);
  });
});
