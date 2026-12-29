import { convexTest } from "convex-test";
import { expect, test } from "bun:test";
import { internal } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

// Made up hashes: 64 hex characters that no token hashes to here.
const [LIVE, EXPIRED, NEIGHBOUR, UNKNOWN] = ["a", "b", "c", "d"].map((c) => c.repeat(64)) as [string, string, string, string];
const read = (t: any, token_hash: string) => t.query(internal.apiTokens.statusByHash, { token_hash });
const end = (t: any, token_hashes: string[], confirm?: boolean) => t.mutation(internal.apiTokens.endByHash, { token_hashes, ...(confirm === undefined ? {} : { confirm }) });
const all = (t: any): Promise<any[]> => t.run(async (ctx: any) => ctx.db.query("api_tokens").collect());

async function setup() {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx: any) => {
    const user_id = await ctx.db.insert("users", { name: "Example" });
    const row = { user_id, name: "example", created_at: 10, last_used_at: 20 };
    await ctx.db.insert("api_tokens", { ...row, token_hash: LIVE, device_id: "device-example", expires_at: Date.now() + 60_000 });
    await ctx.db.insert("api_tokens", { ...row, token_hash: EXPIRED, expires_at: 30 });
    await ctx.db.insert("api_tokens", { ...row, token_hash: NEIGHBOUR });
  });
  return t;
}

test("the read answers its five fields and writes nothing", async () => {
  const t = await setup();
  const before = await all(t);
  const row = { exists: true, valid: true, created_at: 10, last_used_at: 20, device_id: null };
  expect(await read(t, LIVE)).toEqual({ ...row, device_id: "device-example" });
  expect(await read(t, EXPIRED)).toEqual({ ...row, valid: false });
  expect(await read(t, NEIGHBOUR)).toEqual(row);
  expect(await read(t, UNKNOWN)).toEqual({ exists: false, valid: false, created_at: null, last_used_at: null, device_id: null });
  expect(await all(t)).toEqual(before);
});

test("without its confirm argument the ending writes nothing", async () => {
  const t = await setup();
  const before = await all(t);
  for (const confirm of [undefined, false]) expect(await end(t, [LIVE, EXPIRED], confirm)).toEqual({ asked: 2, found: 2, ended: 0, left: 2 });
  expect(await all(t)).toEqual(before);
});

test("a confirmed ending takes the named rows alone and says how many", async () => {
  const t = await setup();
  expect(await end(t, [LIVE, UNKNOWN], true)).toEqual({ asked: 2, found: 1, ended: 1, left: 0 });
  expect((await read(t, LIVE)).exists).toBe(false);
  // The same person's other rows stay.
  expect((await all(t)).map((r) => r.token_hash)).toEqual([EXPIRED, NEIGHBOUR]);
  expect(await end(t, [LIVE], true)).toEqual({ asked: 1, found: 0, ended: 0, left: 0 });
  expect(await end(t, [EXPIRED, NEIGHBOUR], true)).toEqual({ asked: 2, found: 2, ended: 2, left: 0 });
});

test("a list of none, of three, a repeat or something else than a hash is refused, without quoting it", async () => {
  const t = await setup();
  for (const list of [[], [LIVE, EXPIRED, NEIGHBOUR], [LIVE, LIVE], [LIVE, "A".repeat(64)], [LIVE, NEIGHBOUR.slice(1)], [LIVE, `${NEIGHBOUR}\n`]]) {
    const said = await end(t, list, true).then(() => "went through", (e: Error) => e.message);
    expect(said).toMatch(/One or two different hashes|Not a stored hash/);
    for (const value of list) expect(said).not.toContain(value);
  }
  expect(await all(t)).toHaveLength(3);
});

test("two rows under one hash are refused and both stay", async () => {
  const t = await setup();
  await t.run(async (ctx: any) => {
    const { _id, _creationTime, ...row } = (await ctx.db.query("api_tokens").collect())[0];
    await ctx.db.insert("api_tokens", row);
  });
  await expect(read(t, LIVE)).rejects.toThrow("More than one row");
  await expect(end(t, [NEIGHBOUR, LIVE], true)).rejects.toThrow("More than one row");
  expect(await all(t)).toHaveLength(4);
});
