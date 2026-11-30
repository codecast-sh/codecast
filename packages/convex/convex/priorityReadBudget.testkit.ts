// The worst-case world the priority read budgets are measured in
// (priorityReadBudget.test.ts for the list, priorityHistoryBudget.test.ts for
// the history), and a db that counts what a read does.
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { historyFor } from "./priorityHistory";
import { TEAMMATE_PRIORITIES_CAP, listFor, showFor } from "./priorityRead";
import type { Id } from "./_generated/dataModel";

export const NOW = Date.now();
export const OWN = 30;

/**
 * ctx with a db that counts each get and each query it runs (first, take,
 * collect, unique, paginate), and every document they return: Convex caps a
 * query's reads in documents scanned as well as calls.
 */
export function counting(ctx: any): { ctx: any; calls: () => number; docs: () => number } {
  let calls = 0;
  let docs = 0;
  const TERMINAL = new Set(["first", "take", "collect", "unique", "paginate"]);
  const tally = (r: any) => { docs += Array.isArray(r) ? r.length : Array.isArray(r?.page) ? r.page.length : r ? 1 : 0; return r; };
  const wrapQuery = (q: any): any => new Proxy(q, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== "function") return v;
      return (...args: any[]) => {
        const terminal = TERMINAL.has(String(prop));
        if (terminal) calls++;
        const out = v.apply(target, args);
        if (terminal) return Promise.resolve(out).then(tally);
        return out && typeof out === "object" && typeof out.then !== "function" ? wrapQuery(out) : out;
      };
    },
  });
  const db = new Proxy(ctx.db, {
    get(target, prop) {
      const v = target[prop];
      if (prop === "get") return (...args: any[]) => (calls++, Promise.resolve(v.apply(target, args)).then(tally));
      if (prop === "query") return (...args: any[]) => wrapQuery(v.apply(target, args));
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { ctx: { ...ctx, db }, calls: () => calls, docs: () => docs };
}

/**
 * Documents a list may read: this backend refuses a query past 4,096
 * (convex org.ts F2), and the list keeps well clear of it where its caps
 * allow (DOCS_BUDGET). Two shapes sit between the two: sixteen teammates each
 * with sixty active priorities per workspace, and five team workspaces at the
 * full teammate budget, whose per-row reads (sessions, tasks) add up. Dense
 * shapes, many teammates each with many sessions on every priority, stay
 * under DENSE_BUDGET.
 */
export const DOCS_BUDGET = 2_500;
export const DOCS_CAP = 4_096;
export const DENSE_BUDGET = 3_500;

/**
 * Ada and Bea share `teamNames` (Acme first). Ada has `perTeam` active
 * priorities in each, ranked 1..perTeam, and one more in Acme ranked last but
 * the most recently active (`late`), with a session asking on s3; Bea has OWN
 * in Acme. `mates` more teammates share both teams too, each with
 * TEAMMATE_PRIORITIES_CAP light priorities in each (one listed session, no
 * milestones), as recently active as Ada's of the same rank.
 */
export async function world(perTeam: number, teamNames = ["Acme", "Beta"], mates = 0, plans = false, milestones = 4) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const ada = await ctx.db.insert("users", { name: "Ada" });
    const bea = await ctx.db.insert("users", { name: "Bea" });
    const teams: Id<"teams">[] = [];
    for (const name of teamNames) {
      const team = await ctx.db.insert("teams", { name, created_at: NOW, features: { priorities: true } });
      for (const u of [ada, bea]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1 });
      teams.push(team);
    }
    let n = 0;
    const conv = (owner: Id<"users">, team: Id<"teams">, fields: Record<string, unknown> = {}) => {
      const sid = `jx7c${n++}`;
      return ctx.db.insert("conversations", {
        user_id: owner, team_id: team, agent_type: "claude_code", session_id: sid, short_id: sid, title: sid,
        started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active", ...fields,
      });
    };
    // `milestones` milestones (four by default), each naming a task with two sessions, and five mapped sessions. With `plans`, each task is
    // its milestone's plan's, whose current session is a third, and a fifth milestone names a session directly.
    const priority = async (owner: Id<"users">, team: Id<"teams">, rank: number) => {
      const ws = `team:${team}`;
      const steps = [];
      for (let s = 1; s <= milestones; s++) {
        const short_id = `ct-${n++}`;
        const plan = plans ? await ctx.db.insert("plans", {
          user_id: owner, team_id: team, workspace: ws, short_id: `pl-${n++}`, title: "plan", goal: "g", status: "active",
          current_session_id: await conv(owner, team), created_at: NOW, updated_at: NOW,
        }) : undefined;
        await ctx.db.insert("tasks", {
          user_id: owner, team_id: team, workspace: ws, short_id, title: short_id, status: "open", ...(plan ? { plan_id: plan } : {}),
          conversation_ids: [await conv(owner, team), await conv(owner, team)], created_at: NOW, updated_at: NOW,
        });
        steps.push({ key: `s${s}`, title: `Milestone ${s}`, tier: "critical", tier_set_by: "pass", refs: [{ kind: "task", id: short_id }], done: false });
      }
      if (plans) {
        const named = await ctx.db.get(await conv(owner, team));
        steps.push({ key: "s5", title: "Milestone 5", tier: "critical", tier_set_by: "pass", refs: [{ kind: "session", id: named.short_id }], done: false });
      }
      const p = await ctx.db.insert("priorities", {
        user_id: owner, workspace: ws, short_id: `pri-${n++}`, title: "p", summary: "", status: "active", ai_rank: rank, steps,
        first_seen_at: NOW, last_active_at: NOW - rank, pass_at: NOW, created_at: NOW, updated_at: NOW,
      });
      for (let m = 0; m < 5; m++) await conv(owner, team, { priority_id: p, priority_step_key: `s${(m % 4) + 1}` });
      return p;
    };
    for (const team of teams) for (let rank = 1; rank <= perTeam; rank++) await priority(ada, team, rank);
    for (let m = 0; m < mates; m++) {
      const mate = await ctx.db.insert("users", { name: `Mate ${m}` });
      for (const team of teams) {
        await ctx.db.insert("team_memberships", { user_id: mate, team_id: team, role: "member", joined_at: 1 });
        for (let rank = 1; rank <= TEAMMATE_PRIORITIES_CAP; rank++) {
          const p = await ctx.db.insert("priorities", {
            user_id: mate, workspace: `team:${team}`, short_id: `pri-${n++}`, title: "p", summary: "", status: "active", ai_rank: rank, steps: [],
            first_seen_at: NOW, last_active_at: NOW - rank - (m + 1) / 100, pass_at: NOW, created_at: NOW, updated_at: NOW,
          });
          await conv(mate, team, { priority_id: p });
        }
      }
    }
    for (let rank = 1; rank <= OWN; rank++) await priority(bea, teams[0], rank);
    const late = await priority(ada, teams[0], perTeam + 1);
    await ctx.db.patch(late, { last_active_at: NOW + 10 });
    await conv(ada, teams[0], { priority_id: late, priority_step_key: "s3", thread_state_status: "blocked", thread_state_at: NOW, last_turn_at: NOW - 1000, updated_at: NOW + 1 });
    return { ada, bea, late };
  });
  /** Bea's list of every workspace, and the db calls it made and documents they returned. */
  const shown = (id: Id<"priorities">) => t.run(async (ctx: any) => {
    const p = await ctx.db.get(id);
    return await showFor(ctx, ids.bea, p.short_id);
  });
  const listed = (args: { all?: boolean } = {}) => t.run(async (ctx: any) => {
    const counted = counting(ctx);
    const list = await listFor(counted.ctx, ids.bea, args);
    return { list, calls: counted.calls(), docs: counted.docs() };
  });
  /** Bea's history of every workspace, counted the same way. */
  const history = (workspace?: string) => t.run(async (ctx: any) => {
    const counted = counting(ctx);
    const out = await historyFor(counted.ctx, ids.bea, { days: 15, workspace });
    return { out, calls: counted.calls(), docs: counted.docs() };
  });
  return { t, ...ids, listed, shown, history };
}
