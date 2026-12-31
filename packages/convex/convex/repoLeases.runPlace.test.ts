import { describe, expect, test } from "bun:test";
import { LEASE_MS, WAITER_KEEP_MS, WAITER_REFRESH_MS, leaseCore, placeRunCore } from "./repoLeases";
import { ME, NOW, runs } from "./repoLeases.testkit";

describe("repo leases", () => {
  describe("a run's place in the line", () => {
    // The run page and the phone read the place from the run row they already sync (patch 63): each waiter's own
    // refresh writes it there, only when it moved, since a waiter refreshes every WAITER_REFRESH_MS.
    describe("on the run row", () => {
      const placeOf = (r: ReturnType<typeof runs>, i: number) => r.tables.workflow_runs[i].lease_place;
      const runWrites = (r: ReturnType<typeof runs>, i: number) => r.ctx.db._patched.filter((p: any) => p._id === r.ids[i] && "lease_place" in p.patch).length;

      test("a waiter's refresh writes its place, and a refresh that did not move writes nothing", async () => {
        const r = runs(4);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000);
        expect(placeOf(r, 1)).toEqual({ holds: false, since: NOW + 1000, position: 2 });
        expect(placeOf(r, 2)).toEqual({ holds: false, since: NOW + 2000, position: 3 });
        // Someone joins behind, and an ask between refreshes only reads.
        await r.take(3, NOW + 3000);
        await r.take(3, NOW + 8000);
        expect(placeOf(r, 3)).toEqual({ holds: false, since: NOW + 3000, position: 4 });
        expect(runWrites(r, 3)).toBe(1);
        // Refreshes with nobody ahead leaving and someone behind joining: the run row is not written again.
        const refresh = (n: number) => NOW + 2000 + n * WAITER_REFRESH_MS;
        for (const n of [1, 2]) await r.take(2, refresh(n));
        expect(runWrites(r, 2)).toBe(1);
        // A run ahead gives up: the next refresh moves the run up, written once.
        await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "release", token: "t1", run_id: r.ids[1] }, refresh(2) + 1000);
        for (const n of [3, 4]) await r.take(2, refresh(n));
        expect(placeOf(r, 2)).toEqual({ holds: false, since: NOW + 2000, position: 2 });
        expect(runWrites(r, 2)).toBe(2);
      });

      test("the run that takes the lease says it holds it and since when, and its renewals write nothing", async () => {
        const r = runs(2);
        await r.take(0, NOW);
        expect(placeOf(r, 0)).toEqual({ holds: true, since: NOW });
        await r.take(1, NOW + 1000);
        await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "renew", token: "t0", run_id: r.ids[0] }, NOW + 60_000);
        await r.take(0, NOW + 120_000);
        expect(runWrites(r, 0)).toBe(1);
        // The next in line takes it on release: its waiter's place becomes the holder's.
        await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "release", token: "t0", run_id: r.ids[0] }, NOW + 130_000);
        await r.take(1, NOW + 135_000);
        expect(placeOf(r, 1)).toEqual({ holds: true, since: NOW + 135_000 });
      });

      test("a run that leaves the line stops saying where it stood: released, given up, stopped asking, or lapsed", async () => {
        const r = runs(4);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000);
        await r.take(3, NOW + 3000);
        // The holder releases.
        await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "release", token: "t0", run_id: r.ids[0] }, NOW + 4000);
        expect(placeOf(r, 0)).toBeUndefined();
        // A waiter gives up.
        await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "release", token: "t3", run_id: r.ids[3] }, NOW + 5000);
        expect(placeOf(r, 3)).toBeUndefined();
        // Run 2 stops asking; run 1 takes the lease, then holds it without renewing until it lapses.
        await r.take(1, NOW + 6000);
        expect(placeOf(r, 1)).toEqual({ holds: true, since: NOW + 6000 });
        // Run 2 is 2nd now, but its row says 3rd until its own refresh, which never comes.
        expect(placeOf(r, 2)).toEqual({ holds: false, since: NOW + 2000, position: 3 });
        // Someone else asks once run 1's lease has lapsed: run 1 is cleared. Absent run 2 is passed over and keeps its
        // place for WAITER_KEEP_MS (patch 64), so its row still says where it stood.
        const late = NOW + 6000 + LEASE_MS + 1;
        await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "take", token: "t3", holder: "merge again", run_id: r.ids[3] }, late);
        expect(placeOf(r, 1)).toBeUndefined();
        expect(placeOf(r, 3)).toEqual({ holds: true, since: late });
        expect(placeOf(r, 2)).toEqual({ holds: false, since: NOW + 2000, position: 3 });
        // Once run 2 has been away past the keep window, the next write of the line clears its run too.
        await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "take", token: "t0b", holder: "again", run_id: r.ids[0] }, NOW + 2000 + WAITER_KEEP_MS + 1);
        expect(placeOf(r, 2)).toBeUndefined();
      });

      test("a holder whose run has no place yet (it took before this was written) gets it on its next renewal", async () => {
        const r = runs(1);
        await r.take(0, NOW);
        delete r.tables.workflow_runs[0].lease_place;
        await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "renew", token: "t0", run_id: r.ids[0] }, NOW + 60_000);
        expect(placeOf(r, 0)).toEqual({ holds: true, since: NOW });
      });

      test("a lapsed holder's run that joined the line again keeps its waiter's place when the next run takes the lease", async () => {
        const r = runs(2);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        const later = NOW + LEASE_MS + 1;
        for (let t = NOW + 21_000; t < later; t += WAITER_REFRESH_MS) await r.take(1, t);
        // Run 0 let its lease lapse and asks again with a new token, behind run 1; then run 1 takes the lease.
        await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "take", token: "t0b", holder: "again", run_id: r.ids[0] }, later);
        await r.take(1, later + 1000);
        expect(placeOf(r, 1)).toEqual({ holds: true, since: later + 1000 });
        expect(placeOf(r, 0)).toEqual({ holds: false, since: later, position: 2 });
      });

      test("a waiter that went stale and asks again keeps the place it asks for now", async () => {
        const r = runs(2);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        // Run 1 slept past the keep window; the holder renews meanwhile. Its next ask joins again at the back.
        for (let t = NOW + 5 * 60_000; t <= NOW + 20 * 60_000; t += 5 * 60_000) await r.take(0, t);
        const back = NOW + 1000 + WAITER_KEEP_MS + 60_000;
        await r.take(1, back);
        expect(placeOf(r, 1)).toEqual({ holds: false, since: back, position: 2 });
      });

      // Under patch 64's keep window: the row's position counts present waiters ahead, an absent run keeps its place on
      // its row through its gap, and a restore moves the restored run's place at once.
      test("the row's position counts only present waiters ahead", async () => {
        const r = runs(3);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000);
        expect(placeOf(r, 2)).toEqual({ holds: false, since: NOW + 2000, position: 3 });
        // Run 1 goes away; run 2's refreshes pass it.
        for (let t = NOW + 22_000; t <= NOW + 122_000; t += WAITER_REFRESH_MS) await r.take(2, t);
        expect(placeOf(r, 2)).toEqual({ holds: false, since: NOW + 2000, position: 2 });
      });

      test("an absent run keeps its place on its row through its gap, and gets it back unchanged on its retake", async () => {
        const r = runs(3);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000);
        for (let t = NOW + 22_000; t <= NOW + 4 * 60_000; t += WAITER_REFRESH_MS) await r.take(2, t);
        expect(placeOf(r, 1)).toEqual({ holds: false, since: NOW + 1000, position: 2 });
        const writes = runWrites(r, 1);
        await r.take(1, NOW + 4 * 60_000 + 5000);
        expect(placeOf(r, 1)).toEqual({ holds: false, since: NOW + 1000, position: 2 });
        expect(runWrites(r, 1)).toBe(writes);
      });

      test("placeRun moves the restored run's place on its row, and a dry run moves nothing", async () => {
        const r = runs(4);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000);
        await r.take(3, NOW + 3000);
        expect(placeOf(r, 3)).toEqual({ holds: false, since: NOW + 3000, position: 4 });
        await placeRunCore(r.ctx, { repository: "codecast-sh/codecast", run_id: r.ids[3], since: NOW + 500 }, NOW + 4000);
        expect(placeOf(r, 3)).toEqual({ holds: false, since: NOW + 3000, position: 4 });
        await placeRunCore(r.ctx, { repository: "codecast-sh/codecast", run_id: r.ids[3], since: NOW + 500, dry: false }, NOW + 4000);
        expect(placeOf(r, 3)).toEqual({ holds: false, since: NOW + 500, position: 2 });
        // Its next refresh agrees with what the restore wrote, so it writes nothing.
        const writes = runWrites(r, 3);
        await r.take(3, NOW + 30_000);
        expect(runWrites(r, 3)).toBe(writes);
        expect(placeOf(r, 3)).toEqual({ holds: false, since: NOW + 500, position: 2 });
      });

      test("a run in another repository's line is never written by this one's moves", async () => {
        const r = runs(4);
        await r.take(0, NOW);
        await r.take(1, NOW + 1000);
        await r.take(2, NOW + 2000, "codecast-sh/other");
        await r.take(3, NOW + 3000, "codecast-sh/other");
        const before = runWrites(r, 3);
        await leaseCore(r.ctx, ME as any, { repository: "codecast-sh/codecast", op: "release", token: "t0", run_id: r.ids[0] }, NOW + 4000);
        await r.take(1, NOW + 5000);
        expect(runWrites(r, 3)).toBe(before);
        expect(placeOf(r, 3)).toEqual({ holds: false, since: NOW + 3000, position: 2 });
      });
    });
  });
});
