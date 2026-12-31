// Machine logs of the accounts named in kept_log_accounts stay (lib/recordsKept keptLogAccounts); everyone else's go on
// being deleted after 3 days at the same pace, and once an account is off the list its old lines go too.
import { afterEach, expect, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { KEPT_LOG_ACCOUNTS_KEY, keptLogAccounts, noteRequestedLogDelete } from "./lib/recordsKept";
import { purgeOptedOutPage } from "./lib/optOutPurge";

const DAY = 24 * 60 * 60 * 1000;
const TICK = 300;

let spies: { mockRestore(): void }[] = [];
afterEach(() => { for (const s of spies) s.mockRestore(); spies = []; });
const said = (level: "log" | "error") => {
  const lines: string[] = [];
  spies.push(spyOn(console, level).mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); }));
  return lines;
};

async function world() {
  const t = convexTest(schema, allModules);
  const [ann, bo] = await t.run(async (ctx) => [await ctx.db.insert("users", { name: "Ann" } as any), await ctx.db.insert("users", { name: "Bo" } as any)]);
  type User = typeof ann;
  /** `who` in order, one line each, `days` old, a millisecond apart. */
  const write = (who: User[], days = 5) => t.run(async (ctx) => {
    const at = Date.now() - days * DAY;
    for (const [i, user_id] of who.entries()) await ctx.db.insert("daemon_logs", { user_id, level: "warn", message: `m${i}`, timestamp: at + i });
  });
  const keep = (...accounts: User[]) => t.mutation(internal.daemonLogs.setKeptLogAccounts, { accounts });
  const raw = (value: string) => t.run(async (ctx) => { await ctx.db.insert("system_config", { key: KEPT_LOG_ACCOUNTS_KEY, value, updated_at: 1 }); });
  const tick = (batch?: number) => t.mutation(internal.daemonLogs.pruneOldLogs, batch ? { batch } : {});
  const left = (u: User) => t.run(async (ctx) => (await ctx.db.query("daemon_logs").withIndex("by_user_timestamp", (q) => q.eq("user_id", u)).collect()).length);
  const state = () => t.run(async (ctx) => await ctx.db.query("log_prune_state").first());
  return { t, ann, bo, write, keep, raw, tick, left, state };
}
const times = <T,>(n: number, x: T): T[] => Array.from({ length: n }, () => x);

for (const [name, set] of [["absent", null], ["an empty list", "[]"]] as const) {
  test(`with the setting ${name}, a pass deletes the 300 oldest expired lines of anybody and leaves the rest`, async () => {
    const w = await world();
    if (set) await w.raw(set);
    await w.write([...times(200, w.ann), ...times(150, w.bo)]);
    await w.write([w.ann, w.bo], 1);
    expect(await w.tick()).toMatchObject({ deleted: TICK, scanned: TICK, caughtUp: false });
    expect([await w.left(w.ann), await w.left(w.bo)]).toEqual([1, 51]);
    expect(await w.tick()).toMatchObject({ deleted: 50, caughtUp: true });
    expect([await w.left(w.ann), await w.left(w.bo)]).toEqual([1, 1]);
    expect(await w.state()).not.toHaveProperty("kept");
  });
}

test("a kept account's lines stay, wherever they stand, and the others' go at the same pace", async () => {
  const w = await world();
  await w.keep(w.ann);
  // A whole pass's worth of kept lines in front, then mixed ones.
  await w.write([...times(TICK + 50, w.ann), ...times(TICK, [w.bo, w.ann]).flat(), ...times(20, w.bo)]);
  expect((await w.tick()).deleted).toBe(TICK);
  expect([await w.left(w.ann), await w.left(w.bo)]).toEqual([2 * TICK + 50, 20]);
  expect(await w.tick()).toMatchObject({ deleted: 20, caughtUp: true });
  expect([await w.left(w.ann), await w.left(w.bo)]).toEqual([2 * TICK + 50, 0]);
  // Nothing new: the state is left alone.
  const before = await w.state();
  expect(await w.tick()).toMatchObject({ deleted: 0, caughtUp: true });
  expect(await w.state()).toEqual(before);
});

test("a pass reads a bounded number of kept lines and the next goes on from there", async () => {
  const w = await world();
  await w.keep(w.ann);
  await w.write([...times(2300, w.ann), ...times(5, w.bo)]);
  const first = await w.tick();
  expect(first).toMatchObject({ deleted: 0, caughtUp: false });
  expect(first.scanned).toBeLessThan(2300);
  expect(await w.tick()).toMatchObject({ deleted: 5, caughtUp: true });
  expect([await w.left(w.ann), await w.left(w.bo)]).toEqual([2300, 0]);
});

