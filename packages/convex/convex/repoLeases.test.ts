import { describe, expect, test } from "bun:test";
import { makeFakeDb, schemaIndexes } from "./testDb";
import schema from "./schema";
import { LEASE_MS, PARK_MS, STALL_MS, WAITER_KEEP_MS, WAITER_REFRESH_MS, WAITER_STALE_MS, leaseCore, placeRunCore, runPlaceCore } from "./repoLeases";
import { ME, NOW, TEAM, YOU, runs, world } from "./repoLeases.testkit";

// The lease on a repository's before-merge deploys through the landing push:
// one holder at a time across machines, named to whoever waits, freed by
// release or by lapsing.

describe("repo leases", () => {
  test("one holder at a time: a second taker is told who holds it and until when, and gets it once released", async () => {
    const w = world();
    expect(await w.call(ME, "take", "t1", NOW, "the merge of PR #7 on laptop")).toEqual({ held: true, expires_at: NOW + LEASE_MS });
    expect(w.tables.repo_leases[0]).toMatchObject({ workspace: `team:${TEAM}`, repository: "codecast-sh/codecast", holder: "the merge of PR #7 on laptop", holder_user_id: ME });
    expect(await w.call(YOU, "take", "t2", NOW + 1000, "cast ship checkout on host")).toEqual({ held: false, holder: "the merge of PR #7 on laptop", since: NOW, expires_at: NOW + LEASE_MS, position: 2, joined: true });
    // The holder taking again (a retry) keeps it.
    expect(await w.call(ME, "take", "t1", NOW + 2000)).toEqual({ held: true, expires_at: NOW + 2000 + LEASE_MS });
    // A release by anyone but the holder frees nothing.
    expect(await w.call(YOU, "release", "t2")).toEqual({ released: false });
    expect(await w.call(ME, "release", "t1")).toEqual({ released: true });
    expect(await w.call(YOU, "take", "t2", NOW + 3000, "cast ship checkout on host")).toEqual({ held: true, expires_at: NOW + 3000 + LEASE_MS });
  });

  test("takers get it in the order they asked, whoever asks first once it is free; a waiter that stops asking drops out", async () => {
    const w = world();
    const USER3 = "users_3";
    w.tables.team_memberships.push({ _id: "m3", user_id: USER3, team_id: TEAM, role: "member", joined_at: 1 }, { _id: "m4", user_id: "users_4", team_id: TEAM, role: "member", joined_at: 1 });
    expect(await w.call(ME, "take", "a", NOW, "merge A")).toMatchObject({ held: true });
    // Three wait, in this order, each told its place and who holds it.
    expect(await w.call(YOU, "take", "b", NOW + 1000, "merge B")).toMatchObject({ held: false, holder: "merge A", position: 2 });
    expect(await w.call(USER3, "take", "c", NOW + 2000, "merge C")).toMatchObject({ held: false, holder: "merge A", position: 3 });
    expect(await w.call("users_4", "take", "d", NOW + 3000, "merge D")).toMatchObject({ held: false, holder: "merge A", position: 4 });
    // Asking again keeps a waiter's place.
    expect(await w.call(YOU, "take", "b", NOW + 4000)).toMatchObject({ held: false, position: 2 });
    expect(await w.call(ME, "release", "a", NOW + 5000)).toEqual({ released: true });
    // Free, but D (last in line) polls first: it waits behind B, who is next.
    expect(await w.call("users_4", "take", "d", NOW + 6000)).toEqual({ held: false, holder: "merge B (next in line)", since: NOW + 1000, expires_at: NOW + 5000, position: 3 });
    expect(await w.call(USER3, "take", "c", NOW + 6500)).toMatchObject({ held: false, position: 2 });
    expect(await w.call(YOU, "take", "b", NOW + 7000, "merge B")).toEqual({ held: true, expires_at: NOW + 7000 + LEASE_MS });
    expect(w.tables.repo_leases[0]).toMatchObject({ token: "b", holder: "merge B", holder_user_id: YOU, acquired_at: NOW + 7000 });
    expect(w.tables.repo_leases[0].waiters.map((x: any) => x.token)).toEqual(["c", "d"]);
    // C dies (stops asking); D keeps asking. When B releases, C has dropped out and D is first. C's ask at +6.5s only
    // read the row, so its stored place is its first ask's (+2s), kept for a refresh window past the minute.
    const later = NOW + 7000 + WAITER_STALE_MS + WAITER_REFRESH_MS;
    expect(await w.call("users_4", "take", "d", NOW + 30_000)).toMatchObject({ held: false, holder: "merge B", position: 3 });
    expect(await w.call("users_4", "take", "d", later - 1000)).toMatchObject({ held: false, holder: "merge B", position: 2 });
    expect(await w.call(YOU, "release", "b", later + 1000)).toEqual({ released: true });
    expect(await w.call("users_4", "take", "d", later + 2000, "merge D")).toEqual({ held: true, expires_at: later + 2000 + LEASE_MS });
    expect(w.tables.repo_leases).toHaveLength(1);
    expect(w.tables.repo_leases[0]).toMatchObject({ token: "d", holder: "merge D" });
    // Patch 64: absent C held up nobody, but keeps its place for WAITER_KEEP_MS (it used to be dropped at 80 s).
    expect(w.tables.repo_leases[0].waiters.map((x: any) => ({ token: x.token, since: x.since }))).toEqual([{ token: "c", since: NOW + 2000 }]);
    // C coming back is next, with its first since; a waiter that gives up (release) leaves the line.
    expect(await w.call(USER3, "take", "c", later + 3000)).toMatchObject({ held: false, position: 2 });
    expect(w.tables.repo_leases[0].waiters[0]).toMatchObject({ token: "c", since: NOW + 2000 });
    expect(await w.call(USER3, "release", "c", later + 4000)).toEqual({ released: false });
    expect(w.tables.repo_leases[0].waiters).toBeUndefined();
    // With no line, a release deletes the row.
    expect(await w.call("users_4", "release", "d", later + 5000)).toEqual({ released: true });
    expect(w.tables.repo_leases).toEqual([]);
  });

  test("a renewal keeps a live lease; a lapsed one goes to the next taker, and its old holder's renewal is refused", async () => {
    const w = world();
    await w.call(ME, "take", "t1", NOW, "merge A");
    expect(await w.call(ME, "renew", "t1", NOW + LEASE_MS - 1)).toEqual({ held: true, expires_at: NOW + 2 * LEASE_MS - 1 });
    const lapsed = NOW + 3 * LEASE_MS;
    expect(await w.call(YOU, "take", "t2", lapsed, "merge B")).toEqual({ held: true, expires_at: lapsed + LEASE_MS });
    expect(await w.call(ME, "renew", "t1", lapsed + 1)).toEqual({ held: false, holder: "merge B", since: lapsed, expires_at: lapsed + LEASE_MS });
    expect(w.tables.repo_leases).toHaveLength(1);
  });

  test("a renewal never takes a lease back: with no row, or another holder's, it is refused and leaves the table alone", async () => {
    const w = world();
    await w.call(ME, "take", "t1", NOW, "merge A on a laptop that sleeps");
    const lapsed = NOW + 3 * LEASE_MS;
    // While A sleeps, B takes the lapsed lease, merges and releases it.
    expect(await w.call(YOU, "take", "t2", lapsed, "merge B")).toEqual({ held: true, expires_at: lapsed + LEASE_MS });
    expect(await w.call(YOU, "release", "t2")).toEqual({ released: true });
    // A wakes: its renewal finds no row, and must not insert one.
    expect(await w.call(ME, "renew", "t1", lapsed + 5000)).toMatchObject({ held: false });
    expect(w.tables.repo_leases).toEqual([]);
    // A token that never held it renews nothing either, and only a take gets it.
    expect(await w.call(YOU, "renew", "never", lapsed + 6000)).toMatchObject({ held: false });
    expect(w.tables.repo_leases).toEqual([]);
    expect(await w.call(ME, "take", "t1", lapsed + 7000)).toEqual({ held: true, expires_at: lapsed + 7000 + LEASE_MS });
  });

  test("a station's lease is its run's workspace's, however many teams connected the repository", async () => {
    const OTHER = "teams_other" as any;
    const tables: Record<string, any[]> = {
      team_memberships: [
        { _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 },
        { _id: "m2", user_id: ME, team_id: OTHER, role: "member", joined_at: 1 },
        { _id: "m3", user_id: YOU, team_id: TEAM, role: "member", joined_at: 1 },
      ],
      // Two of ME's teams connected the repository, so the repository alone names no team.
      repo_sources: [
        { _id: "rs1", repository: "codecast-sh/codecast", team_id: TEAM },
        { _id: "rs2", repository: "codecast-sh/codecast", team_id: OTHER },
      ],
      workflow_runs: [{ _id: "workflow_runs_1", workspace: `team:${OTHER}`, team_id: OTHER, user_id: ME }],
      repo_leases: [],
    };
    const ctx: any = { db: makeFakeDb(tables, { indexes: schemaIndexes(schema as any) }) };
    const call = (user: string, args: Record<string, unknown>) => leaseCore(ctx, user as any, { repository: "codecast-sh/codecast", op: "take", token: "t1", holder: "merge", ...args }, NOW);
    await expect(call(ME, {})).rejects.toThrow("More than one of your teams works on codecast-sh/codecast");
    expect(await call(ME, { run_id: "workflow_runs_1" })).toEqual({ held: true, expires_at: NOW + LEASE_MS });
    expect(tables.repo_leases[0]).toMatchObject({ workspace: `team:${OTHER}`, team_id: OTHER, repository: "codecast-sh/codecast" });
    // Someone outside the run's workspace cannot lease through it.
    await expect(call(YOU, { run_id: "workflow_runs_1", token: "t2" })).rejects.toThrow("No run workflow_runs_1 you can lease a repository for.");
  });

  test("one lease per repository: a personal run and a team's cast ship checkout exclude each other, and an outsider is refused", async () => {
    const STRANGER = "users_stranger";
    const tables: Record<string, any[]> = {
      team_memberships: [{ _id: "m1", user_id: YOU, team_id: TEAM, role: "member", joined_at: 1 }],
      repo_sources: [{ _id: "rs1", repository: "codecast-sh/codecast", team_id: TEAM }],
      // ME's run lives in ME's own workspace, which published the repository's deploy targets; YOU's checkout resolves
      // the repository's team.
      workflow_runs: [{ _id: "workflow_runs_mine", workspace: `user:${ME}`, user_id: ME }],
      deploy_targets: [{ _id: "dt1", workspace: `user:${ME}`, repository: "codecast-sh/codecast", name: "web" }],
      repo_leases: [],
    };
    const ctx: any = { db: makeFakeDb(tables, { indexes: schemaIndexes(schema as any) }) };
    const call = (user: string, op: "take" | "release", token: string, extra: Record<string, unknown> = {}, at = NOW) =>
      leaseCore(ctx, user as any, { repository: "codecast-sh/codecast", op, token, ...extra }, at);
    expect(await call(ME, "take", "run", { run_id: "workflow_runs_mine", holder: "the merge of PR #7" })).toEqual({ held: true, expires_at: NOW + LEASE_MS });
    expect(tables.repo_leases[0]).toMatchObject({ workspace: `user:${ME}`, repository: "codecast-sh/codecast", holder_user_id: ME });
    expect(await call(YOU, "take", "checkout", { holder: "cast ship checkout" }, NOW + 1000)).toEqual({ held: false, holder: "the merge of PR #7", since: NOW, expires_at: NOW + LEASE_MS, position: 2, joined: true });
    expect(await call(ME, "release", "run", { run_id: "workflow_runs_mine" })).toEqual({ released: true });
    expect(await call(YOU, "take", "checkout", { holder: "cast ship checkout" }, NOW + 2000)).toEqual({ held: true, expires_at: NOW + 2000 + LEASE_MS });
    expect(tables.repo_leases[0]).toMatchObject({ workspace: `team:${TEAM}`, team_id: TEAM });
    expect(await call(ME, "take", "run", { run_id: "workflow_runs_mine" }, NOW + 3000)).toEqual({ held: false, holder: "cast ship checkout", since: NOW + 2000, expires_at: NOW + 2000 + LEASE_MS, position: 2, joined: true });
    // Someone with neither the run's workspace nor a team on the repository takes nothing.
    await expect(call(STRANGER, "take", "x", { run_id: "workflow_runs_mine" })).rejects.toThrow("No run workflow_runs_mine you can lease a repository for.");
    await expect(call(STRANGER, "take", "x")).rejects.toThrow("None of your teams has codecast-sh/codecast connected");
    expect(tables.repo_leases).toHaveLength(1);
  });

  test("a run of one's own is no pass to another repository's lease, and the refusal names no holder", async () => {
    const OUTSIDER = "users_outsider";
    const tables: Record<string, any[]> = {
      team_memberships: [{ _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 }],
      repo_sources: [{ _id: "rs1", repository: "codecast-sh/codecast", team_id: TEAM }],
      // The outsider's run is theirs, in their own workspace, which works on nothing of codecast's.
      workflow_runs: [{ _id: "workflow_runs_theirs", workspace: `user:${OUTSIDER}`, user_id: OUTSIDER }],
      repo_leases: [],
    };
    const ctx: any = { db: makeFakeDb(tables, { indexes: schemaIndexes(schema as any) }) };
    const call = (user: string, op: "take" | "renew", token: string, extra: Record<string, unknown> = {}) =>
      leaseCore(ctx, user as any, { repository: "codecast-sh/codecast", op, token, ...extra }, NOW);
    expect(await call(ME, "take", "mine", { holder: "the merge of PR #7 on laptop" })).toMatchObject({ held: true });
    for (const op of ["take", "renew"] as const) {
      const refused = await call(OUTSIDER, op, "theirs", { run_id: "workflow_runs_theirs", holder: "outsider" }).then((a) => JSON.stringify(a), (e: Error) => e.message);
      expect(refused).toBe("Run workflow_runs_theirs cannot lease codecast-sh/codecast: neither its workspace nor any of your teams works on it.");
      expect(refused).not.toContain("PR #7");
    }
    expect(tables.repo_leases).toHaveLength(1);
    expect(tables.repo_leases[0]).toMatchObject({ token: "mine", holder_user_id: ME });
  });

  test("a named team must work on the repository: a team of one's own is no pass to another's lease, and the refusal names no holder", async () => {
    const MINE = "teams_mine" as any;
    const tables: Record<string, any[]> = {
      team_memberships: [
        { _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 },
        { _id: "m2", user_id: YOU, team_id: MINE, role: "admin", joined_at: 1 },
      ],
      repo_sources: [{ _id: "rs1", repository: "codecast-sh/codecast", team_id: TEAM }],
      // MINE published deploy targets for its own repository only.
      deploy_targets: [{ _id: "dt1", workspace: `team:${MINE}`, repository: "you/yours", name: "web" }],
      repo_leases: [],
    };
    const ctx: any = { db: makeFakeDb(tables, { indexes: schemaIndexes(schema as any) }) };
    const call = (user: string, repository: string, op: "take" | "renew", token: string, team_id: any) =>
      leaseCore(ctx, user as any, { repository, op, token, team_id, holder: user }, NOW);
    expect(await call(ME, "codecast-sh/codecast", "take", "mine", TEAM)).toMatchObject({ held: true });
    for (const op of ["take", "renew"] as const) {
      const refused = await call(YOU, "codecast-sh/codecast", op, "theirs", MINE).then((a) => JSON.stringify(a), (e: Error) => e.message);
      expect(refused).toBe(`Team ${MINE} cannot lease codecast-sh/codecast: it does not work on it.`);
    }
    // A team that is not one's own is refused as before.
    await expect(call(YOU, "codecast-sh/codecast", "take", "theirs", TEAM)).rejects.toThrow();
    expect(tables.repo_leases).toHaveLength(1);
    expect(tables.repo_leases[0]).toMatchObject({ token: "mine", holder_user_id: ME });
    // The team's own repository (its deploy targets) it leases.
    expect(await call(YOU, "you/yours", "take", "theirs", MINE)).toMatchObject({ held: true });
  });

  test("a run's team_id (routing) grants nothing: only its workspace's team counts", async () => {
    const tables: Record<string, any[]> = {
      team_memberships: [{ _id: "m1", user_id: YOU, team_id: TEAM, role: "member", joined_at: 1 }],
      repo_sources: [{ _id: "rs1", repository: "codecast-sh/codecast", team_id: TEAM }],
      // Routed to TEAM's inbox, but private to ME: its workspace is ME's own, which works on nothing of TEAM's.
      workflow_runs: [{ _id: "workflow_runs_routed", workspace: `user:${ME}`, team_id: TEAM, user_id: ME }],
      repo_leases: [],
    };
    const ctx: any = { db: makeFakeDb(tables, { indexes: schemaIndexes(schema as any) }) };
    await expect(leaseCore(ctx, ME as any, { repository: "codecast-sh/codecast", op: "take", token: "t", holder: "merge", run_id: "workflow_runs_routed" }, NOW)).rejects.toThrow("cannot lease codecast-sh/codecast");
    expect(tables.repo_leases).toEqual([]);
  });
  test("a waiter keeps its place for a full minute from its last ask, even one that only read the row", async () => {
    const w = world();
    await w.call(ME, "take", "a", NOW, "merge A");
    await w.call(YOU, "take", "b", NOW + 1000, "merge B");
    // B's ask at +46s refreshes its stored place (45s after it joined); its last ask, at +80s, only reads.
    expect(await w.call(YOU, "take", "b", NOW + 46_000)).toMatchObject({ held: false, position: 2 });
    expect(await w.call(YOU, "take", "b", NOW + 80_000)).toMatchObject({ held: false, position: 2 });
    expect(await w.call(ME, "release", "a", NOW + 81_000)).toEqual({ released: true });
    // A minute after that last ask, B (a Merge station run again with its kept token) is still first in line.
    expect(await w.call(ME, "take", "z", NOW + 80_000 + WAITER_STALE_MS, "merge Z")).toMatchObject({ held: false, holder: "merge B (next in line)", position: 2 });
    expect(await w.call(YOU, "take", "b", NOW + 80_000 + WAITER_STALE_MS)).toMatchObject({ held: true });
  });

  test("a line of waiters polling every 5s writes the row only to refresh each place, and every place holds", async () => {
    const w = world();
    const users = Array.from({ length: 24 }, (_, i) => `users_w${i}`);
    users.forEach((u, i) => w.tables.team_memberships.push({ _id: `mw${i}`, user_id: u, team_id: TEAM, role: "member", joined_at: 1 }));
    await w.call(ME, "take", "holder", NOW, "merge A");
    const db = w.tables;
    let writes = 0;
    const row = () => db.repo_leases[0];
    const before = () => JSON.stringify(row());
    // Five minutes of every waiter asking every 5s while A renews each minute.
    for (let t = 0; t < 5 * 60_000; t += 5000) {
      for (const [i, u] of users.entries()) {
        const was = before();
        expect(await w.call(u, "take", `w${i}`, NOW + 1 + t + i)).toMatchObject({ held: false, holder: "merge A", position: i + 2 });
        if (before() !== was) writes++;
      }
      if (t % 60_000 === 0) await w.call(ME, "renew", "holder", NOW + t);
    }
    // 24 joins, then one refresh per waiter per WAITER_REFRESH_MS: fewer than two writes a minute for its 12 asks.
    expect(writes).toBeLessThanOrEqual(24 * Math.ceil(5 * 60_000 / WAITER_REFRESH_MS + 1));
    expect(writes).toBeLessThan(24 * 60 / 3);
    expect(row().waiters).toHaveLength(24);
  });

  // ct-111806: a Merge in line read "running, 29m so far" on `cast workflow show`, and its owner took that for a lost
  // place. The run's own read says where it stands, from what its station's takes wrote on the line.
  describe("a run's place in the line", () => {
    test("a waiting run gets its place, the line's length with the holder, and when it joined", async () => {
      const r = runs(4);
      await r.take(0, NOW);
      await r.take(1, NOW + 1000);
      await r.take(2, NOW + 2000);
      await r.take(3, NOW + 3000);
      expect(await r.place(2, NOW + 4000)).toEqual({ repository: "codecast-sh/codecast", holds: false, position: 3, of: 4, since: NOW + 2000 });
      // Freed with a line, the first waiter is 1st.
      await r.take(0, NOW + 5000);
      await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "release", token: "t0", run_id: r.ids[0] }, NOW + 5000);
      expect(await r.place(1, NOW + 6000)).toEqual({ repository: "codecast-sh/codecast", holds: false, position: 1, of: 3, since: NOW + 1000 });
    });

    test("a holding run says it holds the lease and since when", async () => {
      const r = runs(2);
      await r.take(0, NOW);
      await r.take(1, NOW + 1000);
      expect(await r.place(0, NOW + 2000)).toEqual({ repository: "codecast-sh/codecast", holds: true, since: NOW });
      // The next in line takes it on release, and holds it from then.
      await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "release", token: "t0", run_id: r.ids[0] }, NOW + 3000);
      await r.take(1, NOW + 4000);
      expect(await r.place(1, NOW + 5000)).toEqual({ repository: "codecast-sh/codecast", holds: true, since: NOW + 4000 });
      await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "release", token: "t1", run_id: r.ids[1] }, NOW + 6000);
      await r.take(0, NOW + 7000);
      // A lapsed lease is held by nobody.
      expect(await r.place(0, NOW + 7000 + LEASE_MS + 1)).toBeNull();
    });

    test("a run in no line has no place, nor does one the caller cannot read", async () => {
      const r = runs(3);
      await r.take(0, NOW);
      await r.take(1, NOW + 1000);
      expect(await r.place(2, NOW + 2000)).toBeNull();
      expect(await r.place(1, NOW + 2000, "users_stranger")).toBeNull();
      expect(await runPlaceCore(r.ctx, ME as any, "not-a-run", NOW)).toBeNull();
    });

    test("a kept token asked again keeps its first since, and a waiter from before runs were kept gains its run", async () => {
      const r = runs(3);
      await r.take(0, NOW);
      await r.take(1, NOW + 1000);
      // Merge asked again on later visits with its kept token, each a refreshing write: still the first join's since.
      const LATER = NOW + 5 * 60_000;
      for (let t = NOW + 30_000; t <= LATER; t += 30_000) await r.take(1, t);
      await r.take(0, LATER); // the holder takes again, which renews it
      expect(await r.place(1, LATER)).toEqual({ repository: "codecast-sh/codecast", holds: false, position: 2, of: 2, since: NOW + 1000 });
      // A waiter written before runs were kept has no run, so its run has no place until its next refreshing take.
      r.tables.repo_leases[0].waiters.push({ token: "t2", holder: "old", since: NOW + 2000, seen_at: LATER });
      expect(await r.place(2, LATER + 1000)).toBeNull();
      await r.take(2, LATER + WAITER_REFRESH_MS);
      expect(await r.place(2, LATER + WAITER_REFRESH_MS)).toMatchObject({ position: 3, of: 3, since: NOW + 2000 });
    });

    test("a run waiting in another repository's line gets that line's place, never this one's", async () => {
      const r = runs(4);
      await r.take(0, NOW);
      await r.take(1, NOW + 1000);
      await r.take(2, NOW + 2000, "codecast-sh/other");
      await r.take(3, NOW + 3000, "codecast-sh/other");
      expect(await r.place(3, NOW + 4000)).toEqual({ repository: "codecast-sh/other", holds: false, position: 2, of: 2, since: NOW + 3000 });
      expect(await r.place(1, NOW + 4000)).toEqual({ repository: "codecast-sh/codecast", holds: false, position: 2, of: 2, since: NOW + 1000 });
    });

    test("the place names no holder, task or host", async () => {
      const r = runs(3);
      await r.take(0, NOW);
      await r.take(1, NOW + 1000);
      await r.take(2, NOW + 2000);
      const text = JSON.stringify([await r.place(1, NOW + 3000), await r.place(2, NOW + 3000), await r.place(0, NOW + 3000)]);
      expect(text).not.toMatch(/merge of|ct-|host-|workflow_runs_|users_|t[0-9]"/);
    });

    // Patch 64 (2026-12-15): Union's line had 67 waiters, and every Merge that ran out its 120m wait and asked again
    // with its kept token rejoined at the back (ct-111390), as did one whose asks were refused by write conflicts for
    // 80 s (ct-112114, 35th to 68th). An absent waiter now keeps its place for WAITER_KEEP_MS and holds up nobody.
    describe("an absent waiter", () => {
      const R = "codecast-sh/codecast";
      const keepAsking = async (r: ReturnType<typeof runs>, i: number, from: number, to: number) => {
        for (let t = from; t <= to; t += WAITER_REFRESH_MS) await r.take(i, t);
      };
      const tokens = (r: ReturnType<typeof runs>) => (r.tables.repo_leases[0].waiters ?? []).map((w: any) => w.token);

      test("keeps its place through a 3-minute gap, and is passed over at the front while it is away", async () => {
        const r = runs(4);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000);
        await r.take(3, NOW + 3000);
        // Run 1 goes quiet for 3 minutes; runs 2 and 3 keep asking. Run 1 holds up neither of them.
        await keepAsking(r, 2, NOW + 22_000, NOW + 140_000);
        await keepAsking(r, 3, NOW + 23_000, NOW + 141_000);
        expect(await r.take(2, NOW + 142_000)).toMatchObject({ held: false, position: 2 });
        await leaseCore(r.ctx, ME as any, { repository: R, op: "release", token: "t0", run_id: r.ids[0] }, NOW + 150_000);
        expect(tokens(r)).toEqual(["t1", "t2", "t3"]);
        // Free, run 3 asks first: the next in line is run 2, the first present waiter, not absent run 1.
        expect(await r.take(3, NOW + 151_000)).toMatchObject({ held: false, holder: "merge of ct-2 on host-2 (next in line)", position: 2 });
        expect(await r.take(2, NOW + 152_000)).toEqual({ held: true, expires_at: NOW + 152_000 + LEASE_MS });
        // Run 1 keeps its place ahead of run 3, with its first since, and is next when it asks again.
        expect(tokens(r)).toEqual(["t1", "t3"]);
        expect(await r.take(1, NOW + 181_000)).toMatchObject({ held: false, holder: "merge of ct-2 on host-2", position: 2 });
        expect(r.tables.repo_leases[0].waiters[0]).toMatchObject({ token: "t1", since: NOW + 1000, seen_at: NOW + 181_000 });
        expect(await r.take(3, NOW + 182_000)).toMatchObject({ held: false, position: 3 });
      });

      test("is gone once it has been away longer than the keep window", async () => {
        const r = runs(3);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000);
        // The holder renews and run 2 asks throughout; run 1 is away.
        for (let t = NOW + 22_000; t <= NOW + 1000 + WAITER_KEEP_MS + WAITER_REFRESH_MS; t += WAITER_REFRESH_MS) {
          await r.take(0, t);
          await r.take(2, t + 1);
        }
        expect(tokens(r)).toEqual(["t2"]);
        // Run 1 asking again now joins at the back with a new since.
        const back = NOW + 1000 + WAITER_KEEP_MS + 2 * WAITER_REFRESH_MS;
        expect(await r.take(1, back)).toMatchObject({ held: false, position: 3 });
        expect(r.tables.repo_leases[0].waiters.find((w: any) => w.token === "t1")).toMatchObject({ since: back });
        expect(tokens(r)).toEqual(["t2", "t1"]);
      });

      test("ct-111390: a Merge whose wait ran out asks again with its kept token two minutes later and keeps its since and place", async () => {
        const r = runs(3);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000);
        // Merge's wait runs out at +5m; its next visit asks again at +7m with the same token. Run 2 asks throughout.
        await keepAsking(r, 1, NOW + 21_000, NOW + 5 * 60_000);
        await keepAsking(r, 2, NOW + 22_000, NOW + 7 * 60_000);
        expect(await r.take(2, NOW + 7 * 60_000 + 5000)).toMatchObject({ position: 2 });
        const retake = NOW + 7 * 60_000 + 10_000;
        expect(await r.take(1, retake)).toMatchObject({ held: false, position: 2 });
        expect(r.tables.repo_leases[0].waiters[0]).toMatchObject({ token: "t1", since: NOW + 1000 });
        expect(await r.take(2, retake + WAITER_REFRESH_MS)).toMatchObject({ position: 3 });
      });

      test("a run between visits still has its place when its page asks", async () => {
        const r = runs(3);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000);
        await keepAsking(r, 2, NOW + 22_000, NOW + 4 * 60_000);
        // Run 1 has not asked for 4 minutes: absent, its place kept. Present run 2 is not counted behind it.
        expect(await r.place(1, NOW + 4 * 60_000)).toEqual({ repository: R, holds: false, position: 2, of: 3, since: NOW + 1000 });
        expect(await r.place(2, NOW + 4 * 60_000)).toEqual({ repository: R, holds: false, position: 2, of: 2, since: NOW + 2000 });
        expect(await r.place(1, NOW + 1000 + WAITER_KEEP_MS + 1)).toBeNull();
      });

      // ct-116047 (2026-12-21): a landing 25th in line had its command killed, its driver came back after the keep
      // window, and it rejoined at the back. While its run is live, its place is kept for up to PARK_MS.
      describe("whose run is still going", () => {
        const MIN = 60_000;
        /** Run 0 holds and keeps renewing, run 1 joined and went away, run 2 joined after it and keeps asking. */
        const away = async (until: number, status = "running", more?: (r: ReturnType<typeof runs>) => void) => {
          const r = runs(5);
          for (const run of r.tables.workflow_runs) run.status = "running";
          await r.take(0, NOW);
          await r.take(1, NOW + 1000);
          await r.take(2, NOW + 2000);
          r.tables.workflow_runs[1].status = status;
          more?.(r);
          for (let t = NOW + 5 * MIN; t < until; t += 5 * MIN) {
            await r.take(0, t);
            await r.take(2, t + 1);
          }
          return r;
        };
        const release = (r: ReturnType<typeof runs>, i: number, at: number) =>
          leaseCore(r.ctx, ME as any, { repository: R, op: "release", token: `t${i}`, run_id: r.ids[i] }, at);

        for (const [name, gap] of [["20 minutes", 20 * MIN], ["3 hours", 180 * MIN]] as const) {
          test(`keeps its place through ${name} and is next once it asks again`, async () => {
            const back = NOW + 1000 + gap;
            const r = await away(back);
            expect(tokens(r)).toEqual(["t1", "t2"]);
            await r.take(3, back - 1);
            expect(await r.place(1, back)).toEqual({ repository: R, holds: false, position: 2, of: expect.any(Number), since: NOW + 1000 });
            const again = await r.take(1, back);
            expect(again).toMatchObject({ held: false, position: 2 });
            expect(again).not.toHaveProperty("joined");
            expect(r.tables.repo_leases[0].waiters[0]).toMatchObject({ token: "t1", since: NOW + 1000, seen_at: back });
            await release(r, 0, back + 1000);
            expect(await r.take(3, back + 2000)).toMatchObject({ held: false });
            expect(await r.take(1, back + 3000)).toMatchObject({ held: true });
          });
        }

        test("holds up nobody: those behind it are granted while it is away, and it stays ahead of the rest", async () => {
          const at = NOW + 30 * MIN;
          const r = await away(at);
          await r.take(2, at);
          await r.take(3, at);
          await release(r, 0, at + 1000);
          expect(await r.take(3, at + 2000)).toMatchObject({ held: false, holder: "merge of ct-2 on host-2 (next in line)", position: 2 });
          expect(await r.take(2, at + 3000)).toMatchObject({ held: true });
          await release(r, 2, at + 4000);
          expect(await r.take(3, at + 5000)).toMatchObject({ held: true });
          expect(tokens(r)).toEqual(["t1"]);
          expect((await r.history(ME, at + 6000)).waiting).toEqual([]);
          expect(await r.take(1, at + 7000)).toMatchObject({ held: false, position: 2 });
        });

        test("a paused run is still going", async () => {
          expect(tokens(await away(NOW + 30 * MIN, "paused"))).toEqual(["t1", "t2"]);
        });

        for (const status of ["completed", "failed", "gone"]) {
          test(`a run that is ${status} loses the place at the next write past 15 minutes, and its row says so`, async () => {
            const back = NOW + 21 * MIN;
            const r = await away(back, status, (w) => { if (status === "gone") w.tables.workflow_runs.splice(1, 1); });
            expect(tokens(r)).toEqual(["t2"]);
            if (status === "gone") return;
            expect(r.tables.workflow_runs[1].lease_place).toBeUndefined();
            expect(await r.place(1, back)).toBeNull();
          });
        }

        test("a run that ends while its waiter is away past the window drops at the next write", async () => {
          const at = NOW + 60 * MIN;
          const r = await away(at);
          expect(tokens(r)).toEqual(["t1", "t2"]);
          r.tables.workflow_runs[1].status = "failed";
          expect(await r.place(1, at)).toBeNull();
          await r.take(2, at + 1);
          expect(tokens(r)).toEqual(["t2"]);
          expect(await r.take(1, at + 1000)).toMatchObject({ joined: true, position: 3 });
        });

        test("is gone after PARK_MS away, its run still going", async () => {
          const back = NOW + 1000 + PARK_MS;
          const r = await away(back - 1);
          expect(tokens(r)).toEqual(["t1", "t2"]);
          await r.take(0, back);
          await r.take(2, back + WAITER_REFRESH_MS);
          expect(tokens(r)).toEqual(["t2"]);
          expect(await r.take(1, back + MIN)).toMatchObject({ held: false, joined: true, position: 3 });
        });

        test("without a run it drops at 15 minutes", async () => {
          const r = await away(NOW + 21 * MIN, "running", (w) => { delete w.tables.repo_leases[0].waiters[0].run_id; });
          expect(tokens(r)).toEqual(["t2"]);
        });

        test("a place its run has left for another drops at 15 minutes, so a run keeps one place", async () => {
          const at = NOW + 30 * MIN;
          const r = await away(at);
          await r.take(1, at, R, "t1-new");
          await r.take(2, at + MIN);
          expect(tokens(r)).toEqual(["t2", "t1-new"]);
          expect(await r.place(1, at + MIN)).toMatchObject({ since: at });
        });

        test("asks between refreshes write nothing, and a line that asked lately reads no waiter's run", async () => {
          const at = NOW + 60 * MIN;
          const r = await away(at);
          await r.take(0, at);
          await r.take(2, at);
          const before = JSON.stringify(r.tables);
          for (let t = at + 5000; t < at + WAITER_REFRESH_MS; t += 5000) await r.take(2, t);
          expect(JSON.stringify(r.tables)).toBe(before);
          await r.take(1, at + WAITER_REFRESH_MS);
          const read: string[] = [];
          const get = r.ctx.db.get;
          r.ctx.db.get = (id: string) => { read.push(id); return get(id); };
          await r.take(2, at + WAITER_REFRESH_MS - 1);
          expect(read).not.toContain(r.ids[1]);
        });
      });

      test("placeRun puts a lost place back where its first join puts it, dry unless told otherwise", async () => {
        const r = runs(4);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000);
        // Run 3 lost its place (first joined at +500) and rejoined at the back at +3000.
        await r.take(3, NOW + 3000);
        const before = JSON.stringify(r.tables.repo_leases[0].waiters);
        const args = { repository: "Codecast-sh/Codecast", run_id: r.ids[3], since: NOW + 500, reason: "lost its place at Merge's re-ask" };
        expect(await placeRunCore(r.ctx, args, NOW + 4000)).toEqual({ dry: true, repository: R, run_id: r.ids[3], from: 3, to: 1, of: 3, since: NOW + 500 });
        expect(JSON.stringify(r.tables.repo_leases[0].waiters)).toBe(before);
        expect(await placeRunCore(r.ctx, { ...args, dry: false }, NOW + 4000)).toMatchObject({ dry: false, from: 3, to: 1 });
        expect(tokens(r)).toEqual(["t3", "t1", "t2"]);
        expect(r.tables.repo_leases[0].waiters[0]).toEqual({ token: "t3", holder: "merge of ct-3 on host-3", since: NOW + 500, seen_at: NOW + 3000, run_id: r.ids[3] });
        expect(await r.take(3, NOW + 30_000)).toMatchObject({ held: false, position: 2 });
        expect(await r.place(3, NOW + 30_000)).toMatchObject({ position: 2, since: NOW + 500 });
      });

      test("two restores applied earliest first leave the line in first-join order", async () => {
        const r = runs(5);
        await r.take(0, NOW);
        await r.take(1, NOW + 10_000);
        await r.take(2, NOW + 20_000);
        // Runs 3 and 4 first joined at +5s and +15s, lost their places, and rejoined at the back.
        await r.take(4, NOW + 30_000);
        await r.take(3, NOW + 31_000);
        expect(tokens(r)).toEqual(["t1", "t2", "t4", "t3"]);
        expect(await placeRunCore(r.ctx, { repository: R, run_id: r.ids[3], since: NOW + 5000, dry: false }, NOW + 32_000)).toMatchObject({ from: 4, to: 1 });
        expect(await placeRunCore(r.ctx, { repository: R, run_id: r.ids[4], since: NOW + 15_000, dry: false }, NOW + 32_000)).toMatchObject({ from: 4, to: 3 });
        expect(tokens(r)).toEqual(["t3", "t1", "t4", "t2"]);
        const sinces = r.tables.repo_leases[0].waiters.map((w: any) => w.since);
        expect(sinces).toEqual([...sinces].sort((a: number, b: number) => a - b));
      });

      test("placeRun refuses a run with no place and a since later than the run's own", async () => {
        const r = runs(3);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000);
        const before = JSON.stringify(r.tables.repo_leases[0].waiters);
        await expect(placeRunCore(r.ctx, { repository: R, run_id: "workflow_runs_9", since: NOW, dry: false }, NOW + 3000)).rejects.toThrow("has no place");
        await expect(placeRunCore(r.ctx, { repository: R, run_id: r.ids[1], since: NOW + 1500, dry: false }, NOW + 3000)).rejects.toThrow("only moves a run forward");
        expect(JSON.stringify(r.tables.repo_leases[0].waiters)).toBe(before);
      });
  });
  });

  // ct-111614: a Land whose deploy step sat 48 minutes doing nothing kept renewing, and the fixes for red main behind it
  // waited until people cancelled it.
  describe("a holder must prove progress", () => {
    const renew = (w: ReturnType<typeof world>, user: string, token: string, at: number, idle_ms: number, doing = "convex") => {
      return leaseCore((w as any).ctx, user as any, { repository: "codecast-sh/codecast", op: "renew", token, team_id: TEAM, idle_ms, doing }, at);
    };
    const stallWorld = () => {
      const tables: Record<string, any[]> = {
        team_memberships: [
          { _id: "m1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 },
          { _id: "m2", user_id: YOU, team_id: TEAM, role: "member", joined_at: 1 },
        ],
        repo_sources: [{ _id: "rs1", repository: "codecast-sh/codecast", team_id: TEAM }],
        repo_leases: [],
      };
      const ctx: any = { db: makeFakeDb(tables, { indexes: schemaIndexes(schema as any), strictPatch: true }) };
      const call = (user: string, op: "take" | "renew" | "release", token: string, at = NOW, holder?: string) =>
        leaseCore(ctx, user as any, { repository: "codecast-sh/codecast", op, token, team_id: TEAM, ...(holder ? { holder } : {}) }, at);
      return { tables, ctx, call };
    };

    test("a holder whose step shows no progress for STALL_MS is told why on its renewal, and the next in line gets it once it releases", async () => {
      const w = stallWorld();
      expect(await w.call(ME, "take", "a", NOW, "landing A")).toMatchObject({ held: true });
      expect(await w.call(YOU, "take", "b", NOW + 1000, "landing B")).toMatchObject({ held: false, holder: "landing A" });
      // Renewals keep coming from a live station, but the step has done nothing for ten minutes.
      expect(await renew(w as any, ME, "a", NOW + 60_000, 30_000)).toMatchObject({ held: true });
      const answer: any = await renew(w as any, ME, "a", NOW + 120_000, STALL_MS);
      expect(answer.held).toBe(false);
      expect(answer.stalled).toBe("convex showed no progress for 10m");
      // Its step may still be alive until it has stopped it: nobody else deploys meanwhile.
      expect(await w.call(YOU, "take", "b", NOW + 121_000, "landing B")).toMatchObject({ held: false, holder: "landing A" });
      await w.call(ME, "release", "a", NOW + 130_000);
      expect(await w.call(YOU, "take", "b", NOW + 131_000, "landing B")).toMatchObject({ held: true });
      expect(w.tables.repo_leases[0]).toMatchObject({ token: "b", holder: "landing B" });
      expect(w.tables.repo_leases[0].progress_at).toBeUndefined();
    });

    test("a waiter never takes a lease from a holder that went quiet: only the holder's release or the lease's lapse frees it", async () => {
      const w = stallWorld();
      await w.call(ME, "take", "a", NOW, "landing A");
      await w.call(YOU, "take", "b", NOW + 1000, "landing B");
      // Nine idle minutes at this renewal; then the holder is heard from no more (its machine starved).
      expect(await renew(w as any, ME, "a", NOW + 60_000, 9 * 60_000)).toMatchObject({ held: true });
      expect(await w.call(YOU, "take", "b", NOW + 60_000 + 61_000, "landing B")).toMatchObject({ held: false, holder: "landing A" });
      // A stalled renewal does not extend it: the lease lapses at the last healthy renewal plus LEASE_MS.
      expect(await renew(w as any, ME, "a", NOW + 5 * 60_000, STALL_MS)).toMatchObject({ held: false, stalled: expect.any(String) });
      expect(await w.call(YOU, "take", "b", NOW + 60_000 + LEASE_MS - 1000, "landing B")).toMatchObject({ held: false, holder: "landing A" });
      expect(await w.call(YOU, "take", "b", NOW + 60_000 + LEASE_MS + 1000, "landing B")).toMatchObject({ held: true });
      // The old holder's next renewal is refused: the lease is gone.
      expect(await renew(w as any, ME, "a", NOW + 60_000 + LEASE_MS + 2000, 0)).toMatchObject({ held: false, holder: "landing B" });
    });

    test("a stalled holder whose release was lost takes its own lease again once it lapses, as a fresh lease", async () => {
      const w = stallWorld();
      await w.call(ME, "take", "a", NOW, "landing A");
      expect(await renew(w as any, ME, "a", NOW + 60_000, 0)).toMatchObject({ held: true });
      expect(await renew(w as any, ME, "a", NOW + 120_000, STALL_MS)).toMatchObject({ held: false, stalled: expect.any(String) });
      // Its release never arrived. After the lapse (and long after), a take with the same token is an ordinary take.
      expect(await w.call(ME, "take", "a", NOW + 60_000 + LEASE_MS + 60_000)).toMatchObject({ held: true });
      expect(w.tables.repo_leases[0].progress_at).toBeUndefined();
      expect(await renew(w as any, ME, "a", NOW + 60_000 + LEASE_MS + 120_000, 1000)).toMatchObject({ held: true });
      // Taken back while still live (its step stopped, restoring main), it is held too, its old stall forgotten.
      const v = stallWorld();
      await v.call(ME, "take", "a", NOW, "landing A");
      expect(await renew(v as any, ME, "a", NOW + 60_000, STALL_MS)).toMatchObject({ held: false, stalled: expect.any(String) });
      expect(await v.call(ME, "take", "a", NOW + 90_000)).toMatchObject({ held: true });
      expect(await renew(v as any, ME, "a", NOW + 150_000, 1000)).toMatchObject({ held: true });
    });

    test("a healthy long Land keeps the lease: an hour of renewals each showing recent progress", async () => {
      const w = stallWorld();
      await w.call(ME, "take", "a", NOW, "landing A");
      for (let m = 1; m <= 60; m++) {
        expect(await renew(w as any, ME, "a", NOW + m * 60_000, 50_000)).toMatchObject({ held: true });
        expect(await w.call(YOU, "take", "b", NOW + m * 60_000 + 5_000, "landing B")).toMatchObject({ held: false, holder: "landing A", position: 2 });
      }
      // A holder that never reports progress (an older cast) holds by expiry alone, as before.
      expect(await w.call(ME, "take", "a", NOW + 61 * 60_000)).toMatchObject({ held: true });
    });

    test("a change whose task is labelled red-main goes ahead of the line, behind the holder and earlier red-main fixes", async () => {
      const USER3 = "users_3";
      const tables: Record<string, any[]> = {
        team_memberships: [ME, YOU, USER3].map((u, i) => ({ _id: `m${i}`, user_id: u, team_id: TEAM, role: "member", joined_at: 1 })),
        repo_sources: [{ _id: "rs1", repository: "codecast-sh/codecast", team_id: TEAM }],
        tasks: [{ _id: "tasks_fix", labels: ["red-main"] }, { _id: "tasks_fix2", labels: ["infra", "red-main"] }, { _id: "tasks_plain", labels: ["infra"] }],
        workflow_runs: [
          { _id: "workflow_runs_plain", workspace: `team:${TEAM}`, team_id: TEAM, user_id: YOU, task_id: "tasks_plain" },
          { _id: "workflow_runs_fix", workspace: `team:${TEAM}`, team_id: TEAM, user_id: USER3, task_id: "tasks_fix" },
          { _id: "workflow_runs_fix2", workspace: `team:${TEAM}`, team_id: TEAM, user_id: USER3, task_id: "tasks_fix2" },
          { _id: "workflow_runs_notask", workspace: `team:${TEAM}`, team_id: TEAM, user_id: YOU },
        ],
        repo_leases: [],
      };
      const ctx: any = { db: makeFakeDb(tables, { indexes: schemaIndexes(schema as any), strictPatch: true }) };
      const take = (user: string, token: string, run: string, at: number) =>
        leaseCore(ctx, user as any, { repository: "codecast-sh/codecast", op: "take", token, holder: `landing ${token}`, run_id: run }, at);
      expect(await take(ME, "holder", "workflow_runs_plain", NOW)).toMatchObject({ held: true });
      expect(await take(YOU, "plain", "workflow_runs_plain", NOW + 1000)).toMatchObject({ held: false, position: 2 });
      expect(await take(YOU, "notask", "workflow_runs_notask", NOW + 2000)).toMatchObject({ held: false, position: 3 });
      // The fix asked last, and is next.
      expect(await take(USER3, "fix", "workflow_runs_fix", NOW + 3000)).toMatchObject({ held: false, holder: "landing holder", position: 2 });
      // A second fix lines up behind the first, still ahead of the rest.
      expect(await take(USER3, "fix2", "workflow_runs_fix2", NOW + 4000)).toMatchObject({ held: false, position: 3 });
      expect(await take(YOU, "plain", "workflow_runs_plain", NOW + 5000)).toMatchObject({ held: false, position: 4 });
      expect(tables.repo_leases[0].waiters.map((x: any) => x.token)).toEqual(["fix", "fix2", "plain", "notask"]);
      // The holder releases: the fix gets it, not the change that asked first.
      await leaseCore(ctx, ME as any, { repository: "codecast-sh/codecast", op: "release", token: "holder", run_id: "workflow_runs_plain" }, NOW + 6000);
      expect(await take(YOU, "plain", "workflow_runs_plain", NOW + 6500)).toMatchObject({ held: false });
      expect(await take(USER3, "fix", "workflow_runs_fix", NOW + 7000)).toMatchObject({ held: true });
    });

    test("a waiter already in line moves ahead when its task gets red-main, and back when the label goes", async () => {
      const tables: Record<string, any[]> = {
        team_memberships: [ME, YOU].map((u, i) => ({ _id: `m${i}`, user_id: u, team_id: TEAM, role: "member", joined_at: 1 })),
        repo_sources: [{ _id: "rs1", repository: "codecast-sh/codecast", team_id: TEAM }],
        tasks: [{ _id: "tasks_a", labels: [] }, { _id: "tasks_b", labels: [] }, { _id: "tasks_late", labels: ["infra"] }],
        workflow_runs: ["a", "b", "late"].map((t) => ({ _id: `workflow_runs_${t}`, workspace: `team:${TEAM}`, team_id: TEAM, user_id: YOU, task_id: `tasks_${t}` })),
        repo_leases: [],
      };
      const ctx: any = { db: makeFakeDb(tables, { indexes: schemaIndexes(schema as any), strictPatch: true }) };
      const take = (token: string, at: number) =>
        leaseCore(ctx, YOU as any, { repository: "codecast-sh/codecast", op: "take", token, holder: `landing ${token}`, run_id: `workflow_runs_${token}` }, at);
      expect(await leaseCore(ctx, ME as any, { repository: "codecast-sh/codecast", op: "take", token: "holder", holder: "landing holder" }, NOW)).toMatchObject({ held: true });
      expect(await take("a", NOW + 1000)).toMatchObject({ held: false, position: 2 });
      expect(await take("b", NOW + 2000)).toMatchObject({ held: false, position: 3 });
      expect(await take("late", NOW + 3000)).toMatchObject({ held: false, position: 4 });
      // The fix's task is labelled after it joined: its next ask, within the refresh window, moves it to the front.
      tables.tasks.find((t) => t._id === "tasks_late")!.labels = ["infra", "red-main"];
      expect(await take("late", NOW + 4000)).toMatchObject({ held: false, holder: "landing holder", position: 2 });
      expect(tables.repo_leases[0].waiters.map((x: any) => x.token)).toEqual(["late", "a", "b"]);
      expect(await take("a", NOW + 5000)).toMatchObject({ held: false, position: 3 });
      // The label taken off: it goes back to the place it first asked for.
      tables.tasks.find((t) => t._id === "tasks_late")!.labels = ["infra"];
      expect(await take("late", NOW + 6000)).toMatchObject({ held: false, position: 4 });
      expect(tables.repo_leases[0].waiters.map((x: any) => [x.token, !!x.urgent])).toEqual([["a", false], ["b", false], ["late", false]]);
      // Labelled again, it gets the lease once the holder lets go, ahead of the waiters that asked first.
      tables.tasks.find((t) => t._id === "tasks_late")!.labels = ["red-main"];
      expect(await take("late", NOW + 7000)).toMatchObject({ held: false, position: 2 });
      await leaseCore(ctx, ME as any, { repository: "codecast-sh/codecast", op: "release", token: "holder" }, NOW + 8000);
      expect(await take("a", NOW + 8500)).toMatchObject({ held: false, position: 2 });
      expect(await take("late", NOW + 9000)).toMatchObject({ held: true });
    });
  });

  test("every grant is kept with its wait in line and its hold, released or lapsed, and read back without its token", async () => {
    const w = world();
    await w.call(ME, "take", "t1", NOW, "merge A");
    await w.call(YOU, "take", "t2", NOW + 60_000, "merge B");
    await w.call(ME, "release", "t1", NOW + 120_000);
    // B was in line from NOW + 60s and gets it when it asks again; then it lapses unrenewed and C takes it.
    await w.call(YOU, "take", "t2", NOW + 125_000);
    await w.call(ME, "take", "t3", NOW + 125_000 + LEASE_MS + 1, "merge C");
    const h = await w.history(ME, NOW + 125_000 + LEASE_MS + 61_000);
    expect(h.holder).toEqual({ holder: "merge C", since: NOW + 125_000 + LEASE_MS + 1 });
    expect(h.grants.map((g: any) => [g.holder, g.waited_ms, g.held_ms, g.end])).toEqual([
      ["merge C", 0, 61_000 - 1, null],
      ["merge B", 65_000, LEASE_MS, "lapsed"],
      ["merge A", 0, 120_000, "released"],
    ]);
    expect(JSON.stringify(h)).not.toContain("t1");
  });

  test("a holder that lost the lease and took it back with the same token has its second turn closed at release", async () => {
    const w = world();
    await w.call(ME, "take", "t1", NOW, "merge A");
    await w.call(YOU, "take", "t2", NOW + LEASE_MS + 1, "merge B");
    await w.call(YOU, "release", "t2", NOW + LEASE_MS + 2);
    await w.call(ME, "take", "t1", NOW + LEASE_MS + 3, "merge A");
    await w.call(ME, "release", "t1", NOW + LEASE_MS + 5);
    const h = await w.history(ME, NOW + LEASE_MS + 10);
    expect(h.grants.map((g: any) => [g.holder, g.held_ms, g.end])).toEqual([["merge A", 2, "released"], ["merge B", 1, "released"], ["merge A", LEASE_MS, "lapsed"]]);
  });

  test("a lease that ran out with nobody taking it after reads lapsed at its expiry, as the free header says", async () => {
    const w = world();
    await w.call(ME, "take", "t1", NOW, "merge A");
    const h = await w.history(ME, NOW + LEASE_MS + 60_000);
    expect(h.holder).toBeNull();
    expect(h.grants.map((g: any) => [g.held_ms, g.end])).toEqual([[LEASE_MS, "lapsed"]]);
  });

  test("a holder that slept past its lease and then gives it back held it until it lapsed, before and after the release", async () => {
    const w = world();
    await w.call(ME, "take", "t1", NOW, "merge A");
    const before = await w.history(ME, NOW + LEASE_MS + 60_000);
    expect(before.grants.map((g: any) => [g.held_ms, g.end])).toEqual([[LEASE_MS, "lapsed"]]);
    expect(await w.call(ME, "release", "t1", NOW + LEASE_MS + 300_000)).toEqual({ released: true });
    const after = await w.history(ME, NOW + LEASE_MS + 400_000);
    expect(after.grants.map((g: any) => [g.held_ms, g.end])).toEqual([[LEASE_MS, "lapsed"]]);
  });

  test("each place's note reads in the line, in order; a waiter asking with a new note replaces it, and a granted note rides on the lease", async () => {
    const w = world();
    await w.call(ME, "take", "a", NOW, "landing A", '{"sha":"aaa"}');
    await w.call(YOU, "take", "b", NOW + 1000, "landing B", '{"sha":"bbb"}');
    await w.call(ME, "take", "c", NOW + 2000, "landing C");
    let h = await w.history(YOU, NOW + 3000);
    expect(h.holder).toEqual({ holder: "landing A", since: NOW, note: '{"sha":"aaa"}' });
    expect(h.waiting).toEqual([{ holder: "landing B", since: NOW + 1000, note: '{"sha":"bbb"}' }, { holder: "landing C", since: NOW + 2000 }]);
    // B, carried onto a newer main, asks again in its place with its new commit: stored at once, place kept.
    expect(await w.call(YOU, "take", "b", NOW + 4000, "landing B", '{"sha":"bbb2"}')).toMatchObject({ held: false, position: 2 });
    expect((await w.history(ME, NOW + 4500)).waiting[0]).toEqual({ holder: "landing B", since: NOW + 1000, note: '{"sha":"bbb2"}' });
    await w.call(ME, "release", "a", NOW + 5000);
    // B's next ask (no note: a plain poll) takes it, and its note is the lease's.
    expect(await w.call(YOU, "take", "b", NOW + 6000, "landing B")).toMatchObject({ held: true });
    h = await w.history(ME, NOW + 6500);
    expect(h.holder).toEqual({ holder: "landing B", since: NOW + 6000, note: '{"sha":"bbb2"}' });
    // The next holder without a note leaves none of B's behind.
    await w.call(YOU, "release", "b", NOW + 7000);
    expect(await w.call(ME, "take", "c", NOW + 7500, "landing C")).toMatchObject({ held: true });
    expect((await w.history(ME, NOW + 8000)).holder).toEqual({ holder: "landing C", since: NOW + 7500 });
  });
});

test("an ask that joins the line says so: a first ask, and a kept token asked with after its place was dropped", async () => {
  const w = world();
  await w.call(ME, "take", "a", NOW, "merge A");
  expect(await w.call(YOU, "take", "b", NOW + 1000, "merge B")).toMatchObject({ held: false, joined: true });
  // Back inside the keep window: the same place, not a new one.
  const back = NOW + 1000 + WAITER_KEEP_MS;
  await w.call(ME, "renew", "a", NOW + LEASE_MS - 1000);
  await w.call(ME, "renew", "a", NOW + 2 * LEASE_MS - 2000);
  expect(await w.call(YOU, "take", "b", back)).not.toHaveProperty("joined");
  await w.call(ME, "renew", "a", NOW + 3 * LEASE_MS - 3000);
  await w.call(ME, "renew", "a", NOW + 4 * LEASE_MS - 4000);
  expect(await w.call(YOU, "take", "b", back + WAITER_KEEP_MS + 1)).toMatchObject({ held: false, joined: true });
});
