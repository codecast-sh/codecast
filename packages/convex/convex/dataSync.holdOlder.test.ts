// The hold on shared data folders after a backend that does not know it ran in
// between and rewrote rows that were new: what it wrote is not passed on.
import { afterEach, expect, test } from "bun:test";
import { DATA_SYNC_PAGE } from "@codecast/shared/contracts/dataSync";
import { api } from "./_generated/api";
import { FOLDER, level, removeHomes, sha } from "./dataSync.hold.testkit";

afterEach(removeHomes);

test("a new file it deleted or edited stops being new: a machine that has the files keeps them, and new files still arrive", async () => {
  const { a, b, ana, machine, olderPut } = await level({ "old.txt": "old" });
  const names = ["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7"];
  for (const n of names) a.write(n, `new ${n}`);
  await a.sync();
  await b.sync();
  // More than a page of each (a machine asks for three rows at a time), before and between the rows that stay new.
  await olderPut(ana, "a", [["n0", null], ["n1", "edited"], ["n2", null], ["n4", "edited"], ["n5", null], ["n6", "edited"], ["n7", null]]);
  const c = machine(ana.plain, "c");
  c.write("later0", "later");
  c.write("later1", "later");
  expect(await c.sync()).toMatchObject({ pulled: 1, pushed: 2, conflicts: [] });

  for (let i = 0; i < 2; i++) expect(await b.sync()).toMatchObject({ pulled: i ? 0 : 2, deletedHere: 0, conflicts: [] });
  expect(names.map(b.read)).toEqual(names.map((n) => `new ${n}`));
  expect(["later0", "later1", "old.txt"].map(b.read)).toEqual(["later", "later", "old"]);
  // One that has none of them gets only what is still new.
  expect(names.map(c.read)).toEqual([null, null, null, "new n3", null, null, null, null]);

  // Once the hold is off, b gets the edited versions it moved past, with its own set aside. The deletions are still carried out nowhere.
  await ana.hold(false);
  expect(await b.sync()).toMatchObject({ pulled: 3, deletedHere: 0 });
  const edited = ["n1", "n4", "n6"];
  expect(names.map(b.read)).toEqual(names.map((n) => (edited.includes(n) ? "edited" : `new ${n}`)));
  expect(b.conflicts().sort()).toEqual(edited.map((n) => `new ${n}`));
});

test("over full pages: every row that is still new once, in order, and no page that is empty and says there is more", async () => {
  const { t, ana } = await level({ "x.txt": "one" });
  await ana.declare();
  const base = (await ana.file("x.txt")).seq;
  const due: number[] = [];
  await t.run(async (ctx) => {
    // Two full pages of rows it rewrote come first, then one still new among every three.
    for (let i = 1; i <= DATA_SYNC_PAGE * 6; i++) {
      const isNew = i > DATA_SYNC_PAGE * 2 && i % 3 === 0;
      const new_seq = base + i;
      await ctx.db.insert("data_files", {
        user_id: ana.user, folder: FOLDER, rel: `r/${i}`, sha256: sha(`${i}`), size: 1, mtime: 1, deleted: !isNew && i % 2 === 0, new_seq,
        seq: isNew ? new_seq : new_seq + DATA_SYNC_PAGE * 10,
      });
      if (isNew) due.push(new_seq);
    }
  });
  const got: number[] = [];
  for (let since = 0, more = true, pages = 0; more; pages++) {
    expect(pages).toBeLessThan(5);
    const page = await t.query(api.dataSync.changes, { api_token: ana.plain, since });
    expect(page.rows.length).toBeGreaterThan(0);
    got.push(...page.rows.map((r) => r.seq));
    since = page.rows.at(-1)!.seq;
    more = page.more;
  }
  expect(got).toEqual(due);
});

test("what it wrote is treated as an old version by a commit: kept when it is replaced, and not new again when it is only resent", async () => {
  const { t, ana, put, olderPut } = await level({ "x.txt": "one" });
  await put(ana, "a", [["edited", "new"], ["resent", "new"]]);
  await olderPut(ana, "a", [["edited", "by the older one"], ["resent", "by the older one too"]]);
  await ana.hold(false);
  await put(ana, "b", [["edited", "after the off"], ["resent", "by the older one too"]]);
  expect(await ana.list()).toMatchObject([{ rel: "edited", kind: "replaced", sha256: sha("by the older one") }]);
  await ana.hold(true);
  const { rows } = await t.query(api.dataSync.changes, { api_token: ana.plain, since: 0 });
  expect(rows.map((r) => r.rel)).toEqual([]);
});
