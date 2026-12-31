// What a person picks from the held list, and what they are told.
import { afterEach, describe, expect, test } from "bun:test";
import { decide, heldRows, resolveHeld } from "../../cli/src/dataSync/held";
import { api } from "./_generated/api";
import { FOLDER, kinds, level, REFUSED, removeHomes, sha } from "./dataSync.hold.testkit";

afterEach(removeHomes);

/** a deleted, edited and left files alone during a hold that is over; everybody has compared. */
async function picks() {
  const w = await level({ "gone.txt": "g", "gone2.txt": "g2", "x.txt": "one", "y.txt": "one" });
  w.a.rm("gone.txt");
  w.a.rm("gone2.txt");
  w.a.write("x.txt", "of a", 3_000);
  w.a.write("y.txt", "of a", 3_000);
  await w.a.sync();
  const all = async () => { for (const m of [w.a, w.b, w.a, w.b]) await m.sync(); };
  const entry = async (kind: string, rel: string) => (await heldRows(w.b.held, Infinity)).find((r) => r.kind === kind && r.rel === rel)!;
  const off = async () => { await w.ana.hold(false); await all(); };
  return { ...w, all, entry, off };
}

test("while the hold is on nothing can be picked, and reading works", async () => {
  const { t, a, ana, entry } = await picks();
  const before = [await ana.files(), await ana.held()];
  const row = await entry("changed", "x.txt");
  for (const take of ["held", "shared"] as const) await expect(decide(a.held, [row], take, "because")).rejects.toThrow("on hold");
  expect([await ana.files(), await ana.held()]).toEqual(before);
  // Also when only the reservation holds, written on no folder yet.
  await t.run(async (ctx) => { for (const f of await ctx.db.query("data_folders").collect()) await ctx.db.patch(f._id, { hold_since: undefined }); });
  await expect(decide(a.held, [row], "held", "because")).rejects.toThrow("on hold");
});

