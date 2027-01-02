// A machine after a hold on the shared folders was switched off: until it has
// compared its files with the index, only its new files are passed on, and the
// comparison itself loses nothing.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { catchUpStep } from "../../cli/src/dataSync/engine";
import { FOLDER, kinds, LABEL, level, removeHomes, sha } from "./dataSync.hold.testkit";
import { standingOf, verdictOf } from "./lib/dataSyncHold";

afterEach(removeHomes);

const HOUR = 3_600_000;
const rowsOf = async (ana: { files: () => Promise<any[]> }) => (await ana.files()).map(({ on_hold: _o, ...r }) => r);

describe("a machine without its sync state", () => {
  test.each(["lost", "another machine's"])("(%s) writes nothing for the same content, and its older content goes on the list, not over newer files", async (how) => {
    const { a, b, ana } = await level({ "same.txt": "same", "x.txt": "v1", "y.txt": "v1" }, null);
    a.write("x.txt", "v2", 5_000);
    await a.sync();
    await ana.reserve("kept", LABEL);
    await ana.declare();
    await ana.reserve("kept", undefined);
    await ana.hold(false);
    await a.sync();
    // b still has v1 of x.txt, older than v2, and nothing that says so.
    b.write("x.txt", "v1", 2 * HOUR);
    b.write("y.txt", "of b, newer", 5_000);
    if (how === "lost") b.loseState();
    else fs.copyFileSync(path.join(a.stateDir, "state.json"), path.join(b.stateDir, "state.json"));
    const before = await rowsOf(ana);
    await b.sync();
    expect(await rowsOf(ana)).toEqual(before);
    expect((await ana.list()).map((r) => [r.kind, r.rel, r.sha256]).sort()).toEqual([["changed", "x.txt", sha("v1")], ["changed", "y.txt", sha("of b, newer")]]);
    // b has the newer shared version now, and its own newer file stays.
    expect([b.read("x.txt"), b.read("y.txt"), b.read("same.txt"), b.conflicts()]).toEqual(["v2", "of b, newer", "same", ["v1"]]);
    for (const m of [a, b, a, b]) expect(await m.sync()).toMatchObject({ pushed: 0, pulled: 0, deletedHere: 0 });
    expect([a.read("x.txt"), a.read("y.txt")]).toEqual(["v2", "v1"]);
    expect(await rowsOf(ana)).toEqual(before);
  });

  test("compares again when the state is lost long after the off", async () => {
    const { a, b, ana } = await level({ "x.txt": "v1" });
    await ana.hold(false);
    for (const m of [a, b]) await m.sync();
    a.write("x.txt", "v2");
    await a.sync();
    b.loseState();
    b.write("x.txt", "v1", HOUR);
    const before = await rowsOf(ana);
    await b.sync();
    await a.sync();
    expect([a.read("x.txt"), b.read("x.txt")]).toEqual(["v2", "v2"]);
    expect(await rowsOf(ana)).toEqual(before);
  });

  test("a new machine gets every shared file", async () => {
    const { a, ana, machine } = await level({ "1": "1", "2": "2", "3": "3", "4": "4", "5": "5" });
    await ana.hold(false);
    await a.sync();
    const c = machine(ana.plain, "c");
    expect(await c.sync()).toMatchObject({ pulled: 5, pushed: 0, conflicts: [] });
    expect(c.paths()).toEqual(a.paths());
  });
});

