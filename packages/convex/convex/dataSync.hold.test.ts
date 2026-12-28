// The hold on shared data folders (lib/dataSyncHold.ts) while it is on, and the
// list it keeps. After it is switched off: dataSync.holdOff.test.ts.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { isRecordsReservation } from "@codecast/shared/contracts";
import { DATA_SYNC_PAGE } from "@codecast/shared/contracts/dataSync";
import { api } from "./_generated/api";
import { commit } from "./dataSync";
import { FOLDER, kinds, LABEL, level, REFUSED, removeHomes, sha, type Call } from "./dataSync.hold.testkit";

const HOUR = 60 * 60 * 1000;

let clock: ReturnType<typeof spyOn> | undefined;
afterEach(() => {
  clock?.mockRestore();
  clock = undefined;
  removeHomes();
});

test("isRecordsReservation reads a purpose that starts with \"records\"", () => {
  for (const reserved_for of ["records", "  Records, until lifted", "RECORDS: x"]) expect(isRecordsReservation({ reserved_for })).toBe(true);
  for (const reserved_for of ["recording", "off", "keeps records", "ci: pool", "", null, undefined]) expect(isRecordsReservation({ reserved_for })).toBe(false);
  expect(isRecordsReservation(null)).toBe(false);
});

describe("while the hold is on", () => {
  test("1. a new file reaches the other machines", async () => {
    const { a, b, ana } = await level({ "old.txt": "old" });
    a.write("dir/new.txt", "new");
    await a.sync();
    await b.sync();
    expect(b.read("dir/new.txt")).toBe("new");
    const row = await ana.file("dir/new.txt");
    expect(row.new_seq).toBe(row.seq);
    expect(await ana.held()).toEqual([]);
  });

  test("2. a deletion and a rename remove nothing elsewhere, and are on the list", async () => {
    const { a, b, ana } = await level({ "gone.txt": "one", "from.txt": "two" });
    a.rm("gone.txt");
    a.rm("from.txt");
    a.write("to.txt", "two");
    await a.sync();
    await b.sync();
    expect([b.read("gone.txt"), b.read("from.txt"), b.read("to.txt")]).toEqual(["one", "two", "two"]);
    expect(kinds(await ana.list())).toEqual(["deleted from.txt", "deleted gone.txt"]);
    expect(await ana.file("gone.txt")).toMatchObject({ deleted: false, on_hold: true });
  });

  test("3. a change overwrites nothing elsewhere and is on the list with its bytes", async () => {
    const { a, b, ana, text } = await level({ "x.txt": "one" });
    const before = await ana.file("x.txt");
    a.write("x.txt", "two");
    await a.sync();
    await b.sync();
    expect(b.read("x.txt")).toBe("one");
    expect(await ana.list()).toMatchObject([{ folder: FOLDER, rel: "x.txt", kind: "changed", device_id: "a", device_label: null, sha256: sha("two"), size: 3, lapsed_at: null, several_devices: false }]);
    expect(await text((await ana.held())[0].storage_id)).toBe("two");
    expect(await ana.file("x.txt")).toEqual({ ...before, on_hold: true });
  });

  test("4. an old base plus a local change does not overwrite a newer server version", async () => {
    const { a, b, ana, text } = await level({ "x.txt": "one" }, null);
    a.write("x.txt", "two");
    await a.sync();
    await ana.reserve("kept", LABEL);
    b.write("x.txt", "other");
    await b.sync();
    const row = await ana.file("x.txt");
    expect([row.sha256, await text(row.storage_id)]).toEqual([sha("two"), "two"]);
    expect(b.read("x.txt")).toBe("other");
    expect(kinds(await ana.list())).toEqual(["changed x.txt"]);
  });

  test("5. a mixed batch succeeds: the new files arrive, the rest is listed", async () => {
    const { a, b, ana, put } = await level({ "same.txt": "same", "changed.txt": "one", "deleted.txt": "del", "tomb.txt": "tomb" }, null);
    a.rm("tomb.txt");
    await a.sync();
    await b.sync();
    await ana.reserve("kept", LABEL);
    const answer = await put(ana, "a", [["new.txt", "new"], ["changed.txt", "two"], ["deleted.txt", null], ["same.txt", "same"], ["tomb.txt", "back"], ["never.txt", null]]);
    expect(answer.seqs).toHaveLength(6);
    await b.sync();
    expect(["new.txt", "changed.txt", "deleted.txt", "same.txt", "tomb.txt"].map((f) => b.read(f))).toEqual(["new", "one", "del", "same", null]);
    expect(kinds(await ana.list())).toEqual(["changed changed.txt", "changed tomb.txt", "deleted deleted.txt"]);
    expect(await ana.file("never.txt")).toBeUndefined();
    expect((await ana.folders())[0]).toMatchObject({ files: 4, bytes: 4 + 3 + 3 + 3 });
  });

  test("6. the reserved machine keeps every file, and its state file stays byte for byte the same", async () => {
    const { a, ana, machine } = await level({ "x.txt": "one", "y.txt": "two" }, null);
    const kept = machine(await ana.token("kept"), "kept");
    await kept.sync();
    await kept.sync();
    await ana.reserve("kept", LABEL);
    a.write("new.txt", "new");
    await a.sync();
    kept.rm("x.txt");
    kept.write("y.txt", "mine");
    const state = kept.state();
    await expect(kept.sync()).rejects.toThrow(REFUSED);
    expect(kept.calls).toEqual(["folders"]);
    expect(kept.state()).toBe(state);
    expect([kept.read("y.txt"), kept.read("new.txt")]).toEqual(["mine", null]);
    expect(await ana.held()).toEqual([]);
  });

  test.each(["changes", "knownContents", "commit"] as Call[])("6. a hold that begins in the middle of a pass, before %s, deletes and commits nothing", async (moment) => {
    const { a, ana, machine } = await level({ "x.txt": "one", "y.txt": "two", "z.txt": "three" }, null);
    const kept = machine(await ana.token("kept"), "kept");
    await kept.sync();
    await kept.sync();
    if (moment === "changes") {
      a.rm("z.txt");
      await a.sync();
    }
    kept.rm("x.txt");
    kept.write("y.txt", "mine");
    const [state, files] = [kept.state(), await ana.files()];
    await expect(kept.sync(async (call) => { if (call === moment) await ana.reserve("kept", LABEL); })).rejects.toThrow(REFUSED);
    expect([kept.read("x.txt"), kept.read("y.txt"), kept.read("z.txt")]).toEqual([null, "mine", "three"]);
    expect(kept.state()).toBe(state);
    expect(await ana.files()).toEqual(files);
    expect(await ana.held()).toEqual([]);
  });

  test.each([["an unbound token", undefined], ["a token bound to a device that is gone", "gone"]])("7. on the reserved machine, %s gets new files and passes on nothing else", async (_name, bound) => {
    const { a, b, ana, machine } = await level({ "x.txt": "one", "y.txt": "two", "z.txt": "three", "w.txt": "four" }, null);
    // It sends the reserved machine's id with each commit, as the client does.
    const kept = machine(await ana.token(bound), "kept");
    await kept.sync();
    await kept.sync();
    await ana.reserve("kept", LABEL);
    a.write("new.txt", "new");
    a.rm("z.txt");
    a.write("w.txt", "changed");
    await a.sync();
    kept.rm("x.txt");
    kept.write("y.txt", "mine");
    await kept.sync();
    await b.sync();
    expect(["new.txt", "z.txt", "w.txt", "y.txt"].map(kept.read)).toEqual(["new", "three", "four", "mine"]);
    expect(["x.txt", "y.txt"].map(b.read)).toEqual(["one", "two"]);
    expect((await ana.list()).filter((r) => r.device_id === "kept").map((r) => [r.kind, r.rel, r.device_label]).sort()).toEqual([["changed", "y.txt", "Label kept"], ["deleted", "x.txt", "Label kept"]]);
  });

  test("8. old rows on more than two pages, none of them new, do not make a pass loop, and a new row after them arrives", async () => {
    const { t, ana, a, machine } = await level({ "keep.txt": "keep" });
    const seq = (await ana.file("keep.txt")).seq;
    await t.run(async (ctx) => {
      for (let i = 0; i < DATA_SYNC_PAGE * 2 + 50; i++) {
        await ctx.db.insert("data_files", { user_id: ana.user, folder: FOLDER, rel: `old/${i}`, sha256: sha(`${i}`), size: 1, mtime: 1, deleted: true, seq: seq + 1 + i });
      }
    });
    const c = machine(ana.plain, "c", undefined);
    const first = await c.sync();
    expect([c.calls, first.pulled]).toEqual([["folders", "changes"], 0]);
    a.write("new.txt", "new");
    await a.sync();
    expect((await c.sync()).pulled).toBe(1);
    expect(c.calls).toEqual(["folders", "changes"]);
    expect(c.read("new.txt")).toBe("new");
  });

  test.each(["commit", "declareFolders"] as const)("9. noted by %s alone, it stays on without the label and without the device", async (by) => {
    for (const lift of ["label", "device"] as const) {
      const { t, ana, a, b, put } = await level({ "x.txt": "one" });
      if (by === "commit") await put(ana, "a", [["x.txt", "one"]]);
      else await ana.declare();
      if (lift === "label") await ana.reserve("kept", undefined);
      else await t.run(async (ctx) => { for (const d of await ctx.db.query("devices").collect()) await ctx.db.delete(d._id); });
      a.rm("x.txt");
      await a.sync();
      await b.sync();
      expect(b.read("x.txt")).toBe("one");
      expect(kinds(await ana.list())).toEqual(["deleted x.txt"]);
      // A folder added later carries it too.
      await ana.declare(".local/share/tool/more");
      expect((await ana.folders()).map((f) => f.hold_since !== undefined)).toEqual([true, true]);
    }
  });

  test("10. the refused machine after its label is gone: what is missing or changed there is listed, and it changes nothing at home", async () => {
    const { a, b, ana, machine } = await level({ "x.txt": "one", "y.txt": "two", "z.txt": "three" }, null);
    const kept = machine(await ana.token("kept"), "kept");
    await kept.sync();
    await kept.sync();
    a.rm("z.txt");
    await a.sync();
    await ana.reserve("kept", LABEL);
    await ana.declare();
    kept.rm("x.txt");
    kept.write("y.txt", "mine");
    await expect(kept.sync()).rejects.toThrow(REFUSED);
    await ana.reserve("kept", undefined);
    await kept.sync();
    await b.sync();
    expect(["x.txt", "y.txt"].map(b.read)).toEqual(["one", "two"]);
    expect(["y.txt", "z.txt"].map(kept.read)).toEqual(["mine", "three"]);
    expect(kinds(await ana.list())).toEqual(["changed y.txt", "deleted x.txt"]);
  });

  test("20. a folder that was unmounted and is mounted again leaves nothing open", async () => {
    const { a, b, ana } = await level({ "x.txt": "one", "d/y.txt": "two" });
    a.rm("x.txt");
    a.rm("d/y.txt");
    await a.sync();
    expect((await ana.files()).map((f) => f.on_hold)).toEqual([true, true]);
    a.write("x.txt", "one");
    a.write("d/y.txt", "two");
    await a.sync();
    await b.sync();
    expect(["x.txt", "d/y.txt"].map(b.read)).toEqual(["one", "two"]);
    const list = await ana.list();
    expect(kinds(list)).toEqual(["deleted d/y.txt", "deleted x.txt"]);
    expect(list.every((r) => r.lapsed_at !== null)).toBe(true);
    expect((await ana.files()).map((f) => f.on_hold)).toEqual([undefined, undefined]);
  });

  test("21. two machines that change the same file both keep their version, and both entries say so", async () => {
    const { a, b, ana, text } = await level({ "x.txt": "one", "y.txt": "alone" });
    a.write("x.txt", "from a");
    a.write("y.txt", "only a");
    b.write("x.txt", "from b");
    await a.sync();
    await b.sync();
    expect((await ana.list()).map((r) => [r.rel, r.device_id, r.several_devices]).sort()).toEqual([["x.txt", "a", true], ["x.txt", "b", true], ["y.txt", "a", false]]);
    expect((await Promise.all((await ana.held()).map((h) => text(h.storage_id)))).sort()).toEqual(["from a", "from b", "only a"]);
  });

  test("22. a machine that is behind gets neither an old deletion nor an old change", async () => {
    const { a, b, ana } = await level({ "x.txt": "one", "y.txt": "two" }, null);
    a.rm("x.txt");
    a.write("y.txt", "changed");
    await a.sync();
    await ana.reserve("kept", LABEL);
    await b.sync();
    expect(["x.txt", "y.txt"].map(b.read)).toEqual(["one", "two"]);
  });

  test("23. a file deleted and created again with other content is held", async () => {
    const { a, b, ana } = await level({ "x.txt": "one" });
    a.rm("x.txt");
    await a.sync();
    a.write("x.txt", "other");
    await a.sync();
    await b.sync();
    expect(b.read("x.txt")).toBe("one");
    expect((await ana.list()).map((r) => [r.kind, r.lapsed_at !== null]).sort()).toEqual([["changed", false], ["deleted", true]]);
    expect((await ana.file("x.txt")).on_hold).toBe(true);
  });

  test("24. a new file meets another file at its path that was never sent: the newer one stays, the other is kept", async () => {
    // (a) The arriving one is newer.
    const one = await level({ "old.txt": "old" });
    one.b.write("n.txt", "local", 60_000);
    one.a.write("n.txt", "arriving", 10_000);
    await one.a.sync();
    await one.b.sync();
    expect([one.b.read("n.txt"), one.b.conflicts()]).toEqual(["arriving", ["local"]]);
    expect(await one.ana.held()).toEqual([]);
    // (b) The local one is newer.
    const two = await level({ "old.txt": "old" });
    two.a.write("n.txt", "arriving", 60_000);
    two.b.write("n.txt", "local", 10_000);
    await two.a.sync();
    await two.b.sync();
    expect([two.b.read("n.txt"), two.b.conflicts()]).toEqual(["local", ["arriving"]]);
    expect((await two.ana.list()).map((r) => [r.kind, r.device_id, r.sha256])).toEqual([["changed", "b", sha("local")]]);
  });
});

