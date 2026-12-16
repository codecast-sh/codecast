import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { clearSessionsForEndedPr } from "./prSessionClear";
import { NOW, world } from "./prSessionClear.testkit";

setDefaultTimeout(60_000);

describe("budget and going sessions", () => {
  test("a transaction judges and closes only so many links, then asks for the rest in a run of its own", async () => {
    const w = await world();
    const sessions = [];
    for (let i = 0; i < 30; i++) {
      const s = await w.session(w.ids.ana);
      await w.link(s);
      sessions.push(s);
    }
    await w.end("merged");
    const first = await w.clear();
    expect(first.cleared).toBeGreaterThan(0);
    expect(first.cleared).toBeLessThan(30);
    // It asked for another run at once; the links it judged carry their stamp, so a rerun skips them.
    expect((await w.jobs()).filter((j) => !j.recheck)).toHaveLength(1);
    let total = first.cleared;
    for (let guard = 0; guard < 10 && total < 30; guard++) total += (await w.clear()).cleared;
    expect(total).toBe(30);
    const jobsBefore = (await w.jobs()).length;
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect((await w.jobs()).length).toBe(jobsBefore);
    for (const s of sessions) expect(await w.hidden(s)).toBe(true);
  });

  test("a session still asking or working at the end is not judged for good, and no timer is asked for", async () => {
    const w = await world();
    // The webhook lands while the agent writes its last turn: still running.
    const s = await w.session(w.ids.ana);
    await w.daemon(s, "working");
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual([null]);
    expect(await w.jobs()).toEqual([]);
    // A redelivery while it still runs changes nothing either.
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual([null]);
    expect(await w.jobs()).toEqual([]);
    // Its last turn settles: the settle (prSessionClear.settle.test.ts) is what judges it again.
    await w.settle(s);
    await w.verdict(s, "done");
    await w.drain();
    expect(await w.hidden(s)).toBe(true);
  });

  test("more going sessions than one transaction judges: the run pages on and leaves every going link unstamped", async () => {
    const w = await world();
    const going = [];
    for (let i = 0; i < 25; i++) {
      const s = await w.session(w.ids.ana);
      await w.daemon(s, "working");
      await w.link(s);
      going.push(s);
    }
    // One finished session behind them all: it is past the first transaction's budget.
    const last = await w.session(w.ids.ana);
    await w.link(last);
    await w.end("merged");
    await w.clear();
    const log = await w.drain();
    expect(log.every((r) => r.name === "clearForClosedPr")).toBe(true);
    // No run waits for a look: nothing is scheduled a few minutes out.
    expect((await w.jobs()).filter((j) => j.at > Date.now() + 60_000)).toEqual([]);
    expect(await w.hidden(last)).toBe(true);
    for (const s of going) expect(await w.hidden(s)).toBe(false);
    // Only the finished one is stamped: the going ones wait for their settle.
    expect((await w.stamps()).filter((x) => x !== null)).toHaveLength(1);
    // A redelivery judges the going ones again (they are unstamped) and may page on, but never waits for a look.
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect((await w.jobs()).filter((j) => j.at > Date.now() + 60_000)).toEqual([]);
  });

  test("a pull request with more links than one page: a committed link past the first page still clears", async () => {
    const w = await world();
    for (let i = 0; i < 12; i++) await w.link(await w.session(w.ids.ana), "observed");
    const mine = await w.session(w.ids.ana);
    await w.link(mine);
    await w.end("merged");
    // The page size is an argument so the test stays small; the default is far past any real branch.
    await w.clear({ pageSize: 5 });
    await w.drain();
    expect(await w.hidden(mine)).toBe(true);
  });

  test("pages of one link: none is skipped or read twice, and the page boundary keeps a link that shares its time", async () => {
    const w = await world();
    const all = [];
    for (let i = 0; i < 4; i++) {
      const s = await w.session(w.ids.ana);
      await w.link(s);
      all.push(s);
    }
    await w.end("merged");
    await w.clear({ pageSize: 1 });
    await w.drain();
    for (const s of all) expect(await w.hidden(s)).toBe(true);

    // A run that starts at a link's own time reads that link (a link made in the same instant is not lost),
    // and skips only the ones it names as read.
    const v = await world();
    const three = [];
    for (let i = 0; i < 3; i++) {
      const s = await v.session(v.ids.ana);
      await v.link(s);
      three.push(s);
    }
    await v.end("merged");
    const links = await v.t.run(async (ctx) => (await ctx.db.query("pull_request_sessions").collect()).sort((a: any, b: any) => a._creationTime - b._creationTime));
    expect(await v.clear({ after: links[1]!._creationTime })).toEqual({ cleared: 2 });
    expect(await v.hidden(three[0]!)).toBe(false);
    const u = await world();
    const pair = [];
    for (let i = 0; i < 3; i++) {
      const s = await u.session(u.ids.ana);
      await u.link(s);
      pair.push(s);
    }
    await u.end("merged");
    const ulinks = await u.t.run(async (ctx) => (await ctx.db.query("pull_request_sessions").collect()).sort((a: any, b: any) => a._creationTime - b._creationTime));
    expect(await u.clear({ after: ulinks[1]!._creationTime, seen: [ulinks[1]!._id] })).toEqual({ cleared: 1 });
    expect(await u.hidden(pair[2]!)).toBe(true);
    expect(await u.hidden(pair[1]!)).toBe(false);
  });

  test("a done session parked on a wake (an armed trigger) is left unstamped, and a settle after the wake is gone closes it", async () => {
    const w = await world();
    const once = await w.session(w.ids.ana, { armed_trigger_kind: "once" });
    const standing = await w.session(w.ids.ana, { armed_trigger_kind: "standing" });
    await w.link(once);
    await w.link(standing);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual([null, null]);
    expect(await w.jobs()).toEqual([]);
    for (const s of [once, standing]) expect(await w.hidden(s)).toBe(false);
    // The merge resolves the once-wake; the session settles again, and the standing one is still parked.
    for (const s of [once, standing]) await w.t.run(async (ctx) => ctx.db.patch(s, { armed_trigger_kind: s === once ? "none" : "standing" } as any));
    await w.pinDone(once);
    await w.pinDone(standing);
    await w.drain();
    expect(await w.hidden(once)).toBe(true);
    expect(await w.hidden(standing)).toBe(false);
  });

  test("the page boundary's list of links already read grows across pages that share one time", async () => {
    // Four links made in the same instant, two to a page: the boundary keeps naming every link read at that time.
    const T = 1_000;
    const ids = ["l1", "l2", "l3", "l4"].map((id) => id as any);
    const rows = ids.map((id: string) => ({ _id: id, _creationTime: T, pull_request_id: "pr", tier: "observed", conversation_id: `c-${id}` }));
    const asked: any[] = [];
    const db = {
      get: async () => ({ _id: "pr", state: "merged", merged_at: Date.now() - 1000, closed_at: Date.now() - 1000 }),
      query: (table: string) => table === "users" ? { withIndex: () => ({ take: async () => [{ _id: "u" }] }) } : ({
        withIndex: (_name: string, f: (q: any) => unknown) => {
          let after: number | undefined;
          const q: any = { eq: () => q, gte: (_k: string, v: number) => { after = v; return q; } };
          f(q);
          return { take: async (n: number) => rows.filter((r) => after === undefined || r._creationTime >= after).slice(0, n) };
        },
      }),
    };
    const scheduler = { runAfter: async (_ms: number, _fn: unknown, args: any) => { asked.push(args); } };
    let opts: any = { pageSize: 2 };
    const pages: string[][] = [];
    for (let i = 0; i < 5; i++) {
      asked.length = 0;
      await clearSessionsForEndedPr({ db, scheduler } as any, "pr" as any, opts);
      pages.push(asked.length ? [...asked[0].seen] : []);
      if (!asked.length) break;
      opts = { pageSize: 2, after: asked[0].after, seen: asked[0].seen };
    }
    expect(pages).toEqual([["l1", "l2"], ["l1", "l2", "l3", "l4"], []]);
  });

  test("a pin or a stash is a person's answer, judged at once and never looked at again", async () => {
    const w = await world();
    const pinned = await w.session(w.ids.ana, { inbox_pinned_at: NOW - 1000 });
    await w.link(pinned);
    await w.end("merged");
    await w.clear();
    expect(await w.stamps()).toEqual([expect.any(Number)]);
    expect(await w.jobs()).toEqual([]);
  });
});

