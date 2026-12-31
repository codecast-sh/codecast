// Smaller rules of the hold on shared data folders: whose return closes a
// deletion, the history of the switch, a full commit of changed files, and
// which rows the reads of new files touch.
import { afterEach, describe, expect, test } from "bun:test";
import { DATA_SYNC_PAGE } from "@codecast/shared/contracts/dataSync";
import { switchLine } from "../../cli/src/dataSync/held";
import { api } from "./_generated/api";
import { changes, commit } from "./dataSync";
import { FOLDER, LABEL, level, removeHomes, sha } from "./dataSync.hold.testkit";

afterEach(removeHomes);

describe("an open deletion", () => {
  test.each([["edits", "edited"], ["sends again", "one"]])("stays open when another machine %s the file, and closes when it comes back where it was deleted", async (_how, body) => {
    const { a, b, ana, put } = await level({ "x.txt": "one" });
    a.rm("x.txt");
    await a.sync();
    await put(ana, "b", [["x.txt", body]]);
    const deletion = async () => (await ana.list()).find((r) => r.kind === "deleted")!;
    expect([(await deletion()).device_id, (await deletion()).lapsed_at]).toEqual(["a", null]);
    expect((await ana.file("x.txt")).on_hold).toBe(true);
    await b.sync();
    expect(b.read("x.txt")).toBe("one");
    a.write("x.txt", "one");
    await a.sync();
    expect((await deletion()).lapsed_at).not.toBeNull();
    // The edit is still open where there is one.
    expect((await ana.file("x.txt")).on_hold).toBe(body === "one" ? undefined : true);
  });

  test("is listed once when one commit names it twice, and when the whole commit is sent again", async () => {
    const { ana, put } = await level({ "x.txt": "one", "y.txt": "two" });
    for (let i = 0; i < 2; i++) await put(ana, "a", [["x.txt", null], ["y.txt", null], ["x.txt", null]]);
    expect((await ana.list()).map((r) => r.rel).sort()).toEqual(["x.txt", "y.txt"]);
    expect((await ana.folders())[0].held_entries).toBe(2);
  });
});

describe("the history of the switch", () => {
  test("keeps every switch, the one by a reservation included, and nothing for a switch that changed nothing", async () => {
    const { a, ana } = await level({ "x.txt": "one" });
    const state = () => a.held.holdState();
    expect(await state()).toEqual({ on: true, switches: [] });
    await ana.declare();
    await ana.declare();
    await ana.hold(false, "first off");
    await ana.hold(false, "again");
    await ana.hold(true, "on again");
    await ana.hold(false, "second off");
    const { on, switches } = await state();
    expect(on).toBe(false);
    expect(switches.map((s) => [s.on, s.how, s.reason])).toEqual([[false, "hand", "second off"], [true, "hand", "on again"], [false, "hand", "first off"], [true, "reservation", null]]);
    expect((await ana.switches()).filter((s) => !s.on).every((s) => typeof s.seq === "number")).toBe(true);
    expect(switches.map(switchLine)[0]).toMatch(/off  by hand, from unknown: second off$/);
    expect(switches.map(switchLine)[3]).toMatch(/on   a machine is kept for its records$/);
  });

  test("a hold from before there was a history comes first in it", async () => {
    for (const byHand of [true, false]) {
      const { t, ana } = await level({ "x.txt": "one" });
      await t.run(async (ctx) => {
        for (const f of await ctx.db.query("data_folders").collect()) await ctx.db.patch(f._id, { hold_since: 5, ...(byHand ? { hold_on_by: ana.user, hold_reason: "earlier", hold_device: "a" } : {}) });
      });
      await ana.hold(false, "now");
      expect((await ana.switches()).map((s) => [s.on, s.how, s.reason, s.at === 5])).toEqual([[true, byHand ? "hand" : "reservation", byHand ? "earlier" : undefined, true], [false, "hand", "now", false]]);
    }
  });

  test("is one person's", async () => {
    const { t, ana, person } = await level({ "x.txt": "one" });
    await ana.hold(false);
    expect(await t.query(api.dataSync.holdState, { api_token: (await person("Ben")).plain })).toEqual({ on: false, switches: [] });
    await expect(t.query(api.dataSync.holdState, {})).rejects.toThrow("Authentication");
  });
});

