// The typecheck cache sweep (checkSweep.ts): a folder goes when its recorded checkout is gone or it has gone unused for
// 14 days, never while a watcher runs in it, and never anything outside the folders named like a checkout's.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { CHECKOUT_FILE, SWEEP_LOG, checkoutGone, machineMayRemove, recordCheckout, sweepIfDue, sweepTypecheckCache } from "./checkSweep.js";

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

// The removing path, chosen directly: this version ships with removal off (REMOVE) and no way to turn it on.
const sweep = (alive: (pid: number) => boolean = () => false) => sweepTypecheckCache({ home, now: NOW, alive, remove: true, machine: () => ({ may: true }) });
const names = (r: ReturnType<typeof sweep>) => r.folders.map((x) => `${x.name} ${x.reason}`);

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
    expect(sweep().folders).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
  });

  test("never clears a folder a watcher runs in, or one written in the last hour", () => {
    const watched = cacheFor(path.join(trees, "gone-1"), 20 * DAY, { record: true, pid: 4242 });
    const fresh = cacheFor(path.join(trees, "gone-2"), 10 * 60 * 1000, { record: true });
    expect(sweep((pid) => pid === 4242).folders).toEqual([]);
    expect(fs.existsSync(watched) && fs.existsSync(fresh)).toBe(true);
    expect(sweep(() => false).folders.map((r) => r.name)).toEqual([path.basename(watched)]);
  });

  test("a record whose path does not hash to the folder's name is not trusted: only the 14-day rule applies", () => {
    const dir = cacheFor(path.join(trees, "real"), 3 * DAY, { name: `${keyOf(path.join(trees, "other"))}-real` });
    fs.writeFileSync(path.join(dir, CHECKOUT_FILE), path.join(trees, "real"));
    age_(dir, 3 * DAY);
    expect(sweep().folders).toEqual([]);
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
    // Far bigger than the folder itself on any filesystem (ext4 counts 4096 bytes for each directory).
    const OUTSIDE_BYTES = 1_000_000;
    fs.writeFileSync(path.join(outside, "keep.txt"), "x".repeat(OUTSIDE_BYTES));
    age_(outside, 60 * DAY);
    fs.symlinkSync(outside, path.join(home, `${"a".repeat(12)}-link`));
    // Inside a folder that goes, a link to the outside is removed as a link; its target stays and is not counted.
    const dir = cacheFor(path.join(trees, "gone"), 20 * DAY);
    const link = path.join(dir, "web", "out");
    fs.symlinkSync(outside, link);
    // The link and the folder it was just made in carry today's date: date both back, or the folder counts as in use.
    const then = new Date(NOW - 20 * DAY);
    fs.lutimesSync(link, then, then);
    age_(dir, 20 * DAY);
    const r = sweep();
    expect(r.folders.map((x) => x.name)).toEqual([path.basename(dir)]);
    expect(r.folders[0].bytes).toBeLessThan(OUTSIDE_BYTES);
    expect(fs.readdirSync(home).sort()).toEqual([`${"a".repeat(12)}-link`, "events.log", "peaks", "queue", SWEEP_LOG].sort());
    expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf-8")).toHaveLength(OUTSIDE_BYTES);
  });

  test("logs each folder it clears with its reason and size, and the total", () => {
    cacheFor(path.join(trees, "gone"), 2 * DAY, { record: true });
    sweep();
    const log = fs.readFileSync(path.join(home, SWEEP_LOG), "utf-8").trim().split("\n");
    expect(log[0]).toMatch(/removed [0-9a-f]{12}-gone \(checkout gone, [\d.]+ MB\)$/);
    expect(log[1]).toMatch(/removed 1 folders, [\d.]+ MB, kept 0$/);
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
    expect(sweepIfDue(home, NOW)?.folders).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
  });

  test("runs at most once a day", () => {
    cacheFor(path.join(trees, "a"), 20 * DAY);
    expect(sweepIfDue(home, NOW)?.folders).toHaveLength(1);
    cacheFor(path.join(trees, "b"), 20 * DAY);
    expect(sweepIfDue(home, NOW + 60_000)).toBeNull();
  });

  test("as shipped it removes nothing: it logs what it would remove, and why it did not", () => {
    const gone = cacheFor(path.join(trees, "gone"), 2 * DAY, { record: true });
    const old = cacheFor(path.join(trees, "old"), 20 * DAY);
    const r = sweepIfDue(home, NOW)!;
    expect(r.removes).toBe(false);
    expect(r.folders.map((f) => f.reason).sort()).toEqual(["checkout gone", "unused"]);
    expect(fs.existsSync(gone) && fs.existsSync(old)).toBe(true);
    const log = fs.readFileSync(path.join(home, SWEEP_LOG), "utf-8").trim().split("\n");
    expect(log.filter((l) => / would remove [0-9a-f]{12}-(gone|old) \((checkout gone|unused), [\d.]+ MB\)$/.test(l))).toHaveLength(2);
    expect(log.at(-1)).toMatch(/would remove 2 folders, [\d.]+ MB, kept 0; nothing removed: removal is off in this version$/);
  });

  test("a reserved machine, or one whose reservation is unknown, removes nothing even when removal is on", () => {
    for (const [machine, why] of [
      [machineMayRemove({ known: true, reservedFor: "records, until further notice", readAt: 1 }), /reserved \(records/],
      [machineMayRemove({ known: true, reservedFor: "recovery", readAt: 1 }), /reserved \(recovery\)/],
      [machineMayRemove({ known: false }), /unknown/],
    ] as const) {
      const dir = cacheFor(path.join(trees, "gone"), 20 * DAY);
      const r = sweepTypecheckCache({ home, now: NOW, alive: () => false, remove: true, machine: () => machine });
      expect(machine.may).toBe(false);
      expect(r.removes).toBe(false);
      expect(r.why).toMatch(why);
      expect(r.folders).toHaveLength(1);
      expect(fs.existsSync(dir)).toBe(true);
    }
    expect(machineMayRemove({ known: true, reservedFor: null, readAt: 1 })).toEqual({ may: true });
  });

  test("the source holds removal off, with no way to turn it on but an edit", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "checkSweep.ts"), "utf-8");
    expect(src).toMatch(/^const REMOVE = false;$/m);
    expect(src).not.toMatch(/process\.env/);
    expect(src).toMatch(/return sweepTypecheckCache\(\{ home, now \}\);/);
  });
});
