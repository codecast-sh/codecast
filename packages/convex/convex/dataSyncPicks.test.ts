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
