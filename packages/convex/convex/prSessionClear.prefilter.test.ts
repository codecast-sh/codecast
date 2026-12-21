import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { scheduleClearOnSettle } from "./lib/prClearSettle";
import { clearSessionsForEndedPr } from "./prSessionClear";
import { BARE, DAY, MERGED_AT, NOW, refs, world } from "./prSessionClear.testkit";

setDefaultTimeout(60_000);

type World = Awaited<ReturnType<typeof world>>;

const settleJobs = async (w: World) => (await w.jobs()).filter((j) => j.name === "clearForSettledSession");

/** Links `s` to `n` more pull requests, all merged `ago` ms before NOW, none stamped. */
async function manyMerged(w: World, s: any, n: number, ago = 60_000, tier: "observed" | "committed" = "committed") {
  await w.t.run(async (ctx) => {
    for (let i = 0; i < n; i++) {
      const pr = await ctx.db.insert("pull_requests", {
        team_id: w.ids.team, github_pr_id: 900 + i, repository: "acme/app", number: 100 + i, title: `PR ${i}`, body: "", state: "merged", merged_at: NOW - ago, closed_at: NOW - ago,
        author_github_username: "ana", linked_session_ids: [s], created_at: 1, updated_at: 1,
      } as any);
      await ctx.db.insert("pull_request_sessions", { pull_request_id: pr, conversation_id: s, tier, pr_number: 100 + i, team_id: w.ids.team } as any);
    }
  });
}

/** What one settle of `s` costs: the pull request rows it reads, and the jobs it asks for. */
async function settleOf(w: World, s: any) {
  const before = (await settleJobs(w)).length;
  const reads = await w.t.run(async (ctx) => {
    const prs = new Set((await ctx.db.query("pull_requests").collect()).map((p: any) => String(p._id)));
    let n = 0;
    const db = new Proxy(ctx.db as any, {
      get(target, key) {
        if (key === "get") return (id: any) => { if (prs.has(String(id))) n++; return target.get(id); };
        const v = target[key];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await scheduleClearOnSettle({ db, scheduler: ctx.scheduler } as any, s);
    return n;
  });
  return { reads, asked: (await settleJobs(w)).length - before };
}

describe("what a settle reads before it asks for a job", () => {
  test("an owner without the setting: no pull request row is read, however many merged", async () => {
    // Bo has it on, so the deployment gate passes; Ana, who owns the session, does not.
    const w = await world(null);
    const s = await w.session(w.ids.ana, { ...BARE });
    await manyMerged(w, s, 30);
    expect(await settleOf(w, s)).toEqual({ reads: 0, asked: 0 });
  });

  test("nobody in the deployment has the setting: one look at the index, no link, owner or pull request read", async () => {
    const w = await world(null);
    await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: undefined, clear_sessions_on_pr_at: undefined } as any); });
    const s = await w.session(w.ids.ana, { ...BARE });
    await manyMerged(w, s, 3);
    const seen = await w.t.run(async (ctx) => {
      const tables: string[] = [];
      let gets = 0;
      const db = new Proxy(ctx.db as any, {
        get(target, key) {
          if (key === "query") return (table: string) => { tables.push(table); return target.query(table); };
          if (key === "get") return (id: any) => { gets++; return target.get(id); };
          const v = target[key];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      await scheduleClearOnSettle({ db, scheduler: ctx.scheduler } as any, s);
      return { tables, gets };
    });
    expect(seen).toEqual({ tables: ["users"], gets: 0 });
  });

  test("a team session no member of which has the setting: nothing is read of any pull request and no job is asked", async () => {
    const w = await world(null);
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: undefined, clear_sessions_on_pr_at: undefined } as any);
      await ctx.db.insert("users", { name: "Cy", clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any);
    });
    const s = await w.session(w.ids.ana, { ...BARE });
    await w.t.run(async (ctx) => { await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any); });
    await manyMerged(w, s, 3);
    expect(await settleOf(w, s)).toEqual({ reads: 0, asked: 0 });
  });

  test("a team session with a member who has it on asks for the job", async () => {
    const w = await world(null);
    const s = await w.session(w.ids.ana, { ...BARE });
    await w.t.run(async (ctx) => { await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any); });
    await manyMerged(w, s, 1);
    expect((await settleOf(w, s)).asked).toBe(1);
  });

  test("an opted owner with many old merged pull requests: a few rows are read, never all of them", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana, { ...BARE });
    // Ended weeks ago: none is due, so every one read is read for nothing.
    await manyMerged(w, s, 30, 20 * DAY);
    const out = await settleOf(w, s);
    expect(out.asked).toBe(0);
    expect(out.reads).toBeLessThanOrEqual(5);
  });

  test("a committed link among sixty observed ones is still found", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana, { ...BARE });
    // The committed one sits in the middle: neither the oldest fifty-one links nor the newest five hold it.
    await manyMerged(w, s, 30, 10 * 60_000, "observed");
    await manyMerged(w, s, 1, 10 * 60_000);
    await manyMerged(w, s, 30, 10 * 60_000, "observed");
    await w.verdict(s, "done");
    expect((await settleJobs(w)).length).toBe(1);
    await w.drain();
    expect(await w.hidden(s)).toBe(true);
  });
});