describe("a machine that comes back late", () => {
  test("its old deletions and changes go on the list and never out by themselves; what it does from then on travels", async () => {
    const { a, b, ana } = await level({ "gone.txt": "one", "edited.txt": "one", "later.txt": "one" });
    await ana.declare();
    // b goes off now. Nobody knows what it did since.
    b.rm("gone.txt");
    b.write("edited.txt", "by b");
    await ana.reserve("kept", undefined);
    await ana.hold(false);
    await a.sync();
    for (let i = 0; i < 3; i++) {
      await b.sync();
      await a.sync();
      expect(["gone.txt", "edited.txt", "later.txt"].map(a.read)).toEqual(["one", "one", "one"]);
      expect(["gone.txt", "edited.txt", "later.txt"].map(b.read)).toEqual([null, "by b", "one"]);
    }
    expect(kinds(await ana.list())).toEqual(["changed edited.txt", "deleted gone.txt"]);
    b.rm("later.txt");
    b.write("new.txt", "new");
    expect(await b.sync()).toMatchObject({ pushed: 2, held: [] });
    await a.sync();
    expect([a.read("later.txt"), a.read("new.txt")]).toEqual([null, "new"]);
    // The file it had changed: another change of it is held again, for the shared version is not what it was made from.
    b.write("edited.txt", "by b again");
    expect(await b.sync()).toMatchObject({ pushed: 0, held: [`${FOLDER}/edited.txt`] });
    await a.sync();
    expect(a.read("edited.txt")).toBe("one");
  });

  test("a cast that does not know the comparison passes on only new files, however often it runs, and moves past nothing for good", async () => {
    const { a, b, ana } = await level({ "x.txt": "one", "y.txt": "one", "z.txt": "one" });
    await ana.hold(false);
    await a.sync();
    a.write("z.txt", "two");
    await a.sync();
    b.rm("x.txt");
    b.write("y.txt", "by b");
    b.write("new.txt", "new");
    for (let i = 0; i < 2; i++) await b.olderSync();
    await a.sync();
    expect(["x.txt", "y.txt", "new.txt"].map(a.read)).toEqual(["one", "one", "new"]);
    expect(b.read("z.txt")).toBe("one");
    // With a new cast it is sent what it missed.
    await b.sync();
    expect(b.read("z.txt")).toBe("two");
    // Back on the old one for a while, then on the new one again: the old one moved the cursor past a version.
    a.write("z.txt", "three");
    a.write("newer.txt", "newer");
    await a.sync();
    await b.olderSync();
    expect([b.read("z.txt"), b.read("newer.txt")]).toEqual(["two", "newer"]);
    await b.sync();
    expect(b.read("z.txt")).toBe("three");
  });

  test("a second hold and off: every machine compares again", async () => {
    const { a, b, ana } = await level({ "x.txt": "one", "y.txt": "one" });
    await ana.hold(false);
    for (const m of [a, b]) await m.sync();
    await ana.hold(true);
    b.rm("x.txt");
    await ana.hold(false);
    await b.sync();
    await a.sync();
    expect(a.read("x.txt")).toBe("one");
    expect(kinds(await ana.list())).toEqual(["deleted x.txt"]);
  });
});

describe("where the server's row is an old deletion", () => {
  /** a deleted x.txt before the hold; b and c never heard of it and still have the file. */
  const old = async () => {
    const w = await level({ "x.txt": "last copy", "y.txt": "y" }, null);
    const c = w.machine(w.ana.plain, "c");
    await c.sync();
    w.a.rm("x.txt");
    await w.a.sync();
    await w.ana.reserve("kept", LABEL);
    await w.ana.declare();
    await w.ana.reserve("kept", undefined);
    await w.ana.hold(false);
    for (const m of [w.a, w.b, c]) await m.sync();
    expect([w.a, w.b, c].map((m) => m.read("x.txt"))).toEqual([null, "last copy", "last copy"]);
    return { ...w, c };
  };

  test("a machine that deletes its file takes it from no other", async () => {
    const { a, b, c, ana } = await old();
    const before = await rowsOf(ana);
    b.rm("x.txt");
    for (const m of [b, c, a, b, c]) await m.sync();
    expect([a, b, c].map((m) => m.read("x.txt"))).toEqual([null, null, "last copy"]);
    expect(await rowsOf(ana)).toEqual(before);
  });

  test("a machine that edits its file shares it, and the others keep a copy of theirs", async () => {
    const { a, b, c } = await old();
    b.write("x.txt", "edited by b");
    for (const m of [b, c, a]) await m.sync();
    expect([a, b, c].map((m) => m.read("x.txt"))).toEqual(["edited by b", "edited by b", "edited by b"]);
    expect(c.conflicts()).toEqual(["last copy"]);
    // And then it is a shared file like any other, but the copy stays.
    b.rm("x.txt");
    for (const m of [b, c]) await m.sync();
    expect([c.read("x.txt"), c.conflicts()]).toEqual([null, ["last copy"]]);
  });

  test("a machine that deletes and one that edits in the same minute", async () => {
    const { a, b, c } = await old();
    b.rm("x.txt");
    c.write("x.txt", "edited by c");
    for (const m of [b, c, a, b]) await m.sync();
    expect([a, b, c].map((m) => m.read("x.txt"))).toEqual(["edited by c", "edited by c", "edited by c"]);
  });
});

