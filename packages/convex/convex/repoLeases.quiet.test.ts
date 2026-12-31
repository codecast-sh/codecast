import { describe, expect, test } from "bun:test";
import { askLease } from "./lib/askLease";
import { WAITER_REFRESH_MS, quietLeaseCore } from "./repoLeases";
import { ME, NOW, TEAM, YOU, world } from "./repoLeases.testkit";

// An ask that changes nothing is answered without the mutation, whose read of the one row collided with every refresh.
describe("a waiter's quiet ask", () => {
  // 2026-12-31: a waiter far back asks every 20s, and the place was due a refresh every 20s, so every ask wrote the row.
  test("a waiter asking every 20s writes at most every other ask", async () => {
    const w = world();
    await w.call(ME, "take", "a", NOW, "merge A");
    await w.call(YOU, "take", "b", NOW, "merge B");
    let writes = 0;
    for (let t = 20_000; t <= 240_000; t += 20_000) {
      const was = JSON.stringify(w.tables);
      expect(await w.call(YOU, "take", "b", NOW + t)).toMatchObject({ held: false, position: 2 });
      if (JSON.stringify(w.tables) !== was) writes++;
    }
    expect(writes).toBeLessThanOrEqual(6);
  });

  test("the quiet answer is the lease's own for an ask that changes nothing, and none for one that would write", async () => {
    const w = world();
    const ask = (user: string, op: "take" | "renew" | "release" | "park", token: string, at: number) => ({ repository: "codecast-sh/codecast", op, token, team_id: TEAM, at, user });
    const quiet = async ({ at, user, ...args }: ReturnType<typeof ask>) => {
      const was = JSON.stringify(w.tables);
      const r = await quietLeaseCore(w.ctx, user as any, args, at);
      expect(JSON.stringify(w.tables)).toBe(was);
      return r;
    };
    // A free lease, a join, a renewal, a release, a park and a due refresh all write.
    expect(await quiet(ask(ME, "take", "a", NOW))).toBeNull();
    await w.call(ME, "take", "a", NOW, "merge A");
    expect(await quiet(ask(YOU, "take", "b", NOW + 1000))).toBeNull();
    await w.call(YOU, "take", "b", NOW + 1000, "merge B");
    expect(await quiet(ask(ME, "renew", "a", NOW + 2000))).toBeNull();
    expect(await quiet(ask(ME, "release", "a", NOW + 2000))).toBeNull();
    expect(await quiet(ask(YOU, "park", "b", NOW + 2000))).toBeNull();
    expect(await quiet(ask(YOU, "take", "b", NOW + 1000 + WAITER_REFRESH_MS))).toBeNull();
    // Between refreshes the two answer alike.
    const waiting = await quiet(ask(YOU, "take", "b", NOW + 6000));
    expect(waiting).toMatchObject({ held: false, holder: "merge A", position: 2 });
    expect(waiting).toEqual(await w.call(YOU, "take", "b", NOW + 6000));
    // Its turn is granted by the mutation alone, and a refusal is still a refusal.
    await w.call(ME, "release", "a", NOW + 7000);
    expect(await quiet(ask(YOU, "take", "b", NOW + 8000))).toBeNull();
    await expect(quiet(ask("users_stranger", "take", "s", NOW + 8000))).rejects.toThrow();
  });

  test("the route asks the query first for a take, and only the mutation for the rest", async () => {
    const asked: string[] = [];
    const ctx = (quiet: any) => ({ runQuery: async (_: any, a: any) => { asked.push(`query ${a.op}`); return quiet; }, runMutation: async (_: any, a: any) => { asked.push(`mutation ${a.op}${"now" in a ? " now" : ""}`); return "written"; } });
    expect(await askLease(ctx({ held: false }), { op: "take" })).toEqual({ held: false } as any);
    expect(await askLease(ctx(null), { op: "take" })).toBe("written" as any);
    expect(await askLease(ctx({ held: false }), { op: "renew" })).toBe("written" as any);
    expect(asked).toEqual(["query take", "query take", "mutation take", "mutation renew"]);
  });
});
