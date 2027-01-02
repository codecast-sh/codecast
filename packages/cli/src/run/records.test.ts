/** Which `cast run` records go: a caller that runs often pushes out its own, never another's. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { treePolicyFile } from "../workspace/treePolicy.js";
import { listRecords, pruneRecords, runsDir, saveRecord, type RunRecord } from "./records.js";

const DAY = 86_400_000;
const NOW = 400 * DAY;
let state: IsolatedCodecastDir;
let before: string | undefined;
let made = 0;
beforeEach(() => {
  state = isolateCodecastDir();
  before = process.env.CAST_RUN_LOCAL_DIR;
  process.env.CAST_RUN_LOCAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "run-records-"));
});
afterEach(() => {
  fs.rmSync(process.env.CAST_RUN_LOCAL_DIR!, { recursive: true, force: true });
  if (before === undefined) delete process.env.CAST_RUN_LOCAL_DIR; else process.env.CAST_RUN_LOCAL_DIR = before;
  state.restore();
});

/** `count` records, the newest `days` old and each a minute older than the one before, every one with an output set aside. */
function records(caller: string | undefined, count: number, days: number): string[] {
  return Array.from({ length: count }, (_, i) => {
    const id = `r${String(++made).padStart(8, "0")}`;
    saveRecord({ id, ...(caller ? { caller } : {}), createdAt: NOW - days * DAY - i * 60_000 } as RunRecord);
    fs.mkdirSync(path.join(runsDir(), id, "outputs"), { recursive: true });
    fs.writeFileSync(path.join(runsDir(), id, "outputs", "report.txt"), "x");
    return id;
  });
}
/** The records left, each with its output or it does not count. */
const left = () => listRecords().map((r) => r.id).filter((id) => fs.existsSync(path.join(runsDir(), id, "outputs", "report.txt"))).sort();
const folders = () => fs.readdirSync(runsDir()).filter((n) => !n.endsWith(".json")).sort();

test("a caller that runs often drops only its own oldest, with their outputs", () => {
  const other = records("s-quiet", 3, 5);
  const often = records("s-often", 8, 0);
  pruneRecords(4, NOW);
  expect(left()).toEqual([...other, ...often.slice(0, 4)].sort());
  expect(folders()).toEqual(left());
});

test("beyond the newest of them all, a record stays until it is 30 days old", () => {
  records("s-often", 4, 0);
  const [young, aged] = [records("s-a", 2, 29), records("s-b", 2, 31)];
  pruneRecords(4, NOW);
  expect(left()).toEqual(expect.arrayContaining(young));
  expect(left().filter((id) => aged.includes(id))).toEqual([]);
});

test("among the newest of them all, age does not matter", () => {
  const aged = records("s-a", 3, 90);
  pruneRecords(4, NOW);
  expect(left()).toEqual(aged);
});

test("records that name no caller count as one", () => {
  const [unnamed, named] = [records(undefined, 6, 1), records("s-a", 2, 2)];
  pruneRecords(4, NOW);
  expect(left()).toEqual([...unnamed.slice(0, 4), ...named].sort());
});

test.each([["a held host", JSON.stringify({ hold: { host: "kept" } })], ["a list that cannot be read", "{ not json"]])("%s drops nothing", (_what, list) => {
  const all = [...records("s-a", 6, 0), ...records("s-b", 2, 90)].sort();
  fs.writeFileSync(treePolicyFile(), list);
  pruneRecords(2, NOW);
  expect(left()).toEqual(all);
});
