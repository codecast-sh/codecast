// The typecheck cache sweep (checkSweep.ts): a folder goes when its recorded checkout is gone or it has gone unused for
// 14 days, never while a watcher runs in it, and never anything outside the folders named like a checkout's.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { CHECKOUT_FILE, SWEEP_LOG, checkoutGone, recordCheckout, sweepIfDue, sweepTypecheckCache } from "./checkSweep.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
let tmp: string;
let home: string;
let trees: string;

const keyOf = (root: string) => createHash("sha256").update(root).digest("hex").slice(0, 12);

/** A cache folder for `root`, with a project's files, every entry dated `age` ago; `record` writes the checkout file. */
function cacheFor(root: string, age: number, o: { record?: boolean; pid?: number; name?: string } = {}): string {
  const dir = path.join(home, o.name ?? `${keyOf(root)}-${path.basename(root)}`);
  fs.mkdirSync(path.join(dir, "web"), { recursive: true });
  fs.writeFileSync(path.join(dir, "web", "tsbuildinfo"), "x".repeat(1000));
  if (o.pid) fs.writeFileSync(path.join(dir, "web", "state.json"), JSON.stringify({ pid: o.pid }));
  if (o.record) fs.writeFileSync(path.join(dir, CHECKOUT_FILE), root);
  age_(dir, age);
  return dir;
}

function age_(p: string, age: number): void {
  const t = new Date(NOW - age);
  const st = fs.lstatSync(p);
  if (st.isDirectory()) for (const n of fs.readdirSync(p)) age_(path.join(p, n), age);
  if (!st.isSymbolicLink()) fs.utimesSync(p, t, t);
}

const sweep = (alive: (pid: number) => boolean = () => false) => sweepTypecheckCache({ home, now: NOW, alive });
const names = (r: ReturnType<typeof sweep>) => r.removed.map((x) => `${x.name} ${x.reason}`);

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "check-sweep-"));
  home = path.join(tmp, "typecheck");
  trees = path.join(tmp, "trees");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(trees, { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("the typecheck cache sweep", () => {
  test("clears a folder whose recorded checkout is gone, and keeps one whose checkout is there", async () => {
    const gone = path.join(trees, "wt-gone");
    const here = path.join(trees, "wt-here");
    fs.mkdirSync(here);
    const goneDir = cacheFor(gone, 2 * DAY, { record: true });
    cacheFor(here, 2 * DAY, { record: true });
    const r = sweep();
    expect(names(r)).toEqual([`${path.basename(goneDir)} checkout gone`]);
    expect(r.kept).toBe(1);
    expect(fs.existsSync(goneDir)).toBe(false);
  });

  test("a folder without a record goes only after 14 days unused, whatever its name suggests", () => {
    const old = cacheFor(path.join(trees, "old"), 15 * DAY);
    const young = cacheFor(path.join(trees, "young"), 13 * DAY);
    expect(names(sweep())).toEqual([`${path.basename(old)} unused`]);
    expect(fs.existsSync(young)).toBe(true);
  });

  test("a checkout whose parent is missing counts as present: it may be on a disk that is not mounted", () => {
    const away = path.join(trees, "unmounted-disk", "repo");
    const dir = cacheFor(away, 3 * DAY, { record: true });
    expect(checkoutGone(away)).toBe(false);
    expect(checkoutGone("/Volumes/SomeDiskNotHere")).toBe(false);
    expect(sweep().removed).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
  });

  test("never clears a folder a watcher runs in, or one written in the last hour", () => {
    const watched = cacheFor(path.join(trees, "gone-1"), 20 * DAY, { record: true, pid: 4242 });
    const fresh = cacheFor(path.join(trees, "gone-2"), 10 * 60 * 1000, { record: true });
    expect(sweep((pid) => pid === 4242).removed).toEqual([]);
    expect(fs.existsSync(watched) && fs.existsSync(fresh)).toBe(true);
    expect(sweep(() => false).removed.map((r) => r.name)).toEqual([path.basename(watched)]);
  });

  test("a record whose path does not hash to the folder's name is not trusted: only the 14-day rule applies", () => {
    const dir = cacheFor(path.join(trees, "real"), 3 * DAY, { name: `${keyOf(path.join(trees, "other"))}-real` });
    fs.writeFileSync(path.join(dir, CHECKOUT_FILE), path.join(trees, "real"));
    age_(dir, 3 * DAY);
    expect(sweep().removed).toEqual([]);
  });

  test("leaves peaks/, queue/, the logs and anything not named like a checkout's folder, and follows no symlink", () => {
    for (const d of ["peaks", "queue"]) {
      fs.mkdirSync(path.join(home, d));
      age_(path.join(home, d), 60 * DAY);
    }
    fs.writeFileSync(path.join(home, "events.log"), "x");
    // A link named like a tree folder, pointing out of the cache: neither it nor its target is touched.
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep.txt"), "x".repeat(5000));
    age_(outside, 60 * DAY);
    fs.symlinkSync(outside, path.join(home, `${"a".repeat(12)}-link`));
    // Inside a folder that goes, a link to the outside is removed as a link; its target stays and is not counted.
    const dir = cacheFor(path.join(trees, "gone"), 20 * DAY);
    fs.symlinkSync(outside, path.join(dir, "web", "out"));
    const r = sweep();
    expect(r.removed.map((x) => x.name)).toEqual([path.basename(dir)]);
    expect(r.removed[0].bytes).toBeLessThan(5000);
    expect(fs.readdirSync(home).sort()).toEqual([`${"a".repeat(12)}-link`, "events.log", "peaks", "queue", SWEEP_LOG].sort());
    expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf-8")).toHaveLength(5000);
  });

  test("logs each folder it clears with its reason and size, and the total", () => {
    cacheFor(path.join(trees, "gone"), 2 * DAY, { record: true });
    sweep();
    const log = fs.readFileSync(path.join(home, SWEEP_LOG), "utf-8").trim().split("\n");
    expect(log[0]).toMatch(/removed [0-9a-f]{12}-gone \(checkout gone, [\d.]+ MB\)$/);
    expect(log[1]).toMatch(/swept 1 folders, [\d.]+ MB, kept 0$/);
  });

  test("an ask records its checkout once, under the folder watchDir uses, and each ask moves the record's time", () => {
    const root = path.join(trees, "repo");
    recordCheckout(root, home, NOW - 20 * DAY);
    const file = path.join(home, `${keyOf(root)}-repo`, CHECKOUT_FILE);
    expect(fs.readFileSync(file, "utf-8")).toBe(root);
    expect(Math.abs(fs.statSync(file).mtimeMs - (NOW - 20 * DAY))).toBeLessThan(1000);
    fs.writeFileSync(file, root + "-kept");
    recordCheckout(root, home, NOW);
    expect(fs.readFileSync(file, "utf-8")).toBe(root + "-kept");
    expect(Math.abs(fs.statSync(file).mtimeMs - NOW)).toBeLessThan(1000);
  });

  test("an old folder whose checkout asks now is kept: the ask records its use before the sweep", () => {
    const root = path.join(trees, "idle");
    fs.mkdirSync(root);
    const dir = cacheFor(root, 30 * DAY, { record: true });
    recordCheckout(root, home, NOW);
    expect(sweepIfDue(home, NOW)?.removed).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
  });

  test("runs at most once a day", () => {
    cacheFor(path.join(trees, "a"), 20 * DAY);
    expect(sweepIfDue(home, NOW)?.removed).toHaveLength(1);
    cacheFor(path.join(trees, "b"), 20 * DAY);
    expect(sweepIfDue(home, NOW + 60_000)).toBeNull();
  });
});