describe("once it is off", () => {
  test("only what was picked is applied, a change and a deletion, and each can be taken back", async () => {
    const { a, b, ana, all, entry, off } = await picks();
    await off();
    expect([b.read("x.txt"), b.read("y.txt"), b.read("gone.txt"), b.read("gone2.txt")]).toEqual(["one", "one", "g", "g2"]);
    const picked = await resolveHeld(b.held, [(await entry("changed", "x.txt")).id, (await entry("deleted", "gone.txt")).id]);
    const lines = await decide(b.held, picked, "held", "a had the right ones");
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).toEndWith("applied; the version it replaced is on the held list");
    await all();
    for (const m of [a, b]) expect([m.read("x.txt"), m.read("gone.txt")]).toEqual(["of a", null]);
    expect([b.read("y.txt"), b.read("gone2.txt")]).toEqual(["one", "g2"]);
    expect(kinds((await ana.list()).filter((r) => r.lapsed_at === null))).toEqual(["changed y.txt", "deleted gone2.txt", "replaced gone.txt", "replaced x.txt"]);
    expect((await ana.held()).filter((h) => h.decided_as === "held").map((h) => [h.rel, h.decided_reason]).sort()).toEqual([["gone.txt", "a had the right ones"], ["x.txt", "a had the right ones"]]);
    expect((await ana.told()).at(-1).message).toBe("Held entries were applied to your shared folders: a had the right ones. The versions they replaced are kept on the held list: x.txt, gone.txt.");

    // A second time it is left alone; the version it replaced brings the file back everywhere.
    expect(await decide(b.held, picked, "held", "again")).toEqual(picked.map((r) => `${r.id.slice(0, 8)}  ~/${FOLDER}/${r.rel}  left as it was: decided already`));
    await decide(b.held, [await entry("replaced", "x.txt"), await entry("replaced", "gone.txt")], "held", "back");
    await all();
    for (const m of [a, b]) expect([m.read("x.txt"), m.read("gone.txt")]).toEqual(["one", "g"]);
    const { entries, bytes } = await b.held.heldTotals();
    const held = await ana.held();
    expect([entries, bytes]).toEqual([held.length, held.reduce((n, h) => n + h.size, 0)]);
    expect((await ana.folders())[0]).toMatchObject({ files: 4, bytes: 1 + 2 + 3 + 3 });
  });

  test("keeping the shared version sends it to the machine of the entry, with its own set aside, and closes the entry", async () => {
    const { a, b, ana, all, entry, off } = await picks();
    await off();
    expect([a.read("x.txt"), a.read("gone.txt")]).toEqual(["of a", null]);
    await decide(b.held, [await entry("changed", "x.txt"), await entry("deleted", "gone.txt")], "shared", "b had the right ones");
    await all();
    for (const m of [a, b]) expect([m.read("x.txt"), m.read("gone.txt")]).toEqual(["one", "g"]);
    expect(a.conflicts()).toEqual(["of a"]);
    // From now on a's changes of it travel.
    a.write("x.txt", "a again", 2_500);
    await all();
    expect(b.read("x.txt")).toBe("a again");
    expect((await ana.file("gone.txt")).on_hold).toBeUndefined();
  });

  test("a deletion is not applied over a version that came after it", async () => {
    const { b, a, all, entry, off } = await picks();
    await off();
    b.write("gone.txt", "written since", 2_500);
    await all();
    expect((await decide(b.held, [await entry("deleted", "gone.txt")], "held", "why"))[0]).toEndWith("left as it was: the shared file is another version than the one deleted there");
    await all();
    expect([a.read("gone.txt"), b.read("gone.txt")]).toEqual(["written since", "written since"]);
  });

  test("a machine that comes later takes a pick as well", async () => {
    const { a, b, entry, ana } = await picks();
    await ana.hold(false);
    await a.sync();
    await decide(a.held, [await entry("deleted", "gone.txt"), await entry("changed", "x.txt")], "held", "why");
    await b.sync();
    expect([b.read("gone.txt"), b.read("x.txt"), b.conflicts().sort()]).toEqual([null, "of a", ["g", "one"]]);
    expect((await ana.told()).at(-1)).toMatchObject({ entity_type: "machine", entity_id: "b", message: "One of your machines caught up with your shared folders. 1 file there got the shared version, and the ones from there are set aside on it. 1 file deleted elsewhere went, with a copy set aside." });
  });

  /** a changed x.txt twice during the hold, so it has two entries; the hold is over, b has compared and a has not. */
  async function twice() {
    const w = await level({ "x.txt": "one" });
    for (const body of ["second", "third one"]) { w.a.write("x.txt", body, 3_000); await w.a.sync(); }
    await w.ana.hold(false);
    await w.b.sync();
    const own = async () => (await w.ana.held()).filter((h) => h.kind === "changed" && h.device_id === "a").sort((x, y) => x._creationTime - y._creationTime);
    const pick = async (n: number, take: "held" | "shared") => {
      const id = (await own())[n]._id;
      return await decide(w.b.held, (await heldRows(w.b.held, Infinity)).filter((r) => r.id === id), take, "why");
    };
    expect(await own()).toHaveLength(2);
    return { ...w, own, pick };
  }

  for (const take of ["held", "shared"] as const) {
    test(`work that comes after a decided entry (${take}) gets an entry of its own, which can be picked`, async () => {
      const { a, b, own, pick, text } = await twice();
      await pick(1, take);
      const decided = (await own())[1];
      expect(decided.decided_as).toBe(take);
      a.write("x.txt", "newer work of a", 2_500);
      await a.sync();
      const after = await own();
      expect(after).toHaveLength(3);
      expect(after[1]).toEqual(decided);
      expect(await text(decided.storage_id)).toBe("third one");
      expect([after[2].sha256, after[2].lapsed_at, after[2].decided_as]).toEqual([sha("newer work of a"), undefined, undefined]);
      expect(a.read("x.txt")).toBe("newer work of a");
      expect((await pick(2, "held"))[0]).toEndWith("applied; the version it replaced is on the held list");
      for (const m of [a, b, a]) await m.sync();
      expect([a.read("x.txt"), b.read("x.txt")]).toEqual(["newer work of a", "newer work of a"]);
    });
  }

  test("the same for a machine that has compared and sends an older file", async () => {
    const { a, own, pick } = await twice();
    await a.sync();
    await pick(1, "held");
    await a.sync();
    a.write("x.txt", "an older file", 9_000);
    await a.sync();
    const after = await own();
    expect(after.map((h) => [h.sha256, h.decided_as])).toEqual([[sha("second"), undefined], [sha("third one"), "held"], [sha("an older file"), undefined]]);
  });

  test("keeping the shared version against a machine's newest entry reaches it before it has compared, with an older entry still open", async () => {
    const { a, b, own, pick } = await twice();
    await pick(1, "shared");
    for (const m of [a, b, a]) await m.sync();
    expect([a.read("x.txt"), b.read("x.txt"), a.conflicts()]).toEqual(["one", "one", ["third one"]]);
    expect((await own()).map((h) => h.lapsed_at === undefined)).toEqual([true, false]);
  });

  test("deciding an older entry leaves the machine's newest work there and open", async () => {
    const { a, own, pick } = await twice();
    await pick(0, "shared");
    await a.sync();
    expect(a.read("x.txt")).toBe("third one");
    expect((await own()).map((h) => h.lapsed_at === undefined)).toEqual([false, true]);
  });

  test("two entries of one file, somebody else's entry, a missing reason and a machine kept for its records are refused whole", async () => {
    const { t, a, b, ana, person, entry, off } = await picks();
    b.write("x.txt", "of b", 2_500);
    await b.sync();
    await off();
    const files = await ana.files();
    const both = (await heldRows(a.held, Infinity)).filter((r) => r.rel === "x.txt");
    expect(both).toHaveLength(2);
    const y = await entry("changed", "y.txt");
    await expect(decide(a.held, [y, ...both], "held", "why")).rejects.toThrow("same file");
    await expect(decide(a.held, [y], "held", " ")).rejects.toThrow("needs a reason");
    const pick = (api_token: string) => t.mutation(api.dataSyncPicks.decideHeld, { api_token, ids: [y.id as any], take: "held", reason: "why" });
    const ben = await person("Ben");
    await ben.declare();
    await expect(pick(ben.plain)).rejects.toThrow("no such entry");
    await expect(pick(await ana.token("kept"))).rejects.toThrow(REFUSED);
    expect(await ana.files()).toEqual(files);
  });
});

describe("the person is told", () => {
  test("of each switch, and once a day of versions from before it that a machine replaced", async () => {
    const { a, b, ana, all, off } = await picks();
    await off();
    const told = async () => (await ana.told()).map((n) => n.message);
    expect((await told()).some((m) => m.startsWith("The hold on your shared folders was switched off."))).toBe(true);
    expect(await told()).toContain("One of your machines caught up with your shared folders. 4 of its own changes and deletions wait on the held list.");
    const n = (await told()).length;
    b.write("x.txt", "b works on", 3_000);
    await all();
    b.write("y.txt", "b works on", 2_500);
    await all();
    const since = (await told()).slice(n);
    expect(since).toEqual(["One of your machines changed shared files from before the hold ended. The earlier versions are kept on the held list: x.txt."]);
    expect(kinds((await ana.list()).filter((r) => r.kind === "replaced"))).toEqual(["replaced x.txt", "replaced y.txt"]);
    expect([a.read("x.txt"), a.read("y.txt")]).toEqual(["b works on", "b works on"]);
  });

  test("nothing while the hold is on", async () => {
    const { ana } = await picks();
    expect(await ana.told()).toEqual([]);
    expect((await ana.file("x.txt")).sha256).toBe(sha("one"));
  });
});