describe("a level machine", () => {
  const levelled = async (files: Record<string, string>) => {
    const w = await level(files);
    await w.ana.hold(false);
    for (const m of [w.a, w.b]) await m.sync();
    return w;
  };

  test("that has not read the newest version yet writes nothing over it, and its next pass settles the two", async () => {
    const { a, b, ana } = await levelled({ "x.txt": "one", "y.txt": "one" });
    a.write("x.txt", "by a", 7_000);
    a.write("y.txt", "by a", 7_000);
    b.write("x.txt", "by b, newer", 4_000);
    b.rm("y.txt");
    // a commits after b has read and before b sends.
    const report = await b.sync(async (call) => { if (call === "commit") await a.sync(); });
    expect(report).toMatchObject({ pushed: 0, held: [] });
    expect((await ana.file("x.txt")).sha256).toBe(sha("by a"));
    for (const m of [b, a]) await m.sync();
    for (const m of [a, b]) expect([m.read("x.txt"), m.read("y.txt")]).toEqual(["by b, newer", "by a"]);
    expect(b.conflicts()).toEqual(["by a"]);
    // Nothing of this needed a person: the list holds only the versions from before the switch.
    expect(kinds(await ana.list())).toEqual(["replaced x.txt", "replaced y.txt"]);
  });

  test("that puts an older file in place of the shared one, as a restored backup does, has it listed", async () => {
    const { a, b, ana } = await levelled({ "x.txt": "one" });
    a.write("x.txt", "two", 5_000);
    await a.sync();
    await b.sync();
    b.write("x.txt", "one", 5 * HOUR);
    expect(await b.sync()).toMatchObject({ pushed: 0, held: [`${FOLDER}/x.txt`] });
    await a.sync();
    expect(a.read("x.txt")).toBe("two");
    expect((await ana.list())[0]).toMatchObject({ kind: "changed", device_id: "b", sha256: sha("one") });
  });
});

test("a comparison that breaks off starts over and loses nothing", async () => {
  const files = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, `one ${i}`]));
  const { a, b, ana } = await level(files, null);
  for (const n of Object.keys(files)) a.write(n, `two ${n}`);
  await a.sync();
  await ana.reserve("kept", LABEL);
  await ana.declare();
  b.rm("f8");
  await ana.hold(false);
  await a.sync();
  let pages = 0;
  await expect(b.sync(async (call) => { if (call === "catchUp" && ++pages === 3) throw new Error("the line is gone"); })).rejects.toThrow("the line is gone");
  await b.sync();
  await b.sync();
  expect(b.paths()).toEqual(Object.keys(files).filter((n) => n !== "f8"));
  expect(b.paths().map(b.read)).toEqual(b.paths().map((n) => `two ${n}`));
  expect(b.conflicts().sort()).toEqual(b.paths().map((_, i) => `one ${i}`));
  expect(a.paths()).toHaveLength(9);
});

test("the switch itself loses nothing: whatever each machine did before, after everybody has caught up no path is gone from a machine and no content from everywhere", async () => {
  for (let seed = 1; seed <= 25; seed++) {
    let s = seed * 7919;
    const random = (n: number) => (s = (s * 1103515245 + 12345) & 0x7fffffff) % n;
    const names = ["p", "q", "r", "d/s", "t"];
    const { a, b, ana, machine, text } = await level(Object.fromEntries(names.slice(0, 4).map((n) => [n, `start ${n}`])), null);
    const c = machine(ana.plain, "c");
    await c.sync();
    const machines = [a, b, c];
    const acts = async (n: number, prefix: string) => {
      for (let i = 0; i < n; i++) {
        const m = machines[random(3)];
        const rel = names[random(names.length)];
        const what = random(10);
        if (what < 4) m.write(rel, `${prefix} ${seed} ${i}`, 5_000 + random(1000) * 1000);
        else if (what < 6) { if (m.read(rel) !== null) m.rm(rel); }
        else if (what < 7) { if (fs.existsSync(path.join(m.stateDir, "state.json"))) m.loseState(); }
        else await (what < 9 ? m.sync() : m.olderSync());
      }
    };
    await acts(12, "before");
    await ana.hold(true);
    await acts(14, "held");
    await ana.hold(false);
    const everything = async () => new Set([
      ...machines.flatMap((m) => [...m.paths().map((p) => m.read(p)!), ...m.conflicts()]),
      ...(await Promise.all([...await ana.files(), ...await ana.held()].map((r) => (r.storage_id ? text(r.storage_id) : null)))).filter((x) => x !== null),
    ]);
    const had = await everything();
    const paths = machines.map((m) => m.paths());
    for (let i = 0; i < 8; i++) await machines[random(3)].sync();
    for (const m of [...machines, ...machines]) await m.sync();
    const has = await everything();
    expect([seed, [...had].filter((x) => !has.has(x))]).toEqual([seed, []]);
    for (const [i, m] of machines.entries()) expect([seed, paths[i].filter((p) => !m.paths().includes(p))]).toEqual([seed, []]);
    // Everybody is level and at rest.
    for (const m of machines) expect(await m.sync()).toMatchObject({ pulled: 0, pushed: 0, deletedHere: 0, conflicts: [], held: [] });
    removeHomes();
  }
}, 60_000);

