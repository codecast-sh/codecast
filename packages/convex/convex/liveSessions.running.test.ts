// The readers that map live sessions to the task each holds (the task board's
// live overlay, the plan views) start from running sessions. A parked session
// keeps beating as hibernated, so it is live, but it works no task; fetching
// every parked row's conversation passed Convex's 4,096-read limit for an
// account with ~3,500 parked sessions (2026-12-20).
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { performWebActiveSessions } from "./tasks";
import { listLiveManagedSessions, listRunningManagedSessions } from "./lib/liveSessions";

const PARKED = 300;

async function setup() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { emailVerificationTime: 1, name: "R" } as any);
    const workspace = `user:${user}`;
    const task = (title: string) => ctx.db.insert("tasks", {
      user_id: user, workspace, title, status: "in_progress", short_id: `ct-${title}`, created_at: now, updated_at: now,
    } as any);
    const session = async (sid: string, status: string, taskId?: any) => {
      const conv = await ctx.db.insert("conversations", {
        user_id: user, agent_type: "claude_code", started_at: now, updated_at: now, status: "active", is_private: true,
        session_id: sid, title: sid, message_count: 3, ...(taskId ? { active_task_id: taskId } : {}),
      } as any);
      await ctx.db.insert("managed_sessions", {
        session_id: sid, conversation_id: conv, user_id: user, pid: 1, started_at: now, last_heartbeat: now,
        agent_status: status, agent_status_updated_at: now,
      } as any);
      return conv;
    };
    const working = await task("working");
    const parked = await task("parked");
    await session("s-working", "working", working);
    await session("s-parked-task", "hibernated", parked);
    for (let i = 0; i < PARKED; i++) await session(`s-parked-${i}`, "hibernated");
    return { user, working, parked };
  });
  return { t, ids };
}

// Counts the document reads a body makes, the way Convex's limit counts them.
function countingDb(db: any) {
  const counter = { gets: 0 };
  const proxy = new Proxy(db, {
    get(target, prop) {
      const v = target[prop];
      if (prop === "get") return (...a: any[]) => { counter.gets++; return v.apply(target, a); };
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { proxy, counter };
}

describe("live sessions to tasks", () => {
  test("parked sessions stay live but are not running", async () => {
    const { t, ids } = await setup();
    await t.run(async (ctx) => {
      expect((await listLiveManagedSessions(ctx, ids.user)).length).toBe(PARKED + 2);
      const running = await listRunningManagedSessions(ctx, ids.user);
      expect(running.map((s: any) => s.session_id)).toEqual(["s-working"]);
    });
  });

  test("the task board overlay shows the running session and reads only running rows", async () => {
    const { t, ids } = await setup();
    await t.run(async (ctx) => {
      const { proxy, counter } = countingDb(ctx.db);
      const map = await performWebActiveSessions({ db: proxy }, ids.user);
      expect(Object.keys(map)).toEqual([String(ids.working)]);
      expect(map[String(ids.working)].session_id).toBe("s-working");
      // One running session: its conversation, its task, the owner's name and
      // the access checks. Parked rows cost nothing.
      expect(counter.gets).toBeLessThan(20);
    });
  });
});