describe("a pull request that ended long ago", () => {
  const WEEK_ON = NOW - 5 * DAY;

  test("its end does not close a session, whichever way it is judged", async () => {
    const w = await world();
    await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.ana, { clear_sessions_on_pr_at: WEEK_ON } as any); });
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged", NOW - 4 * DAY);
    // A late backfill moves a stale open row to merged weeks on: the end run finds a merge too old to be this one's cause.
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
    expect(await w.stamps()).toEqual([null]);
  });

  test("a settle judged directly on it finds the same", async () => {
    const w = await world();
    await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.ana, { clear_sessions_on_pr_at: WEEK_ON } as any); });
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged", NOW - 4 * DAY);
    expect(await w.t.mutation(refs().clearForSettledSession, { conversation: s })).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
    expect(await w.stamps()).toEqual([null]);
  });

  test("a merge two days old still clears, by either path", async () => {
    const w = await world();
    await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.ana, { clear_sessions_on_pr_at: WEEK_ON } as any); });
    const a = await w.session(w.ids.ana);
    await w.link(a);
    await w.end("merged", NOW - 2 * DAY);
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(a)).toBe(true);
  });
});

describe("a session done by its pin, reported done by the daemon, with no verdict", () => {
  test("the status change to idle looks at it again", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana, { ...BARE });
    await w.daemon(s, "working");
    await w.link(s);
    await w.end("merged", NOW - 10 * 60_000);
    await w.clear();
    // The agent pins done mid-turn: the job runs while it still works and judges nothing.
    await w.pinDone(s);
    await w.drain();
    expect(await w.hidden(s)).toBe(false);
    expect(await w.stamps()).toEqual([null]);
    // The turn ends; no settle verdict ever comes (the classifier is off), only the daemon's status, which carries the pin as done.
    // The merge woke it long ago: its row's status is old, and the report is newer than that and past the grace.
    await w.t.run(async (ctx) => { for (const m of await ctx.db.query("managed_sessions").collect()) await ctx.db.patch(m._id, { agent_status_updated_at: NOW - 20 * 60_000 } as any); });
    expect(await w.status(s, "done", 10 * 60_000)).toMatchObject({ applied: true });
    expect((await w.jobs()).filter((j) => j.name === "clearForSettledSession" && j.at > Date.now() + 1000)).toHaveLength(1);
    await w.drain();
    expect(await w.hidden(s)).toBe(true);
  });

  test("a status change on a session nobody is waiting to clear asks for nothing", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana, { ...BARE });
    await w.daemon(s, "working");
    await w.status(s, "idle", 60_000);
    expect(await settleJobs(w)).toEqual([]);
  });
});

describe("an end the clock cannot tell from the switch", () => {
  const on = async (w: World, at: number) => { await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.ana, { clear_sessions_on_pr_at: at } as any); }); };

  test("enabling and merging in the same second still clears: the merge is stamped to the second", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged", MERGED_AT);
    // Switched on 800 ms after the end GitHub reported (it truncates to the second).
    await on(w, MERGED_AT + 800);
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(s)).toBe(true);
  });

  test("a merge well before the switch still does not", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged", MERGED_AT);
    await on(w, MERGED_AT + 10_000);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a pull request with no end time at all is skipped, and never stamped as judged", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.pr, { state: "merged" } as any); });
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual([null]);
    expect(await w.hidden(s)).toBe(false);
    expect(await w.t.mutation(refs().clearForSettledSession, { conversation: s })).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual([null]);
  });
});