test("the two rules, case by case", () => {
  const off = { on: false as const, off: { at: 9, seq: 5 } };
  expect([standingOf({ on: true, noted: true }, 9), standingOf({ on: false }, 9), standingOf(off, undefined), standingOf(off, 8), standingOf(off, 9)]).toEqual(["held", "free", "late", "late", "level"]);
  const live = { sha256: "v2", deleted: false, seq: 10, mtime: 100 };
  const edit = { deleted: false, mtime: 200, base: "v2" };
  expect(verdictOf("free", live, true, edit, 0)).toBe("write");
  for (const standing of ["held", "late"] as const) {
    expect([verdictOf(standing, live, true, edit, 99), verdictOf(standing, live, false, edit, 99), verdictOf(standing, undefined, false, edit, 99), verdictOf(standing, { ...live, deleted: true }, false, edit, 99)]).toEqual(["nothing", "hold", "write", "hold"]);
  }
  const at = (prev: any, c: any, seen = 10) => verdictOf("level", prev, false, c, seen);
  expect(at(live, edit)).toBe("write");
  expect(at(live, edit, 3)).toBe("write");
  expect(at(live, { ...edit, deleted: true, mtime: 1 })).toBe("write");
  expect(at(live, { ...edit, mtime: 99 })).toBe("hold");
  expect(at(live, { ...edit, base: "v1" })).toBe("hold");
  expect(at(live, { ...edit, base: undefined, deleted: true })).toBe("hold");
  expect(at(live, { ...edit, base: "v1" }, 9)).toBe("behind");
  expect(at({ ...live, deleted: true }, edit)).toBe("write");
  expect(at({ ...live, deleted: true }, edit, 9)).toBe("behind");
  expect(verdictOf("level", live, true, edit, 0)).toBe("nothing");

  const row = { folder: FOLDER, rel: "x", sha256: "v2", size: 1, mtime: 100, deleted: false, seq: 10, device_id: null, url: "u", before_off: false, open_here: null };
  const here = (sha: string, mtimeMs = 50) => ({ sha, mtimeMs });
  expect(catchUpStep(row, null, false)).toBe("take");
  expect(catchUpStep({ ...row, open_here: "deleted" }, null, false)).toBe("gone");
  expect(catchUpStep({ ...row, deleted: true }, null, false)).toBe("gone");
  expect(catchUpStep(row, here("v2"), true)).toBe("agreed");
  expect(catchUpStep(row, here("v1"), false)).toBe("take");
  expect(catchUpStep(row, here("v1"), true)).toBe("apart");
  expect(catchUpStep({ ...row, open_here: "changed" }, here("v1"), false)).toBe("take");
  expect(catchUpStep({ ...row, open_here: "changed" }, here("v1", 100), false)).toBe("apart");
  expect(catchUpStep({ ...row, deleted: true }, here("v2"), false)).toBe("remove");
  expect(catchUpStep({ ...row, deleted: true, before_off: true }, here("v2"), false)).toBe("apart");
  expect(catchUpStep({ ...row, deleted: true, open_here: "changed" }, here("v2"), false)).toBe("apart");
  expect(catchUpStep({ ...row, deleted: true }, here("v1"), false)).toBe("apart");
});
