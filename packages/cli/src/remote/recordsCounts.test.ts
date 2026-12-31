import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { countCopy, takeCopies } from "./recordsCounts";

let dir: string, before: string | undefined;
beforeEach(() => {
  before = process.env.CODECAST_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "records-counts-"));
  process.env.CODECAST_DIR = dir;
});
afterEach(() => {
  if (before === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = before;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("nothing counted: the beat carries nothing and no file appears", () => {
  expect(takeCopies(false)).toBeUndefined();
  expect(fs.readdirSync(dir)).toEqual([]);
});

test("an accepted beat removes exactly the numbers it carried", () => {
  countCopy("renewed"); countCopy("refused"); countCopy("refused"); countCopy("unread");
  const beat = takeCopies(false)!;
  expect(beat.counts).toEqual({ renewed: 1, refused: 2, unread: 1 });
  countCopy("refused");
  fs.appendFileSync(path.join(dir, "records-copies.sending"), "n");
  beat.done(true);
  const next = takeCopies(false)!;
  expect(next.counts).toEqual({ renewed: 1, refused: 1, unread: 0 });
  next.done(true);
  next.done(true);
  expect(takeCopies(false)).toBeUndefined();
  expect(fs.readdirSync(dir)).toEqual([]);
});

test("a beat that did not land is carried again with the same numbers, and what came since follows after it", () => {
  countCopy("renewed");
  const lost = takeCopies(false)!;
  countCopy("refused");
  lost.done(false);
  lost.done(true);
  const again = takeCopies(false)!;
  expect(again.counts).toEqual({ renewed: 1, refused: 0, unread: 0 });
  again.done(true);
  const last = takeCopies(false)!;
  expect(last.counts).toEqual({ renewed: 0, refused: 1, unread: 0 });
  last.done(true);
});

test("two beats at once: only one carries the numbers", () => {
  countCopy("renewed");
  const first = takeCopies(false)!;
  expect(takeCopies(false)).toBeUndefined();
  first.done(true);
});

test("telemetry off drops what was counted; not known yet leaves it", () => {
  countCopy("refused");
  expect(takeCopies(undefined)).toBeUndefined();
  const beat = takeCopies(false)!;
  beat.done(false);
  countCopy("renewed");
  expect(takeCopies(true)).toBeUndefined();
  expect(fs.readdirSync(dir)).toEqual([]);
  expect(takeCopies(false)).toBeUndefined();
});

test("a count that cannot be written changes nothing for the caller, and a stopped daemon's file stops growing", () => {
  const file = path.join(dir, "records-copies");
  fs.writeFileSync(file, "r".repeat(10_000));
  countCopy("refused");
  expect(fs.statSync(file).size).toBe(10_000);
  process.env.CODECAST_DIR = path.join(dir, "missing", "deeper");
  expect(() => countCopy("refused")).not.toThrow();
  expect(takeCopies(false)).toBeUndefined();
});
