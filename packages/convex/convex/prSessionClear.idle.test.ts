import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { scheduleClearOnSettle } from "./lib/prClearSettle";
import { clearSessionsForEndedPr, setClearSessionsOnPrFor } from "./prSessionClear";
import { BARE, NOW, world } from "./prSessionClear.testkit";

setDefaultTimeout(60_000);

// A session none of whose owners has the setting on is judged once: its links are stamped, so no later settle reads its
// owners or its pull requests again. A person who opts in later has the setting dated after those ends, so nothing they
// asked for is hidden.

type World = Awaited<ReturnType<typeof world>>;
const OWNER_TABLES = ["team_memberships", "session_owners", "session_team_owners", "pull_requests"];

/** What `fn` reads: the tables it queries, and whether it gets a pull request row. */
async function reads(w: World, fn: (ctx: any) => Promise<unknown>) {
  return w.t.run(async (ctx) => {
    const prs = new Set((await ctx.db.query("pull_requests").collect()).map((p: any) => String(p._id)));
    const tables: string[] = [];
    let prGets = 0;
    const db = new Proxy(ctx.db as any, {
      get(target, key) {
        if (key === "query") return (table: string) => { tables.push(table); return target.query(table); };
        if (key === "get") return (id: any) => { if (prs.has(String(id))) prGets++; return target.get(id); };
        const v = target[key];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await fn({ db, scheduler: ctx.scheduler });
    return { tables, prGets };
  });
}

/** 26 people elsewhere have the setting on, so the opted set overflows and the session's own owners are the fallback. */
async function overflowed(w: World) {
  await w.t.run(async (ctx) => { for (let i = 0; i < 26; i++) await ctx.db.insert("users", { name: `Fan${i}`, clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any); });
}

describe("a settle of a session nobody who owns it opted in for", () => {
  test("past 25 opted people, a second settle reads no owner and no pull request", async () => {
    const w = await world(null);
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: undefined, clear_sessions_on_pr_at: undefined } as any));
    await overflowed(w);
    // A team session of sixty, none of whom has it on.
    const team = await w.t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "Big", created_at: 1 } as any);
      for (let i = 0; i < 60; i++) await ctx.db.insert("team_memberships", { team_id: team, user_id: await ctx.db.insert("users", { name: `P${i}` } as any), role: "member", joined_at: i } as any);
      return team;
    });
    const s = await w.session(w.ids.ana, { ...BARE, team_id: team });
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: team, added_by: w.ids.ana, added_at: 1 } as any);
      await ctx.db.patch(s, { team_owner_team_id: team } as any);
    });
    await w.link(s);
    await w.end("merged", NOW - 10 * 60_000);
    const first = await reads(w, (ctx) => scheduleClearOnSettle(ctx, s));
    expect(first.tables).toContain("team_memberships");
    expect(await w.stamps()).toEqual([expect.any(Number)]);
    expect(await w.jobs()).toEqual([]);
    const second = await reads(w, (ctx) => scheduleClearOnSettle(ctx, s));
    expect(second.tables.filter((t) => OWNER_TABLES.includes(t))).toEqual([]);
    expect(second.prGets).toBe(0);
  });

  test("the end's own run stamps a link none of its owners opted in for, so a redelivery reads no owner", async () => {
    const w = await world(null);
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual([expect.any(Number)]);
    expect(await w.hidden(s)).toBe(false);
    const again = await reads(w, (ctx) => clearSessionsForEndedPr(ctx, w.ids.pr));
    expect(again.tables.filter((t) => ["team_memberships", "session_owners", "session_team_owners"].includes(t))).toEqual([]);
  });

  test("nobody in the deployment has it on: still nothing is written", async () => {
    const w = await world(null);
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: undefined, clear_sessions_on_pr_at: undefined } as any));
    const s = await w.session(w.ids.ana, { ...BARE });
    await w.link(s);
    await w.end("merged");
    await w.clear();
    await w.verdict(s, "done");
    expect(await w.stamps()).toEqual([null]);
  });
});

describe("a person who opts in after those ends", () => {
  test("is not asked about a merge that came before, and is asked about the one that comes after", async () => {
    const w = await world(null);
    const cy = await w.t.run(async (ctx) => ctx.db.insert("users", { name: "Cy" } as any));
    const s = await w.session(cy, { ...BARE });
    await w.daemon(s, "working");
    await w.link(s);
    await w.end("merged", NOW - 60 * 60_000);
    // A second pull request, still open, which the first settle meets too.
    const second = await w.t.run(async (ctx) => {
      const pr = await ctx.db.insert("pull_requests", { team_id: w.ids.team, github_pr_id: 556, repository: "acme/app", number: 13, title: "Follow-up", body: "", state: "open", author_github_username: "cy", linked_session_ids: [s], created_at: 1, updated_at: 1 } as any);
      await ctx.db.insert("pull_request_sessions", { pull_request_id: pr, conversation_id: s, tier: "committed", pr_number: 13, team_id: w.ids.team } as any);
      return pr;
    });
    // Someone else has the setting on, so the settle gets as far as the session's owners: Cy's own is off.
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any));
    await w.settle(s);
    await w.verdict(s, "done");
    expect((await w.stamps()).every((x) => x !== null)).toBe(true);
    // Cy opts in now: the setting is dated after the first merge, and before the second one's.
    await w.t.run(async (ctx) => setClearSessionsOnPrFor(ctx, cy, "merged"));
    await w.t.run(async (ctx) => ctx.db.patch(second, { state: "merged", merged_at: Date.now() + 1000, closed_at: Date.now() + 1000 } as any));
    expect(await w.t.mutation((await import("./prSessionClear.testkit")).refs().clearForClosedPr, { pr: second })).toEqual({ cleared: 1 });
    expect(await w.hidden(s)).toBe(true);
  });

  test("the first merge alone, from before the opt-in, closes nothing", async () => {
    const w = await world(null);
    const cy = await w.t.run(async (ctx) => ctx.db.insert("users", { name: "Cy" } as any));
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any));
    const s = await w.session(cy);
    await w.link(s);
    await w.end("merged", NOW - 60 * 60_000);
    await w.clear();
    await w.t.run(async (ctx) => setClearSessionsOnPrFor(ctx, cy, "merged"));
    await w.verdict(s, "done");
    await w.drain();
    expect(await w.hidden(s)).toBe(false);
  });
});

describe("agent accounts and the setting", () => {
  test("an agent account cannot turn the setting on: it would only crowd the opted set", async () => {
    const w = await world(null);
    const bot = await w.t.run(async (ctx) => ctx.db.insert("users", { name: "Bot", is_bot: true } as any));
    await w.t.run(async (ctx) => setClearSessionsOnPrFor(ctx, bot, "merged"));
    expect((await w.row(bot)).clear_sessions_on_pr).toBeUndefined();
  });
});