/** What a transaction reads: documents got, and each query with the index it used. */
async function measure(w: World, run: (db: any, scheduler: any) => Promise<unknown>) {
  return w.t.run(async (ctx) => {
    let gets = 0;
    const queries: string[] = [];
    const db = new Proxy(ctx.db as any, {
      get(target, key) {
        if (key === "get") return (id: any) => { gets++; return target.get(id); };
        if (key === "query") return (table: string) => {
          const q = target.query(table);
          return { ...q, withIndex: (name: string, f: any) => { queries.push(`${table}.${name}`); return q.withIndex(name, f); }, collect: () => { queries.push(`${table}.scan`); return q.collect(); } };
        };
        const v = target[key];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await run(db, ctx.scheduler);
    return { gets, queries };
  });
}

/** A team of sixty people, none of whom has the setting on, owning one session; one person elsewhere has it on. */
async function bigTeamNobodyOpted(w: World, extra: Record<string, unknown> = { ...BARE }) {
  await w.t.run(async (ctx) => {
    await ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: undefined, clear_sessions_on_pr_at: undefined } as any);
    for (let i = 0; i < 58; i++) {
      const u = await ctx.db.insert("users", { name: `Member ${i}` } as any);
      await ctx.db.insert("team_memberships", { team_id: w.ids.team, user_id: u, role: "member", joined_at: 1 } as any);
    }
    // Someone outside the team has it on, so the deployment gate passes.
    await ctx.db.insert("users", { name: "Cy", clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any);
  });
  const s = await w.session(w.ids.ana, extra);
  await w.t.run(async (ctx) => {
    await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any);
    await ctx.db.patch(s, { team_owner_team_id: w.ids.team } as any);
  });
  return s;
}

describe("one person elsewhere has the setting on: a team session of sixty costs a handful of reads", () => {
  test("a settle on it", async () => {
    const w = await world(null);
    const s = await bigTeamNobodyOpted(w);
    await manyMerged(w, s, 2);
    const cost = await measure(w, (db, scheduler) => scheduleClearOnSettle({ db, scheduler } as any, s));
    expect(cost.gets).toBeLessThanOrEqual(8);
    expect(cost.queries.length).toBeLessThanOrEqual(8);
    expect(cost.queries).not.toContain("team_memberships.by_team_id");
    expect(await settleJobs(w)).toEqual([]);
  });

  test("the end of its pull request", async () => {
    const w = await world(null);
    const s = await bigTeamNobodyOpted(w, {});
    await w.link(s);
    await w.end("merged");
    const cost = await measure(w, (db, scheduler) => clearSessionsForEndedPr({ db, scheduler } as any, w.ids.pr));
    expect(cost.gets).toBeLessThanOrEqual(10);
    expect(cost.queries.length).toBeLessThanOrEqual(10);
    expect(cost.queries).not.toContain("team_memberships.by_team_id");
    // Judged for this end, so a redelivery reads none of its owners.
    expect(await w.stamps()).toEqual([expect.any(Number)]);
  });

  test("the same team with one member who has it on still closes the session", async () => {
    const w = await world(null);
    const s = await bigTeamNobodyOpted(w, {});
    await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any); });
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    const triage = await w.t.run(async (ctx) => ctx.db.query("session_viewer_triage").collect());
    expect(triage.map((r: any) => String(r.user_id))).toEqual([String(w.ids.bo)]);
  });

  test("more opted-in people than one read holds: the session's own owners are checked instead, both ways", async () => {
    const w = await world(null);
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 40; i++) await ctx.db.insert("users", { name: `Fan ${i}`, clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any);
    });
    const unopted = await w.session(w.ids.ana);
    await manyMerged(w, unopted, 1);
    expect((await settleOf(w, unopted)).asked).toBe(0);
    await w.t.run(async (ctx) => { await ctx.db.patch(w.ids.ana, { clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any); });
    // Her own session, not yet met by a settle (the one above is judged and stamped).
    const mine = await w.session(w.ids.ana);
    await manyMerged(w, mine, 1);
    expect((await settleOf(w, mine)).asked).toBe(1);
    // And the end's own run closes an opted owner's session among forty fans.
    await w.link(unopted);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
  });
});

describe("links to pull requests that ended out of the window, or with no end, are stamped once", () => {
  test("the second settle reads none of them again", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana, { ...BARE });
    await manyMerged(w, s, 3, 20 * DAY);
    await w.t.run(async (ctx) => {
      const pr = await ctx.db.insert("pull_requests", {
        team_id: w.ids.team, github_pr_id: 990, repository: "acme/app", number: 190, title: "No end", body: "", state: "merged",
        author_github_username: "ana", linked_session_ids: [s], created_at: 1, updated_at: 1,
      } as any);
      await ctx.db.insert("pull_request_sessions", { pull_request_id: pr, conversation_id: s, tier: "committed", pr_number: 190, team_id: w.ids.team } as any);
    });
    const first = await settleOf(w, s);
    expect(first.reads).toBe(4);
    expect(first.asked).toBe(0);
    expect(await settleOf(w, s)).toEqual({ reads: 0, asked: 0 });
    // An end nobody recorded is stamped as just that, so the day it gets one the link is due again.
    const stamps = await w.t.run(async (ctx) => (await ctx.db.query("pull_request_sessions").collect()).map((l: any) => l.cleared_for));
    expect(stamps).toContain(0);
  });

  test("an open pull request is not stamped: its end is still to come", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana, { ...BARE });
    await w.link(s);
    await settleOf(w, s);
    expect(await w.stamps()).toEqual([null]);
  });
});

describe("a session's committed links are read through their own index", () => {
  test("five hundred observed links cost nothing: the end judges the session as any other", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await manyMerged(w, s, 510, 20 * DAY, "observed");
    await w.end("merged");
    const cost = await measure(w, (db, scheduler) => clearSessionsForEndedPr({ db, scheduler } as any, w.ids.pr));
    expect(cost.queries).toContain("pull_request_sessions.by_conversation_tier_cleared");
    expect(cost.queries).not.toContain("pull_request_sessions.by_conversation");
    expect(await w.hidden(s)).toBe(true);
  });

  test("the settle job reads them the same way, and still holds a session with more than fifty", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana, { ...BARE });
    await w.daemon(s, "working");
    await w.link(s);
    await w.end("merged", NOW - 10 * 60_000);
    await manyMerged(w, s, 60, 10 * 60_000);
    await w.clear();
    await w.settle(s);
    await w.verdict(s, "done");
    await w.drain();
    expect(await w.hidden(s)).toBe(false);
  });
});
