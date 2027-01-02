// The held list as a person reads it: `cast datasync held` and `get`
// (packages/cli/src/dataSync/held.ts) against the real functions.
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fetchHeld, heldLine, heldNotes, heldRows, resolveHeld } from "../../cli/src/dataSync/held";
import { api } from "./_generated/api";
import { FOLDER, level, REFUSED, removeHomes, sha } from "./dataSync.hold.testkit";

afterEach(removeHomes);

test("a person reads every entry, over more than one page, and gets deleted and changed files back", async () => {
  const { a, b, ana } = await level({ "gone.txt": "deleted there", "d/x.txt": "shared", "1": "1", "2": "2", "3": "3" });
  for (const rel of ["gone.txt", "1", "2", "3"]) a.rm(rel);
  a.write("d/x.txt", "changed there");
  await a.sync();
  const before = [await ana.files(), await ana.held(), await ana.folders()];

  const rows = await heldRows(b.held, Infinity);
  expect(rows.map((r) => `${r.kind} ${r.rel}`).sort()).toEqual(["changed d/x.txt", "deleted 1", "deleted 2", "deleted 3", "deleted gone.txt"]);
  expect(await heldRows(b.held, 2)).toHaveLength(2);
  const of = (rel: string) => rows.find((r) => r.rel === rel)!;
  expect(of("d/x.txt").shared).toMatchObject({ sha256: sha("shared"), deleted: false });
  expect(await resolveHeld(b.held, [of("1").id, of("2").id, of("1").id])).toEqual([of("1"), of("2")]);
  await expect(resolveHeld(b.held, ["nothing-like-it"])).rejects.toThrow("no entry");
  await expect(resolveHeld(b.held, ["1"])).rejects.toThrow("at least the first 4");

  // On the machine that lost it. It goes beside the shared folder, so the next pass has nothing to send.
  const got = await fetchHeld(a.held, of("gone.txt"), a.stateDir);
  expect(fs.readFileSync(got, "utf8")).toBe("deleted there");
  expect(got).toStartWith(path.join(a.stateDir, "held"));
  expect(await fetchHeld(a.held, of("gone.txt"), a.stateDir)).toBe(got);
  expect(await a.sync()).toMatchObject({ pushed: 0, pulled: 0 });
  // To a place of the person's choice, and never over a file that is there.
  const target = path.join(a.stateDir, "chosen.txt");
  await fetchHeld(a.held, of("d/x.txt"), a.stateDir, target);
  expect(fs.readFileSync(target, "utf8")).toBe("changed there");
  await expect(fetchHeld(a.held, of("gone.txt"), a.stateDir, target)).rejects.toThrow("exists already");
  expect(fs.readFileSync(target, "utf8")).toBe("changed there");
  // Reading changed nothing on the server.
  expect([await ana.files(), await ana.held(), await ana.folders()]).toEqual(before);
});

test("an entry is only its owner's, and a machine kept for its records gets none", async () => {
  const { t, a, ana, person } = await level({ "x.txt": "one" });
  a.rm("x.txt");
  await a.sync();
  const [{ _id: id }] = await ana.held();
  await expect(t.query(api.dataSync.heldFile, { api_token: (await person("Ben")).plain, id })).rejects.toThrow("no such entry");
  await expect(t.query(api.dataSync.heldFile, { api_token: await ana.token("kept"), id })).rejects.toThrow(REFUSED);
  await expect(t.query(api.dataSync.heldFile, { id })).rejects.toThrow("Authentication");
});

test("bytes that are gone, or not what the entry names, are said and not written", async () => {
  const { a, ana, t } = await level({ "x.txt": "one" });
  a.rm("x.txt");
  await a.sync();
  const [row] = await heldRows(a.held, Infinity);
  await expect(fetchHeld({ ...a.held, download: async () => Buffer.from("other") }, row, a.stateDir)).rejects.toThrow("do not match");
  await t.run(async (ctx) => { for (const f of await ctx.db.query("data_files").collect()) await ctx.db.patch(f._id, { storage_id: undefined }); });
  await expect(fetchHeld(a.held, row, a.stateDir)).rejects.toThrow("no longer stored");
  expect(fs.existsSync(path.join(a.stateDir, "held"))).toBe(false);
  expect(await ana.held()).toHaveLength(1);
});

test("the line and its notes", () => {
  const shared = { sha256: sha("shared"), size: 6, mtime: 1000, deleted: false };
  const row = { id: "abcdefghijk", folder: FOLDER, rel: "a\u001b[2Jb.txt", device_id: "dev", device_label: "Laptop", at: Date.now(), mtime: 500, kind: "changed" as const, size: 2048, sha256: sha("mine"), lapsed_at: null, several_devices: true, shared };
  expect(heldLine(row)).toMatch(/^abcdefgh  changed   \d{4}-\d\d-\d\d \d\d:\d\d     2K  ~\/\.local\/share\/tool\/data\/a\?\[2Jb\.txt  \(Laptop; more than one machine; the shared file is newer\)$/);
  const one = { ...row, several_devices: false };
  expect(heldNotes({ ...one, mtime: 2000 })).toEqual([]);
  expect(heldNotes({ ...one, sha256: shared.sha256 })).toEqual(["same as the shared file now"]);
  expect(heldNotes({ ...one, kind: "deleted", sha256: shared.sha256 })).toEqual([]);
  expect(heldNotes({ ...one, kind: "deleted" })).toEqual(["the shared file is another version"]);
  expect(heldNotes({ ...one, kind: "deleted", sha256: shared.sha256, lapsed_at: 5 })).toEqual(["the file came back since"]);
  expect(heldNotes({ ...one, shared: { ...shared, deleted: true } })).toEqual(["no shared file now"]);
  expect(heldNotes({ ...one, shared: null })).toEqual(["no shared file now"]);
});
