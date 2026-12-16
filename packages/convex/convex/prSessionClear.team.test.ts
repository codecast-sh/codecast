import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { clearSessionsForEndedPr } from "./prSessionClear";
import { NOW, world } from "./prSessionClear.testkit";

setDefaultTimeout(60_000);

// A team session is acted for the owners who opted in, found from the setting's own index and tested
// against the session: where they sit in the team's member list is no part of it.

/** A team of `size` people owning a session its first member runs; `at` (1-based) is the one who opted in. */
async function bigTeam(size: number, at: number) {
  const w = await world(null);
  const ids = await w.t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Big", created_at: 1 } as any);
    const people: any[] = [];
    for (let i = 1; i <= size; i++) {
      const u = await ctx.db.insert("users", { name: `P${i}`, ...(i === at ? { clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: NOW - 3_600_000 } : {}) } as any);
      await ctx.db.insert("team_memberships", { team_id: team, user_id: u, role: "member", joined_at: i } as any);
      people.push(u);
    }
    return { team, people };
  });
  const s = await w.session(ids.people[0], { team_id: ids.team });
  await w.t.run(async (ctx) => {
    await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: ids.team, added_by: ids.people[0], added_at: 1 } as any);
    await ctx.db.patch(s, { team_owner_team_id: ids.team } as any);
  });
  await w.link(s);
  await w.end("merged", NOW - 10 * 60_000);
  return { w, s, ...ids };
}

describe("a team session whose opted-in member sits far down the member list", () => {
  test("the member at position 60 is acted for: the session closes on their triage row", async () => {
    const { w, s, people } = await bigTeam(60, 60);
    expect(await w.clear()).toEqual({ cleared: 1 });
    const triage = await w.t.run(async (ctx) => ctx.db.query("session_viewer_triage").collect());
    expect(triage.map((r: any) => String(r.user_id))).toEqual([String(people[59])]);
    expect(triage[0].inbox_closed_at).toBeGreaterThan(0);
    expect((await w.stamps())[0]).toBeGreaterThan(0);
  });

  test("the team's member list is never read: only point reads of the one who opted", async () => {
    const { w } = await bigTeam(60, 60);
    const reads: { table: string; index?: string }[] = [];
    await w.t.run(async (ctx) => {
      const db = new Proxy(ctx.db as any, {
        get(target, key) {
          if (key === "query") return (table: string) => {
            const q = target.query(table);
            return new Proxy(q, { get(qt, k) { if (k === "withIndex") return (name: string, ...rest: any[]) => { reads.push({ table, index: name }); return qt.withIndex(name, ...rest); }; const f = qt[k]; return typeof f === "function" ? f.bind(qt) : f; } });
          };
          const v = target[key];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      expect(await clearSessionsForEndedPr({ db, scheduler: ctx.scheduler } as any, w.ids.pr)).toEqual({ cleared: 1 });
    });
    expect(reads.filter((r) => r.table === "team_memberships" && r.index === "by_team_id")).toEqual([]);
    // Point reads of the one person's own membership, a few, and never a scan of the sixty.
    const members = reads.filter((r) => r.table === "team_memberships");
    expect(members.length).toBeLessThanOrEqual(3);
    expect(members.every((r) => r.index === "by_user_team")).toBe(true);
  });

  test("nobody of the team opted: nothing is closed, and the link is judged for this end", async () => {
    const { w, s } = await bigTeam(60, 0);
    await w.t.run(async (ctx) => { await ctx.db.insert("users", { name: "Elsewhere", clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any); });
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual([expect.any(Number)]);
    expect(await w.hidden(s)).toBe(false);
  });
});

describe("who counts as an owner of a team session", () => {
  const triageOf = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => (await ctx.db.query("session_viewer_triage").collect()).map((r: any) => String(r.user_id)));
  /** A team of `members` (not Ana) owns a session Ana runs, and Ana has the setting on. */
  async function ranByAna(members: Record<string, unknown>[]) {
    const w = await world();
    const team = await w.t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "Other", created_at: 1 } as any);
      for (const [i, m] of members.entries()) {
        const u = await ctx.db.insert("users", { name: `M${i}`, ...m } as any);
        await ctx.db.insert("team_memberships", { team_id: team, user_id: u, role: "member", joined_at: i } as any);
      }
      return team;
    });
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: team, added_by: w.ids.ana, added_at: 1 } as any);
      await ctx.db.patch(s, { team_owner_team_id: team } as any);
    });
    await w.link(s);
    await w.end("merged", NOW - 10 * 60_000);
    return { w, s };
  }

  test("the one who runs a session a team owns is no owner of it: nothing closes for them", async () => {
    const { w, s } = await ranByAna([{}, {}]);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await triageOf(w)).toEqual([]);
    expect(await w.hidden(s)).toBe(false);
  });

  test("a person owner other than the runner: the runner's setting closes nothing", async () => {
    const w = await world();
    const cy = await w.t.run(async (ctx) => ctx.db.insert("users", { name: "Cy" } as any));
    const s = await w.session(w.ids.ana);
    await w.ownedBy(s, cy);
    await w.link(s);
    await w.end("merged", NOW - 10 * 60_000);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("an agent account with the setting on is no owner, whatever its team", async () => {
    const w = await world(null);
    const team = await w.t.run(async (ctx) => {
      const team = await ctx.db.insert("teams", { name: "Bots", created_at: 1 } as any);
      const bot = await ctx.db.insert("users", { name: "Bot", is_bot: true, clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: NOW - 3_600_000 } as any);
      const ann = await ctx.db.insert("users", { name: "Ann" } as any);
      for (const [i, u] of [bot, ann].entries()) await ctx.db.insert("team_memberships", { team_id: team, user_id: u, role: "member", joined_at: i } as any);
      return team;
    });
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: team, added_by: w.ids.ana, added_at: 1 } as any);
      await ctx.db.patch(s, { team_owner_team_id: team } as any);
    });
    await w.link(s);
    await w.end("merged", NOW - 10 * 60_000);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await triageOf(w)).toEqual([]);
  });

  test("a session nobody owns is still the runner's: it closes for them", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged", NOW - 10 * 60_000);
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(s)).toBe(true);
  });
});
