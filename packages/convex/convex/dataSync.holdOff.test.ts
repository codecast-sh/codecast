// The hold on shared data folders (lib/dataSyncHold.ts) after it is switched
// off, everyone it does not concern, and how its refusal reads. While it is on:
// dataSync.hold.test.ts.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { DATA_SYNC_PAGE } from "@codecast/shared/contracts/dataSync";
import { convexDataSyncApi } from "../../cli/src/dataSync/convexApi";
import { api } from "./_generated/api";
import { FOLDER, LABEL, level, REFUSED, removeHomes, sha } from "./dataSync.hold.testkit";

afterEach(removeHomes);

describe("after the hold is switched off", () => {
  test("11. a machine with an old position gets what it moved past, the new files from the hold and everything after the off, but no deletion from before it and nothing from the list", async () => {
    const start = { "c0": "one", "d0": "one", "c1": "one", "d1": "one", "c2": "one", "d2": "one", "still": "one" };
    const { a, b, ana, machine } = await level(start, null);
    // b was away since before the hold; kept is refused during it.
    const kept = machine(await ana.token("kept"), "kept");
    await kept.sync();
    await kept.sync();
    a.write("n0", "before");
    a.write("c0", "before");
    a.rm("d0");
    await a.sync();
    await ana.reserve("kept", LABEL);
    for (let i = 0; i < 8; i++) a.write(`held/n${i}`, `hold ${i}`);
    a.write("c1", "hold");
    a.rm("d1");
    await a.sync();
    await expect(kept.sync()).rejects.toThrow(REFUSED);
    await ana.reserve("kept", undefined);
    await ana.hold(false);
    await a.sync();
    for (let i = 0; i < 8; i++) a.write(`after/n${i}`, `after ${i}`);
    a.write("c2", "after");
    a.rm("d2");
    await a.sync();
    for (const m of [b, kept]) {
      const report = await m.sync();
      expect(report).toMatchObject({ pulled: 19, deletedHere: 1, pushed: 0 });
      expect(["n0", "c0", "d0", "c1", "d1", "c2", "d2", "still"].map(m.read)).toEqual(["before", "before", "one", "one", "one", "after", null, "one"]);
      // What it lost or had replaced in one go is set aside: c0, c2 and d2.
      expect([report.conflicts.length, m.conflicts()]).toEqual([3, ["one", "one", "one"]]);
      for (let i = 0; i < 8; i++) expect([m.read(`held/n${i}`), m.read(`after/n${i}`)]).toEqual([`hold ${i}`, `after ${i}`]);
      expect(m.calls.filter((c) => c === "changes")).toHaveLength(6);
      for (let i = 0; i < 2; i++) expect(await m.sync()).toMatchObject({ pulled: 0, deletedHere: 0, pushed: 0, conflicts: [] });
    }
    expect((await ana.held()).filter((h) => h.lapsed_at === undefined).map((h) => `${h.kind} ${h.rel}`).sort()).toEqual(["changed c1", "deleted d1", "replaced c2", "replaced d2"]);
  });

  test("11. more than two full pages, live rows and deletions mixed: every row that is due once, in order, and no empty page that says there is more", async () => {
    const { t, ana } = await level({ "x.txt": "one" });
    await ana.hold(false);
    const offSeq = (await ana.folders())[0].hold_off_seq;
    const offAt = (await ana.folders())[0].hold_off_at;
    const due: number[] = [];
    const fresh: number[] = [];
    await t.run(async (ctx) => {
      const row = (seq: number, more: object) => ctx.db.insert("data_files", { user_id: ana.user, folder: FOLDER, rel: `r/${seq}`, sha256: sha(`${seq}`), size: 1, mtime: 1, deleted: false, seq, ...more });
      for (let i = 1; i <= DATA_SYNC_PAGE * 3; i++) {
        const isNew = i % 2 === 0;
        await row(offSeq - i, isNew ? { new_seq: offSeq - i } : { deleted: i % 3 === 0 });
        await row(offSeq + i, { deleted: i % 3 === 0 });
        if (isNew) fresh.push(offSeq - i);
        due.push(offSeq + i);
      }
    });
    // A level machine is sent every row from after the switch; one that is not, or names another switch, the new files alone.
    for (const [as, want] of [[{ level: offAt }, due], [{}, fresh], [{ level: offAt - 1 }, fresh]] as const) {
      const got: number[] = [];
      for (let since = 0, more = true, pages = 0; more; pages++) {
        expect(pages).toBeLessThan(10);
        const page = await t.query(api.dataSync.changes, { api_token: ana.plain, since, ...as });
        expect(page.rows.length).toBeGreaterThan(0);
        got.push(...page.rows.map((r) => r.seq));
        since = page.rows.at(-1)!.seq;
        more = page.more;
      }
      expect(got).toEqual([...want].sort((x, y) => x - y));
    }
  });

  test("12. a new deletion and a new change travel as usual, and held bytes outlive the row they were held against", async () => {
    const { a, b, ana, text } = await level({ "x.txt": "one", "y.txt": "two", "z.txt": "three" });
    a.write("x.txt", "held");
    await a.sync();
    await ana.reserve("kept", undefined);
    await ana.hold(false);
    for (const m of [a, b]) await m.sync();
    a.write("z.txt", "after");
    a.rm("y.txt");
    await a.sync();
    await b.sync();
    expect(["x.txt", "y.txt", "z.txt"].map(b.read)).toEqual(["one", null, "after"]);
    const held = (await ana.held()).find((h) => h.sha256 === sha("held"));
    expect(await text(held.storage_id)).toBe("held");
    // Somebody changes x.txt: the machine with the held version takes that one and sets its own aside.
    b.write("x.txt", "again");
    b.write("z.txt", "more");
    await b.sync();
    await a.sync();
    expect([a.read("x.txt"), a.conflicts()]).toEqual(["again", ["held"]]);
    expect(await text(held.storage_id)).toBe("held");
    // A version from after the off that is replaced is not kept.
    expect((await ana.held()).filter((h) => h.sha256 === sha("after"))).toEqual([]);
  });

  test("13. off wins over the label: nothing turns the hold on again, and only the reserved machine's own token stays refused", async () => {
    const { t, a, b, ana, person, put, machine } = await level({ "x.txt": "one", "y.txt": "two" });
    const ben = await person("Ben");
    await ben.declare();
    const bens = await ben.folders();
    const bound = await ana.token("kept");
    await ana.declare();
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(t.mutation(api.dataSync.setHold, { api_token: ana.plain, on: false })).rejects.toThrow("needs a reason");
      await expect(t.mutation(api.dataSync.setHold, { api_token: ana.plain, on: false, reason: "  " })).rejects.toThrow("needs a reason");
      await expect(t.mutation(api.dataSync.setHold, { on: false, reason: "x" })).rejects.toThrow("Authentication");
      expect(await t.mutation(api.dataSync.setHold, { api_token: bound, on: false, reason: `  because\n of ${"x".repeat(300)}` })).toEqual({ on: false, changed: true });
      const [row] = await ana.folders();
      expect(row).toMatchObject({ hold_off_by: ana.user, hold_device: "kept", hold_off_seq: Math.max(...(await ana.files()).map((f) => f.seq)) });
      expect(row.hold_reason).toStartWith("because of xxx");
      expect(row.hold_reason).toHaveLength(200);
      expect([row.hold_since, row.hold_on_by]).toEqual([undefined, undefined]);
      const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("data_sync_hold"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toBe(`data_sync_hold off by=${ana.user} device=kept at=${new Date(row.hold_off_at).toISOString()} reason=${JSON.stringify(row.hold_reason)}`);
      // Asked again it changes nothing, the seq least of all: what was written since is still on its way.
      await put(ana, "a", [["later.txt", "later"]]);
      expect(await ana.hold(false)).toEqual({ on: false, changed: false });
      expect((await ana.folders())[0].hold_off_seq).toBe(row.hold_off_seq);

      // The label still stands.
      await ana.declare();
      for (const m of [a, b]) await m.sync();
      a.rm("x.txt");
      await a.sync();
      await b.sync();
      expect(b.read("x.txt")).toBeNull();
      await ana.declare(".local/share/tool/more");
      for (const f of await ana.folders()) expect(f).toMatchObject({ hold_off_at: row.hold_off_at, hold_off_seq: row.hold_off_seq });
      expect((await ana.folders()).some((f) => f.hold_since !== undefined)).toBe(false);
      const five = [
        () => t.query(api.dataSync.folders, { api_token: bound }),
        () => t.query(api.dataSync.changes, { api_token: bound, since: 0 }),
        () => t.query(api.dataSync.knownContents, { api_token: bound, shas: [] }),
        () => t.mutation(api.dataSync.uploadUrl, { api_token: bound }),
        () => t.mutation(api.dataSync.commit, { api_token: bound, changes: [] }),
      ];
      for (const call of five) await expect(call()).rejects.toThrow(REFUSED);
      await ana.reserve("kept", undefined);
      for (const call of five) await call();
      await machine(bound, "kept").sync();

      // On again, from a browser: no reason needed, no machine known.
      expect(await ana.signedIn.mutation(api.dataSync.setHold, { on: true })).toEqual({ on: true, changed: true });
      for (const f of await ana.folders()) {
        expect(f).toMatchObject({ hold_on_by: ana.user, hold_device: "unknown" });
        expect([typeof f.hold_since, f.hold_off_at, f.hold_off_by, f.hold_off_seq, f.hold_reason]).toEqual(["number", undefined, undefined, undefined, undefined]);
      }
      a.rm("y.txt");
      await a.sync();
      await b.sync();
      expect(b.read("y.txt")).toBe("two");
      expect(await ben.folders()).toEqual(bens);
    } finally {
      log.mockRestore();
    }
    await expect(t.mutation(api.dataSync.setHold, { api_token: (await person("Cleo")).plain, on: true, reason: "x" })).rejects.toThrow("no shared folder");
  });

  test("18. a new file from the hold that is changed while it is off is not passed on as new by a second hold, and an unchanged one is", async () => {
    const { a, b, ana } = await level({ "x.txt": "one" });
    a.write("n.txt", "new");
    a.write("m.txt", "stays new");
    await a.sync();
    await ana.hold(false);
    await a.sync();
    a.write("n.txt", "changed");
    a.write("off.txt", "written while off");
    await a.sync();
    await ana.hold(true);
    await b.sync();
    expect(["n.txt", "m.txt", "off.txt"].map(b.read)).toEqual([null, "stays new", "written while off"]);
    // It is sent once the second hold is off as well.
    await ana.hold(false);
    await b.sync();
    expect(b.read("n.txt")).toBe("changed");
  });

  test.each(["edit", "deletion"] as const)("25. a machine that was never sent a version is sent it before its own %s goes out, and the version is kept on the list then", async (how) => {
    const { a, b, ana, text } = await level({ "x.txt": "v1" }, null);
    b.write("x.txt", "v2");
    await b.sync();
    await b.sync();
    await ana.reserve("kept", LABEL);
    await ana.declare();
    // a's one round during the hold: it is not sent v2, and it has nothing of its own to report.
    expect(await a.sync()).toMatchObject({ pulled: 0, pushed: 0 });
    await ana.reserve("kept", undefined);
    await ana.hold(false);
    await a.sync();
    expect([a.read("x.txt"), a.conflicts()]).toEqual(["v2", ["v1"]]);
    await b.sync();
    if (how === "edit") a.write("x.txt", "from v2");
    else a.rm("x.txt");
    await a.sync();
    // b's file equals its base, so the client replaces it without a conflict copy.
    await b.sync();
    expect([b.read("x.txt"), b.conflicts()]).toEqual([how === "edit" ? "from v2" : null, []]);
    expect(await ana.list()).toMatchObject([{ rel: "x.txt", kind: "replaced", device_id: "b", sha256: sha("v2"), size: 2, lapsed_at: null }]);
    const lost = (await ana.held()).find((h) => h.sha256 === sha("v2"));
    expect(await text(lost.storage_id)).toBe("v2");
    // Once per path: the next write replaces a version every machine was sent.
    b.write("x.txt", "more");
    await b.sync();
    expect(await ana.held()).toHaveLength(1);
    expect(await text(lost.storage_id)).toBe("v2");
  });

  test("a held deletion still lapses when its file comes back there after the off, also with another machine's writes in between", async () => {
    const { a, b, ana } = await level({ "x.txt": "one" });
    a.rm("x.txt");
    await a.sync();
    await ana.hold(false);
    for (const m of [a, b]) await m.sync();
    b.rm("x.txt");
    await b.sync();
    expect(await ana.file("x.txt")).toMatchObject({ deleted: true, on_hold: true });
    b.write("x.txt", "back");
    await b.sync();
    expect(await ana.file("x.txt")).toMatchObject({ deleted: false, on_hold: true });
    a.write("x.txt", "back here too");
    await a.sync();
    expect((await ana.file("x.txt")).on_hold).toBeUndefined();
    expect((await ana.list()).filter((r) => r.kind === "deleted").map((r) => r.lapsed_at !== null)).toEqual([true]);
  });
});