describe("what a run reads", () => {
  /** The run as one transaction, counting the queues it reads pending decisions from. */
  const counted = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => {
    let queues = 0;
    const db = new Proxy(ctx.db as any, {
      get(target, key) {
        if (key === "query") return (table: string) => { if (table === "decision_inbox") queues++; return target.query(table); };
        const v = target[key];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const out = await clearSessionsForEndedPr({ db, scheduler: ctx.scheduler } as any, w.ids.pr);
    return { queues, cleared: out.cleared };
  });

  test("five links of one owner load that owner's pending decisions once, not once a link", async () => {
    const w = await world();
    for (let i = 0; i < 5; i++) await w.link(await w.session(w.ids.ana));
    await w.end("merged");
    expect(await counted(w)).toEqual({ queues: 1, cleared: 5 });
  });

  test("a session the row alone refuses spends no decision read", async () => {
    const w = await world();
    const refused = [
      await w.session(w.ids.ana, { session_error: "Turn failed: connection reset" }),
      await w.session(w.ids.ana, { is_subagent: true, parent_conversation_id: await w.session(w.ids.ana) }),
      await w.session(w.ids.ana, { inbox_killed_at: NOW - 1000 }),
      await w.session(w.ids.ana, { inbox_pinned_at: NOW - 1000 }),
    ];
    for (const s of refused) await w.link(s);
    await w.end("merged");
    expect(await counted(w)).toEqual({ queues: 0, cleared: 0 });
  });

  test("a big team session reads decisions only for the owners who opted in", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 60; i++) {
        const u = await ctx.db.insert("users", { name: `Member ${i}` } as any);
        await ctx.db.insert("team_memberships", { team_id: w.ids.team, user_id: u, role: "member", joined_at: 1 } as any);
      }
    });
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any);
      await ctx.db.patch(s, { team_owner_team_id: w.ids.team } as any);
    });
    await w.link(s);
    await w.end("merged");
    // Ana and Bo opted in; the sixty others did not and are never read.
    expect(await counted(w)).toEqual({ queues: 2, cleared: 1 });
    const triage = await w.t.run(async (ctx) => ctx.db.query("session_viewer_triage").collect());
    expect(triage.map((r: any) => String(r.user_id)).sort()).toEqual([String(w.ids.ana), String(w.ids.bo)].sort());
  });
});