describe("the held list", () => {
  test("16. a file that changes every minute leaves its first version plus one an hour, and every deletion", async () => {
    const { ana, put, text } = await level({ "x.txt": "one" });
    const start = Date.now();
    let now = start;
    clock = spyOn(Date, "now").mockImplementation(() => now);
    for (let m = 0; m < 180; m++) {
      now = start + m * 60_000;
      await put(ana, "a", [["x.txt", `a${m}`]]);
      if (m % 30 === 0) await put(ana, "b", [["x.txt", `b${m}`]]);
    }
    const versions = async (device: string) => Promise.all((await ana.held()).filter((h) => h.device_id === device && h.kind === "changed").map((h) => text(h.storage_id)));
    // Entries begin at minute 0, 1, 61 and 121: the hour runs from the entry's start, not from its latest version.
    expect(await versions("a")).toEqual(["a0", "a60", "a120", "a179"]);
    expect(await versions("b")).toEqual(["b0", "b60", "b120", "b150"]);
    // A change after a deletion is an entry of its own, and no deletion is ever replaced.
    for (const [i, body] of [null, "c1", null, "c2", "c3"].entries()) {
      now = start + 180 * 60_000 + i * 1000;
      await put(ana, "a", [["x.txt", body]]);
    }
    expect((await versions("a")).slice(4)).toEqual(["c1", "c3"]);
    expect((await ana.held()).filter((h) => h.kind === "deleted")).toHaveLength(2);
    expect(now - start).toBeGreaterThan(3 * HOUR);
  });

  test("17. a replaced version's bytes go, unless a file or another held version names them", async () => {
    const { ana, put, text, t } = await level({ "x.txt": "server", "y.txt": "server y" });
    const idOf = async (body: string) => (await ana.held()).find((h) => h.sha256 === sha(body))!.storage_id;
    await put(ana, "a", [["x.txt", "first"]]);
    await put(ana, "a", [["x.txt", "dropped"]]);
    const dropped = await idOf("dropped");
    // Another file, another machine: both name the same stored bytes, by content.
    await put(ana, "a", [["x.txt", "shared"]]);
    const shared = await idOf("shared");
    const again = (rel: string, device_id: string) => t.mutation(api.dataSync.commit, { api_token: ana.plain, device_id, changes: [{ folder: FOLDER, rel, sha256: sha("shared"), size: 6, mtime: 1, deleted: false }] });
    await again("y.txt", "a");
    await again("x.txt", "b");
    await put(ana, "a", [["x.txt", "last"]]);
    expect([await text(dropped), await text(shared)]).toEqual([null, "shared"]);
    // A live file names them.
    await put(ana, "a", [["live.txt", "live"]]);
    const live = (await ana.file("live.txt")).storage_id;
    await t.mutation(api.dataSync.commit, { api_token: ana.plain, device_id: "a", changes: [{ folder: FOLDER, rel: "x.txt", sha256: sha("live"), size: 4, mtime: 1, deleted: false }] });
    await put(ana, "a", [["x.txt", "after"]]);
    expect(await text(live)).toBe("live");
    // Always readable: the first version and the server's own.
    expect(await text(await idOf("first"))).toBe("first");
    expect(await text((await ana.file("x.txt")).storage_id)).toBe("server");
  });

  test("19. the totals match the list after new entries, a replacement and a deletion", async () => {
    const { t, ana, put } = await level({ "x.txt": "one", "y.txt": "two" });
    const matches = async (entries: number) => {
      const held = await ana.held();
      expect(held).toHaveLength(entries);
      expect(await t.query(api.dataSync.heldTotals, { api_token: ana.plain })).toEqual({ entries, bytes: held.reduce((n, h) => n + h.size, 0) });
    };
    await matches(0);
    await put(ana, "a", [["x.txt", "first"], ["y.txt", "yy"]]);
    await matches(2);
    await put(ana, "a", [["x.txt", "second version"]]);
    await matches(3);
    await put(ana, "a", [["x.txt", "third"]]);
    await matches(3);
    await put(ana, "a", [["x.txt", null]]);
    await matches(4);
    // Lapsed entries count on, and so does a server version kept after the off.
    await put(ana, "a", [["x.txt", "one"]]);
    await matches(4);
    await ana.hold(false);
    await put(ana, "a", [["y.txt", "replaces two"]]);
    await matches(5);
  });

  test("27. a deletion that is sent again is listed and counted once, and a later one after the file came back is another", async () => {
    const { t, ana, put } = await level({ "x.txt": "one" });
    const { seq } = await ana.file("x.txt");
    const gone = async (device: string) => expect(await put(ana, device, [["x.txt", null]])).toEqual({ seqs: [seq] });
    const matches = async (entries: number) => {
      expect(kinds(await ana.list())).toEqual(Array(entries).fill("deleted x.txt"));
      expect(await t.query(api.dataSync.heldTotals, { api_token: ana.plain })).toEqual({ entries, bytes: 0 });
    };
    await gone("a");
    const [first] = await ana.held();
    await gone("a");
    await matches(1);
    expect(await ana.held()).toEqual([first]);
    expect((await ana.file("x.txt")).on_hold).toBe(true);
    await gone("b");
    await matches(2);
    await put(ana, "a", [["x.txt", "one"]]);
    await gone("a");
    await matches(3);
  });

  test("26. a commit reads a few entries of a path, however many lapsed deletions and changed versions it has", async () => {
    const { t, ana, put } = await level({ "x.txt": "server" });
    await ana.declare();
    const long = 300;
    /** Runs one commit of x.txt and counts the held rows it reads. Without a filter, what a query hands back is all it read. */
    const reads = async (device_id: string, body: string | null) => {
      const storage_id = body === null ? undefined : await t.run((ctx) => ctx.storage.store(new Blob([body])));
      const change = { folder: FOLDER, rel: "x.txt", sha256: sha(body ?? "server"), size: body?.length ?? 0, mtime: 1, deleted: body === null, storage_id };
      return await t.run(async (ctx) => {
        let n = 0;
        const counted = (q: any): any => new Proxy(q, {
          get: (target, key) => {
            if (key === "filter") throw new Error("a filter reads rows it does not hand back");
            if (key === "withIndex" || key === "order") return (...a: any[]) => counted(target[key](...a));
            return async (...a: any[]) => {
              const got = await target[key](...a);
              n += Array.isArray(got) ? got.length : got ? 1 : 0;
              return got;
            };
          },
        });
        const db = new Proxy(ctx.db, {
          get: (target: any, key) => {
            if (key === "query") return (table: string) => (table === "data_sync_held" ? counted(target.query(table)) : target.query(table));
            return typeof target[key] === "function" ? target[key].bind(target) : target[key];
          },
        });
        await (commit as any)._handler({ ...ctx, db, auth: { getUserIdentity: async () => null } }, { api_token: ana.plain, device_id, changes: [change] });
        return n;
      });
    };
    const rounds: Array<[string, string | null]> = [["a", "a new"], ["a", "a newer"], ["a", null], ["a", "a back"], ["b", null], ["b", "b back"], ["c", "server"]];
    const short: number[] = [];
    for (const [device, body] of rounds) short.push(await reads(device, body));

    // The same path after weeks: every kind of entry in the hundreds, the deletions all of one content.
    await t.run(async (ctx) => {
      const storage_id = await ctx.storage.store(new Blob(["old"]));
      for (let i = 0; i < long; i++) {
        const row = { user_id: ana.user, folder: FOLDER, rel: "x.txt", size: 3, mtime: 1, at: i, window_at: i };
        for (const device_id of ["a", "b"]) {
          await ctx.db.insert("data_sync_held", { ...row, device_id, kind: "deleted", sha256: sha("server"), lapsed_at: i });
          await ctx.db.insert("data_sync_held", { ...row, device_id, kind: "changed", sha256: sha("old"), storage_id });
          await ctx.db.insert("data_sync_held", { ...row, device_id, kind: "replaced", sha256: sha("old"), storage_id });
        }
      }
    });
    for (const [i, [device, body]] of rounds.entries()) {
      const n = await reads(device, body);
      expect(n).toBeLessThanOrEqual(6);
      expect(n).toBeLessThanOrEqual(short[i] + 3);
    }
    // And they are still the right rows: the last commit brought the path back, so no deletion is open.
    expect((await ana.held()).filter((h) => h.kind === "deleted" && h.lapsed_at === undefined)).toEqual([]);
    expect((await ana.file("x.txt")).on_hold).toBe(true);
    await put(ana, "a", [["x.txt", null]]);
    expect((await ana.held()).filter((h) => h.kind === "deleted" && h.lapsed_at === undefined)).toHaveLength(1);
  });

  test("it is read page by page, newest first, not by another person and not by the reserved machine", async () => {
    const { t, ana, person, put } = await level({ "1": "a", "2": "b", "3": "c" });
    for (const rel of ["1", "2", "3"]) await put(ana, "a", [[rel, null]]);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await t.query(api.dataSync.heldChanges, { api_token: ana.plain, cursor, limit: 2 });
      seen.push(...page.rows.map((r: any) => r.rel));
      cursor = page.cursor;
    } while (cursor);
    expect([...seen].sort()).toEqual(["1", "2", "3"]);
    const at = new Map((await ana.held()).map((h) => [h.rel, h.at]));
    expect(seen.map((r) => at.get(r)!)).toEqual([...at.values()].sort((x, y) => y - x));
    expect((await t.query(api.dataSync.heldChanges, { api_token: (await person("Ben")).plain })).rows).toEqual([]);
    await expect(t.query(api.dataSync.heldChanges, { api_token: await ana.token("kept") })).rejects.toThrow(REFUSED);
  });
});