describe("everyone else", () => {
  test("28. an off for a hold that was never on changes nothing: a machine that joins later gets every file", async () => {
    const { ana, machine } = await level({ "x.txt": "one", "y.txt": "two" }, null);
    const before = await ana.folders();
    expect(await ana.hold(false)).toEqual({ on: false, changed: false });
    expect(await ana.folders()).toEqual(before);
    const c = machine(ana.plain, "c");
    expect(await c.sync()).toMatchObject({ pulled: 2 });
    // A hold that comes from a reserved machine alone, noted on no folder, is one that can be switched off.
    await ana.reserve("kept", LABEL);
    expect((await ana.folders())[0].hold_since).toBeUndefined();
    expect(await ana.hold(false)).toEqual({ on: false, changed: true });
    expect((await ana.folders())[0].hold_off_seq).toBeGreaterThan(0);
  });

  test("14. a person without such a machine syncs exactly as before, also beside one who has it", async () => {
    const w = await level({ "x.txt": "ana" });
    await w.ana.declare();
    const ben = await w.person("Ben");
    await ben.device("kept", "ci: pool");
    await ben.declare();
    const a = w.machine(ben.plain, "a");
    const b = w.machine(ben.plain, "b");
    a.write("x.txt", "one");
    a.write("y.txt", "two");
    expect(await a.sync()).toMatchObject({ pushed: 2 });
    expect(await b.sync()).toMatchObject({ pulled: 2 });
    b.write("x.txt", "changed");
    b.rm("y.txt");
    expect(await b.sync()).toMatchObject({ pushed: 2 });
    expect(await a.sync()).toMatchObject({ pulled: 1, deletedHere: 1 });
    expect(["x.txt", "y.txt"].map(a.read)).toEqual(["changed", null]);
    const { seqs } = await w.put(ben, undefined, [["z.txt", "three"], ["never.txt", null]]);
    const files = await ben.files();
    expect(seqs).toEqual(files.slice(-2).map((f) => f.seq));
    // The rows hold the fields they always held and nothing else.
    expect(files.map(({ _id, _creationTime, user_id, storage_id, mtime, seq, ...r }) => ({ ...r, stored: !!storage_id }))).toEqual([
      { folder: FOLDER, rel: "x.txt", sha256: sha("changed"), size: 7, deleted: false, device_id: "b", stored: true },
      { folder: FOLDER, rel: "y.txt", sha256: sha("two"), size: 0, deleted: true, device_id: "b", stored: false },
      { folder: FOLDER, rel: "z.txt", sha256: sha("three"), size: 5, deleted: false, stored: true },
      { folder: FOLDER, rel: "never.txt", sha256: sha(""), size: 0, deleted: true, stored: false },
    ]);
    const all = await w.t.query(api.dataSync.changes, { api_token: ben.plain, since: 0 });
    expect(all.rows.map((r) => r.seq)).toEqual(files.map((f) => f.seq).sort((x, y) => x - y));
    expect(Object.keys((await ben.folders())[0]).sort()).toEqual(["_creationTime", "_id", "bytes", "created_at", "files", "path", "updated_at", "user_id"]);
    expect(await w.ana.held()).toEqual([]);
  });
});

test("15. the refusal reaches the terminal with its sentence", async () => {
  const { t, ana } = await level({ "x.txt": "one" });
  const bound = await ana.token("kept");
  const thrown: any = await t.query(api.dataSync.folders, { api_token: bound }).catch((e) => e);
  expect(thrown.data).toBe(REFUSED);
  // What the server sends for it, through the client `cast datasync` uses. The command prints the error's message.
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async () => new Response(JSON.stringify({
    status: "error", errorMessage: `[Request ID: 1] Server Error\nUncaught ConvexError: ${thrown.message}\n    at handler (../convex/dataSync.ts:1:1)`, errorData: thrown.data, logLines: [],
  }), { status: 560 })) as any);
  try {
    const shown: any = await convexDataSyncApi({ convexUrl: "https://example.convex.cloud", apiToken: bound, deviceId: "kept" }).folders().catch((e) => e);
    expect(shown.message.split("\n")[1]).toBe(`Uncaught ConvexError: ${REFUSED}`);
    expect(shown.data).toBe(REFUSED);
  } finally {
    fetched.mockRestore();
  }
});
