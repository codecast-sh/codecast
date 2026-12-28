import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ParkLedger } from "./parkLedger.js";

const dirs: string[] = [];
const ledgerFile = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "park-ledger-"));
  dirs.push(dir);
  return path.join(dir, "parked-sessions.json");
};
// How every version before the park times reads the file.
const readByOlderVersion = (file: string) => {
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
  return (Array.isArray(raw) ? raw : []).filter((id) => typeof id === "string");
};
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

test("a park made before a restart is back in the set after it", () => {
  const file = ledgerFile();
  const before = new ParkLedger();
  before.restore(file);
  before.add("s-parked");
  before.add("s-woke");
  before.delete("s-woke");

  const after = new ParkLedger();
  expect(after.restore(file)).toEqual(["s-parked"]);
  expect([...after]).toEqual(["s-parked"]);
});

test("restore skips sessions that came back without the daemon, and drops them from the file", () => {
  const file = ledgerFile();
  fs.writeFileSync(file, JSON.stringify(["live", "parked", 7]));
  const ledger = new ParkLedger();
  expect(ledger.restore(file, (id) => id === "live")).toEqual(["parked"]);
  expect(readByOlderVersion(file)).toEqual(["parked"]);
});

test("before restore names a file, and after detach, changes write nothing", () => {
  const file = ledgerFile();
  const ledger = new ParkLedger();
  ledger.add("s1");
  expect(fs.existsSync(file)).toBe(false);
  expect(ledger.has("s1")).toBe(true);

  ledger.restore(file);
  ledger.detach();
  ledger.add("s2");
  expect(readByOlderVersion(file)).toEqual(["s1"]);
});

test("a missing or corrupt ledger restores nothing", () => {
  const file = ledgerFile();
  expect(new ParkLedger().restore(file)).toEqual([]);
  fs.writeFileSync(file, "{not json");
  expect(new ParkLedger().restore(file)).toEqual([]);
});

test("the time of each park survives a restart, and a second park renews it", () => {
  const file = ledgerFile();
  const before = new ParkLedger();
  before.restore(file);
  before.add("s1", 1_000);
  before.add("s2", 2_000);
  before.add("s1", 3_000);

  const after = new ParkLedger();
  after.restore(file);
  expect([after.parkedAt("s1"), after.parkedAt("s2"), after.parkedAt("s3")]).toEqual([3_000, 2_000, undefined]);
  after.delete("s1");
  expect(after.parkedAt("s1")).toBeUndefined();
});

test("an older version finds every id in the file, and what it writes back is read again", () => {
  const file = ledgerFile();
  const ledger = new ParkLedger();
  ledger.restore(file);
  for (const id of ["s1", "s2", "s3"]) ledger.add(id, 1_000);
  expect(readByOlderVersion(file)).toEqual(["s1", "s2", "s3"]);

  fs.writeFileSync(file, JSON.stringify(readByOlderVersion(file)));
  expect(new ParkLedger().restore(file)).toEqual(["s1", "s2", "s3"]);
});

test("an entry with no time takes the file's own from before the restore wrote it, never a later one than now", () => {
  const file = ledgerFile();
  fs.writeFileSync(file, JSON.stringify(["old", "odd", { parked_at: { odd: "soon" } }]));
  fs.utimesSync(file, 5_000, 5_000);
  const ledger = new ParkLedger();
  ledger.restore(file);
  expect([ledger.parkedAt("old"), ledger.parkedAt("odd")]).toEqual([5_000_000, 5_000_000]);

  fs.writeFileSync(file, JSON.stringify(["ahead", { parked_at: { ahead: Date.now() + 86_400_000 } }]));
  const later = new ParkLedger();
  later.restore(file);
  expect(later.parkedAt("ahead")!).toBeLessThanOrEqual(Date.now());
});
