import { describe, expect, test } from "bun:test";
import { LEASE_MS, PARK_MS, WAITER_KEEP_MS, leaseCore } from "./repoLeases";
import { ME, NOW, runs } from "./repoLeases.testkit";

// A holder whose turn found something to fix before it can land (a conflict with main, a red check) parks its place:
// the lease goes to the next in line, nobody waits on the run while it is away, and it comes back to the place it held
// when it asks again with its token within PARK_MS. Without it ct-112284 rejoined Union's line at the back after each
// fix, three times on 2026-12-16, while main landed about five changes an hour.

const R = "codecast-sh/codecast";
const MIN = 60_000;
const HOUR = 60 * MIN;

describe("a parked place", () => {
  const park = (r: ReturnType<typeof runs>, i: number, at: number, token = `t${i}`) =>
    leaseCore(r.ctx, ME as any, { repository: R, op: "park", token, run_id: r.ids[i] }, at);
  const release = (r: ReturnType<typeof runs>, i: number, at: number) =>
    leaseCore(r.ctx, ME as any, { repository: R, op: "release", token: `t${i}`, run_id: r.ids[i] }, at);
  const line = (r: ReturnType<typeof runs>) => (r.tables.repo_leases[0].waiters ?? []) as any[];
  const tokens = (r: ReturnType<typeof runs>) => line(r).map((w) => w.token);

  test("a holder that parks gives the lease to the next in line, holds up nobody while away, and comes back to the place it held", async () => {
    const r = runs(6);
    await r.take(0, NOW);
    await r.take(1, NOW + 1000);
    await r.take(2, NOW + 2000);
    await r.take(3, NOW + 3000);
    await release(r, 0, NOW + 10_000);
    expect(await r.take(1, NOW + 11_000)).toEqual({ held: true, expires_at: NOW + 11_000 + LEASE_MS });

    // Run 1's turn finds a conflict with main: it parks, the lease is free, and run 2 takes it past run 1's place.
    expect(await park(r, 1, NOW + MIN)).toEqual({ parked: true, until: NOW + MIN + PARK_MS });
    expect(r.tables.repo_leases[0]).toMatchObject({ token: "", expires_at: NOW + MIN });
    expect(tokens(r)).toEqual(["t1", "t2", "t3"]);
    expect(line(r)[0]).toMatchObject({ since: NOW + 1000, run_id: r.ids[1], parked_until: NOW + MIN + PARK_MS });
    // The same park asked again, its first answer lost, says the same and changes nothing.
    const parkedRow = JSON.parse(JSON.stringify(r.tables.repo_leases));
    expect(await park(r, 1, NOW + MIN + 500)).toEqual({ parked: true, until: NOW + MIN + PARK_MS });
    expect(r.tables.repo_leases).toEqual(parkedRow);
    expect(await r.take(2, NOW + MIN + 1000)).toEqual({ held: true, expires_at: NOW + MIN + 1000 + LEASE_MS });
    await release(r, 2, NOW + 5 * MIN);
    expect(await r.take(3, NOW + 5 * MIN + 1000)).toMatchObject({ held: true });
    await release(r, 3, NOW + 10 * MIN);

    // Two hours on, far past the keep window of a waiter that only went quiet, run 4 holds and run 5 waits.
    expect(await r.take(4, NOW + 2 * HOUR)).toMatchObject({ held: true });
    expect(await r.take(5, NOW + 2 * HOUR + MIN)).toMatchObject({ held: false, position: 2 });

    // Run 1 asks again with its token: it is next, behind the holder and ahead of run 5, with its first since.
    const back = NOW + 2 * HOUR + 2 * MIN;
    expect(await r.take(1, back)).toMatchObject({ held: false, holder: "merge of ct-4 on host-4", position: 2 });
    expect(tokens(r)).toEqual(["t1", "t5"]);
    expect(line(r)[0]).toMatchObject({ since: NOW + 1000, seen_at: back });
    expect(line(r)[0].parked_until).toBeUndefined();
    expect(await r.take(5, back + 1000)).toMatchObject({ held: false, position: 3 });

    // Its next turn is asked as of its first join, and the turn it parked ended when it parked.
    await release(r, 4, back + 3 * MIN);
    expect(await r.take(1, back + 3 * MIN + 1000)).toMatchObject({ held: true });
    const turns = r.tables.repo_lease_grants.filter((g: any) => g.token === "t1");
    expect(turns.map((g: any) => [g.asked_at, g.ended_at, g.end])).toEqual([[NOW + 1000, NOW + MIN, "released"], [NOW + 1000, undefined, undefined]]);
  });

  test("a parked place is gone once PARK_MS has passed: the run asking after that joins at the back", async () => {
    const r = runs(3);
    await r.take(0, NOW);
    await r.take(1, NOW + 1000);
    await release(r, 0, NOW + 10_000);
    await r.take(1, NOW + 11_000);
    await park(r, 1, NOW + MIN);
    const late = NOW + MIN + PARK_MS + 1;
    expect(await r.take(2, late)).toMatchObject({ held: true });
    expect(line(r)).toEqual([]);
    expect(await r.take(1, late + 1000)).toMatchObject({ held: false, position: 2 });
    expect(line(r)[0]).toMatchObject({ token: "t1", since: late + 1000 });
  });

  test("a parked place outlasts the keep window but nothing longer: an absent waiter beside it still drops out", async () => {
    const r = runs(3);
    await r.take(0, NOW);
    await r.take(1, NOW + 1000);
    await r.take(2, NOW + 2000);
    await release(r, 0, NOW + 10_000);
    await r.take(1, NOW + 11_000);
    await park(r, 1, NOW + MIN);
    // Run 2 never asks again. Past the keep window the next write drops it, and keeps the parked run.
    const after = NOW + 2000 + WAITER_KEEP_MS + MIN;
    await leaseCore(r.ctx, ME as any, { repository: R, op: "take", token: "t-new", holder: "a new merge" }, after);
    expect(tokens(r)).toEqual(["t1"]);
  });

  test("a waiter found red ahead of its turn parks where it stands: the next is granted past it, and it comes back to its place", async () => {
    const r = runs(4);
    await r.take(0, NOW);
    for (const i of [1, 2]) await r.take(i, NOW + i * 1000);
    expect(await park(r, 1, NOW + MIN)).toEqual({ parked: true, until: NOW + MIN + PARK_MS });
    expect(await park(r, 1, NOW + 2 * MIN)).toEqual({ parked: true, until: NOW + MIN + PARK_MS });
    expect(r.tables.repo_leases[0]).toMatchObject({ token: "t0" });
    await release(r, 0, NOW + 3 * MIN);
    expect(await r.take(2, NOW + 3 * MIN + 1000)).toMatchObject({ held: true });
    // Fixed an hour later, it stands before a run that came after it.
    await r.take(2, NOW + HOUR);
    await r.take(3, NOW + HOUR);
    await r.take(1, NOW + HOUR + 1000);
    expect(tokens(r)).toEqual(["t1", "t3"]);
    expect(line(r)[0]).toMatchObject({ since: NOW + 1000 });
    expect(line(r)[0].parked_until).toBeUndefined();
  });

  test("a stranger's park, or a holder's after another took the lease, changes nothing", async () => {
    const r = runs(3);
    await r.take(0, NOW);
    await r.take(1, NOW + 1000);
    const before = JSON.parse(JSON.stringify(r.tables.repo_leases));
    expect(await park(r, 2, NOW + 2000, "nobody-asked-with-this")).toEqual({ parked: false });
    expect(r.tables.repo_leases).toEqual(before);
    // Run 0 slept past its lease and run 1 took it: run 0's park is no holder's.
    expect(await r.take(1, NOW + LEASE_MS + 1)).toMatchObject({ held: true });
    expect(await park(r, 0, NOW + LEASE_MS + 2)).toEqual({ parked: false });
    expect(r.tables.repo_leases[0]).toMatchObject({ token: "t1" });
  });

  test("a parked run reads in the line's parked list and on its own page, never among those waiting", async () => {
    const r = runs(3);
    await r.take(0, NOW);
    await r.take(1, NOW + 1000);
    await release(r, 0, NOW + 10_000);
    await leaseCore(r.ctx, ME as any, { repository: R, op: "take", token: "t1", holder: "merge of ct-1 on host-1", run_id: r.ids[1], note: '{"sha":"abc"}' }, NOW + 11_000);
    await r.take(2, NOW + 20_000);
    await park(r, 1, NOW + 30_000);
    const h = await r.history(ME, NOW + 40_000);
    expect(h.holder).toBeNull();
    expect(h.waiting.map((w: any) => w.holder)).toEqual(["merge of ct-2 on host-2"]);
    expect(h.parked).toEqual([{ holder: "merge of ct-1 on host-1", since: NOW + 1000, until: NOW + 30_000 + PARK_MS, note: '{"sha":"abc"}' }]);
    // Its page says the place it comes back to: first, ahead of run 2. Run 2 is first among those present now.
    expect(await r.place(1, NOW + 40_000)).toEqual({ repository: R, holds: false, position: 1, of: 2, since: NOW + 1000 });
    expect(await r.place(2, NOW + 40_000)).toEqual({ repository: R, holds: false, position: 1, of: 1, since: NOW + 20_000 });
    expect(r.tables.workflow_runs[1].lease_place).toEqual({ holds: false, since: NOW + 1000, position: 1 });
  });
});