/** ctx.db that counts index ranges and single reads, which is what a production function may do 4,096 of. */
function counting(db: any) {
  const seen = { reads: 0 };
  const chain = (q: any): any => new Proxy(q, {
    get: (target, key) => {
      if (["withIndex", "order", "filter"].includes(String(key))) return (...a: any[]) => chain(target[key](...a));
      return typeof target[key] === "function" ? (...a: any[]) => { seen.reads++; return target[key](...a); } : target[key];
    },
  });
  const of = (raw: any): any => new Proxy(raw, {
    get: (target, key) => {
      if (key === "system") return of(target.system);
      if (key === "query") return (table: string) => chain(target.query(table));
      if (key === "get") return (...a: any[]) => { seen.reads++; return target.get(...a); };
      return typeof target[key] === "function" ? target[key].bind(target) : target[key];
    },
  });
  return { db: of(db), seen };
}

test(`one commit of ${DATA_SYNC_PAGE} changed files is listed whole, also when it replaces versions, and stays within what a production function may read`, async () => {
  const names = Array.from({ length: DATA_SYNC_PAGE }, (_, i) => `f${i}`);
  const { t, ana, put } = await level({}, null);
  await put(ana, "a", names.map((n) => [n, `old ${n}`]));
  await ana.reserve("kept", LABEL);
  await ana.declare();
  const rows = await ana.files();
  const send = async (body: (n: string) => string) => {
    const sent = [];
    for (const rel of names) {
      const text = body(rel);
      sent.push({ folder: FOLDER, rel, sha256: sha(text), size: text.length, mtime: Date.now(), deleted: false, storage_id: await t.run((ctx) => ctx.storage.store(new Blob([text]))) });
    }
    return await t.run(async (ctx) => {
      const { db, seen } = counting(ctx.db);
      await (commit as any)._handler({ ...ctx, db, auth: { getUserIdentity: async () => null } }, { api_token: ana.plain, device_id: "a", changes: sent });
      return seen.reads;
    });
  };
  for (const round of ["one", "two", "three"]) expect(await send((n) => `${round} ${n}`)).toBeLessThan(4096 * 0.75);
  // The first version and the newest of the hour, each with its bytes; the shared files are as they were.
  const held = await ana.held();
  expect(held).toHaveLength(DATA_SYNC_PAGE * 2);
  expect(new Set(held.map((h) => h.sha256))).toEqual(new Set(names.flatMap((n) => [sha(`one ${n}`), sha(`three ${n}`)])));
  expect((await ana.files()).map(({ on_hold, ...r }) => r)).toEqual(rows.map(({ on_hold, ...r }) => r));
}, 30_000);

test("the reads of new files leave out deleted rows through the index, however many there are", async () => {
  const { t, ana } = await level({ "x.txt": "one" });
  await ana.declare();
  const base = (await ana.file("x.txt")).seq;
  await t.run(async (ctx) => {
    for (let i = 1; i <= DATA_SYNC_PAGE * 3; i++) {
      await ctx.db.insert("data_files", { user_id: ana.user, folder: FOLDER, rel: `r/${i}`, sha256: sha(`${i}`), size: 1, mtime: 1, deleted: i % 50 !== 0, new_seq: base + i, seq: base + i });
    }
  });
  const read = await t.run(async (ctx) => {
    let ranges: string[] = [];
    const db = new Proxy(ctx.db, { get: (target: any, key) => key === "query" ? (table: string) => {
      const q = target.query(table);
      return table === "data_files" ? { withIndex: (name: string, range: any) => { ranges.push(name); return q.withIndex(name, range); } } : q;
    } : typeof target[key] === "function" ? target[key].bind(target) : target[key] });
    const page = await (changes as any)._handler({ ...ctx, db, auth: { getUserIdentity: async () => null } }, { api_token: ana.plain, since: 0 });
    return { page, ranges };
  });
  expect(read.ranges).toEqual(["by_user_live_new_seq"]);
  expect(read.page.more).toBe(false);
  expect(read.page.rows.map((r: any) => r.seq - base)).toEqual(Array.from({ length: DATA_SYNC_PAGE * 3 / 50 }, (_, i) => (i + 1) * 50));
});