test("one deletion short, the pass goes over many kept lines and still deletes no more than its batch", async () => {
  const w = await world();
  await w.keep(w.ann);
  await w.write([...times(TICK - 1, w.bo), ...times(450, w.ann), w.bo, w.bo, w.bo]);
  expect(await w.tick()).toMatchObject({ deleted: TICK, caughtUp: false });
  expect([await w.left(w.ann), await w.left(w.bo)]).toEqual([450, 2]);
  expect(await w.tick()).toMatchObject({ deleted: 2, caughtUp: true });
});

test("off the list, the kept lines are deleted from the oldest on, 300 a pass, beside the others'", async () => {
  const w = await world();
  await w.keep(w.ann);
  await w.write([...times(TICK + 30, w.ann), ...times(10, w.bo)]);
  await w.tick();
  const oldest = (await w.state())!.kept![0]!.from;
  // Lines uploaded late, older than the oldest one kept so far, count too.
  await w.write(times(3, w.ann), 9);
  await w.tick();
  expect((await w.state())!.kept![0]!.from).toBeLessThan(oldest);
  await w.keep();
  await w.write([...times(TICK, w.bo), w.ann]);
  await w.write([w.ann], 1);
  // 300 of the others' and 300 of the released account's, the oldest first.
  expect(await w.tick()).toMatchObject({ deleted: 2 * TICK, caughtUp: false });
  expect([await w.left(w.ann), await w.left(w.bo)]).toEqual([35, 0]);
  expect(await w.tick()).toMatchObject({ deleted: 34, caughtUp: true });
  expect([await w.left(w.ann), await w.left(w.bo)]).toEqual([1, 0]);
  expect((await w.state())!.kept).toBeUndefined();
});

test("one account off the list, the other still on it", async () => {
  const w = await world();
  await w.keep(w.ann, w.bo);
  await w.write(times(10, [w.ann, w.bo]).flat());
  await w.tick();
  await w.keep(w.bo);
  expect(await w.tick()).toMatchObject({ deleted: 10, caughtUp: true });
  expect([await w.left(w.ann), await w.left(w.bo)]).toEqual([0, 10]);
  expect((await w.state())!.kept!.map((k) => k.user_id)).toEqual([w.bo]);
});

for (const [name, value] of [["no JSON", "{oops"], ["no list", '{"a":1}'], ["an unknown id", '["nobody"]'], ["empty text", ""]] as const) {
  test(`a setting that cannot be read (${name}) deletes nothing for anybody and says so`, async () => {
    const w = await world();
    const errors = said("error");
    await w.raw(value);
    await w.write([w.ann, w.bo]);
    expect(await w.tick()).toMatchObject({ deleted: 0, held: true });
    expect([await w.left(w.ann), await w.left(w.bo)]).toEqual([1, 1]);
    expect(errors.join("\n")).toContain("cannot be read: no logs were deleted");
  });
}

test("two rows for the setting count as unreadable, too", async () => {
  const w = await world();
  await w.raw("[]");
  await w.raw("[]");
  expect(await w.t.run((ctx) => keptLogAccounts(ctx))).toBeNull();
});

test("the list is replaced as a whole, and an account that does not exist changes nothing", async () => {
  const w = await world();
  const read = () => w.t.run(async (ctx) => [...(await keptLogAccounts(ctx))!]);
  expect(await w.keep(w.ann, w.ann)).toEqual({ accounts: 1 });
  await w.keep(w.bo);
  expect(await read()).toEqual([String(w.bo)]);
  const gone = await w.t.run(async (ctx) => { const id = await ctx.db.insert("users", { name: "Cy" } as any); await ctx.db.delete(id); return id; });
  await expect(w.keep(w.ann, gone)).rejects.toThrow("nothing was changed");
  expect(await read()).toEqual([String(w.bo)]);
});

test("a person's own request deletes kept lines, and the log gives the count alone", async () => {
  const w = await world();
  const lines = said("log");
  await w.keep(w.ann);
  await w.write([w.ann, w.ann, w.bo]);
  await w.t.run(async (ctx) => {
    for (const u of [w.ann, w.bo]) { await ctx.db.patch(u, { telemetry_opt_out: true } as any); await purgeOptedOutPage(ctx, u, Date.now()); }
    await noteRequestedLogDelete(ctx, w.ann, 0);
  });
  expect([await w.left(w.ann), await w.left(w.bo)]).toEqual([0, 0]);
  expect(lines.filter((l) => l.startsWith("kept logs"))).toEqual(["kept logs: a person's own request deleted 2 line(s)"]);
});
