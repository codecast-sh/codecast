import { afterAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireFileLock, acquireFileSlot, listFileSlots, SLOT_RANK, type SlotRank } from "./lockFile.js";
import { processStartOf, psStart } from "./processStart.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slots-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

test("a slot cap admits that many holders and queues the next until one frees", async () => {
  const a = await acquireFileSlot(dir, 2);
  const b = await acquireFileSlot(dir, 2);
  let waited = false;
  let third: (() => void) | null = null;
  const pending = acquireFileSlot(dir, 2, { onWait: () => { waited = true; } }).then((r) => { third = r; });
  await Bun.sleep(300);
  expect(waited).toBe(true);
  expect(third).toBeNull();
  a();
  await pending;
  expect(third).not.toBeNull();
  b();
  third!();
});

test("a slot whose holder died is free again", async () => {
  fs.writeFileSync(path.join(dir, "slot-0.lock"), JSON.stringify({ pid: 999_999, at: Date.now() }));
  const r = await acquireFileSlot(dir, 1, { waitMs: 2_000 });
  r();
});

test("a full cap with a deadline says so", async () => {
  const held = await acquireFileSlot(dir, 1);
  await expect(acquireFileSlot(dir, 1, { waitMs: 100, describe: "test slots" })).rejects.toThrow("all 1 test slots are taken");
  held();
});

test("a listing names what holds each slot and what waits, and forgets a waiter once it starts", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "slots-list-"));
  const held = await acquireFileSlot(d, 1, { what: "cast spawn --cloud a" });
  const pending = acquireFileSlot(d, 1, { what: "cast spawn --cloud b" });
  await Bun.sleep(300);
  const before = listFileSlots(d);
  expect(before.holding.map((e) => e.what)).toEqual(["cast spawn --cloud a"]);
  expect(before.waiting.map((e) => e.what)).toEqual(["cast spawn --cloud b"]);
  held();
  const second = await pending;
  const after = listFileSlots(d);
  expect(after.holding.map((e) => e.what)).toEqual(["cast spawn --cloud b"]);
  expect(after.waiting).toEqual([]);
  second();
  fs.rmSync(d, { recursive: true, force: true });
});

// A holder in another process: takes a place in `dir`, notes it, holds it for `holdMs` (forever when negative), then gives it back.
const holderScript = path.join(dir, "holder.ts");
fs.writeFileSync(holderScript, `
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireFileSlot } from ${JSON.stringify(path.resolve(import.meta.dir, "lockFile.ts"))};
const [slotDir, cap, tag, log, holdMs] = process.argv.slice(2);
const release = await acquireFileSlot(slotDir, Number(cap), { pollMs: 25, what: tag, onWait: () => console.log("waiting " + tag) });
const holding = log + ".holding";
fs.mkdirSync(holding, { recursive: true });
fs.writeFileSync(path.join(holding, tag), "");
fs.appendFileSync(log, "start " + tag + " " + fs.readdirSync(holding).length + "\\n");
if (Number(holdMs) < 0) await new Promise(() => {});
await Bun.sleep(Number(holdMs));
fs.rmSync(path.join(holding, tag));
release();
`);
const holder = (slotDir: string, cap: number, tag: string, log: string, holdMs: number) =>
  Bun.spawn(["bun", holderScript, slotDir, String(cap), tag, log, String(holdMs)], { stdout: "pipe", stderr: "inherit" });
const starts = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").trim().split("\n").filter(Boolean).map((l) => l.split(" ")) : []);

test("across processes the cap holds: six holders of a 2-place slot never run more than two at once", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "slots-procs-"));
  const log = path.join(d, "log");
  const procs = Array.from({ length: 6 }, (_, i) => holder(path.join(d, "slot"), 2, `h${i}`, log, 300));
  expect(await Promise.all(procs.map((p) => p.exited))).toEqual([0, 0, 0, 0, 0, 0]);
  const seen = starts(log);
  expect(seen.length).toBe(6);
  expect(Math.max(...seen.map((s) => Number(s[2])))).toBe(2);
  fs.rmSync(d, { recursive: true, force: true });
}, 60_000);

test("a holder killed with SIGKILL leaves its place to the next taker", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "slots-dead-"));
  const log = path.join(d, "log");
  const p = holder(path.join(d, "slot"), 1, "dead", log, -1);
  await pollUntil(() => starts(log).length === 1, "the holder to take its place", { ms: 20_000 });
  p.kill("SIGKILL");
  await p.exited;
  expect(listFileSlots(path.join(d, "slot")).holding).toEqual([]);
  const release = await acquireFileSlot(path.join(d, "slot"), 1, { waitMs: 3_000, pollMs: 25 });
  release();
  fs.rmSync(d, { recursive: true, force: true });
}, 60_000);

test("waiters start in the order they came, and each says once that it waits", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "slots-order-"));
  const slotDir = path.join(d, "slot");
  const log = path.join(d, "log");
  const held = await acquireFileSlot(slotDir, 1, { what: "first" });
  const procs = [];
  for (const tag of ["w0", "w1", "w2", "w3"]) {
    procs.push(holder(slotDir, 1, tag, log, 50));
    const n = procs.length;
    await pollUntil(() => listFileSlots(slotDir).waiting.length === n, `${tag} to queue`, { ms: 20_000 });
  }
  held();
  expect(await Promise.all(procs.map((p) => p.exited))).toEqual([0, 0, 0, 0]);
  expect(starts(log).map((s) => s[1])).toEqual(["w0", "w1", "w2", "w3"]);
  const outs = await Promise.all(procs.map((p) => new Response(p.stdout).text()));
  expect(outs.map((o) => o.trim())).toEqual(["waiting w0", "waiting w1", "waiting w2", "waiting w3"]);
  fs.rmSync(d, { recursive: true, force: true });
}, 60_000);

test("a newcomer queues behind a waiter even when a place frees as it arrives", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "slots-newcomer-"));
  const held = await acquireFileSlot(d, 1);
  let firstHas = false;
  const first = acquireFileSlot(d, 1, { pollMs: 400 }).then((r) => { firstHas = true; return r; });
  await pollUntil(() => listFileSlots(d).waiting.length === 1, "the first waiter to queue");
  held();
  // The waiter polls slowly, so the place is free when the newcomer arrives; the newcomer still waits its turn.
  let secondHas = false;
  const second = acquireFileSlot(d, 1, { pollMs: 25 }).then((r) => { secondHas = true; return r; });
  await Bun.sleep(200);
  expect(secondHas).toBe(false);
  const r1 = await first;
  expect(firstHas).toBe(true);
  expect(secondHas).toBe(false);
  r1();
  (await second)();
  fs.rmSync(d, { recursive: true, force: true });
}, 30_000);

test("a ticket left by a waiter that died is not ahead even when its pid now belongs to another process", async () => {
  // A waiter died and the OS gave its pid to an unrelated process: the pid answers as alive, but nothing refreshes
  // the ticket, so it must not hold the queue (the materialize queue stood for hours behind one on 2026-12-16).
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "slots-ghost-"));
  fs.mkdirSync(path.join(d, "waiting"), { recursive: true });
  const ghost = path.join(d, "waiting", `${process.ppid}-ghost.json`);
  const long = Date.now() - 3 * 60 * 60_000;
  fs.writeFileSync(ghost, JSON.stringify({ pid: process.ppid, at: long, arrived: long, what: "worktree gone" }));
  fs.utimesSync(ghost, new Date(long), new Date(long));
  expect(listFileSlots(d).waiting).toEqual([]);
  const release = await acquireFileSlot(d, 2, { room: () => 1, waitMs: 3_000 });
  release();
  fs.rmSync(d, { recursive: true, force: true });
});

test("a holder that took its place but has not yet removed its ticket counts once, as a holder", async () => {
  // Between a waiter's lock and its ticket's removal it read as a holder and as a waiter ahead, so a racer for the
  // place left free waited a poll for nothing (stationSlot.test.ts: two of three contenders said they waited).
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "slots-window-"));
  fs.mkdirSync(path.join(d, "waiting"), { recursive: true });
  const name = `${process.pid}-holder.json`;
  const arrived = performance.timeOrigin + performance.now() - 1_000;
  fs.writeFileSync(path.join(d, "waiting", name), JSON.stringify({ pid: process.pid, at: Date.now() - 1_000, arrived }));
  const held = await acquireFileLock(path.join(d, "slot-0.lock"), { waitMs: 0, staleMs: Number.POSITIVE_INFINITY, ticket: name });
  let waited = false;
  const release = await acquireFileSlot(d, 2, { waitMs: 0, onWait: () => { waited = true; } });
  expect(waited).toBe(false);
  release();
  held();
  fs.rmSync(d, { recursive: true, force: true });
});

test("a waiter that takes its place between a racer's look at the queue and at the holders still counts once", async () => {
  // A, then C, then the racer B, for 2 places. A takes one while B reads: counted neither as a holder nor as a waiter
  // ahead, it left B a place that is C's, and B started before C.
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "slots-between-"));
  fs.mkdirSync(path.join(d, "waiting"), { recursive: true });
  const ticket = (name: string, agoMs: number) => {
    const arrived = performance.timeOrigin + performance.now() - agoMs;
    fs.writeFileSync(path.join(d, "waiting", name), JSON.stringify({ pid: process.pid, at: Date.now() - agoMs, arrived }));
    return name;
  };
  const a = ticket(`${process.pid}-a.json`, 2_000);
  ticket(`${process.pid}-c.json`, 1_000);
  const readdir = fs.readdirSync;
  let heldA: Promise<() => void> | null = null;
  // Whichever B reads first, A takes its place and removes its ticket before the second read, as a winner does
  // (acquireFileLock writes the lock before its first await). A ticket left behind would count A on either order.
  const spy = spyOn(fs, "readdirSync").mockImplementation(((dir: fs.PathLike, ...rest: unknown[]) => {
    const out = (readdir as (...args: unknown[]) => unknown)(dir, ...rest);
    if (!heldA && String(dir).startsWith(d)) {
      heldA = acquireFileLock(path.join(d, "slot-0.lock"), { waitMs: 0, staleMs: Number.POSITIVE_INFINITY, ticket: a });
      fs.rmSync(path.join(d, "waiting", a));
    }
    return out;
  }) as typeof fs.readdirSync);
  try {
    await expect(acquireFileSlot(d, 2, { waitMs: 0, pollMs: 10 })).rejects.toThrow("all 2 slots are taken");
  } finally {
    spy.mockRestore();
    (await heldA!)();
    fs.rmSync(d, { recursive: true, force: true });
  }
});

/** A fresh slot directory, and its removal. */
const slotDirOf = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `slots-${name}-`));

test("a place whose pid now belongs to another process is free, and one with no start to compare is kept", async () => {
  const d = slotDirOf("reused");
  const lock = path.join(d, "slot-0.lock");
  // This process is alive under the pid, but started at another time than the holder that stamped the lock.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), what: "dead runner", started: "another start" }));
  expect(listFileSlots(d).holding).toEqual([]);
  (await acquireFileSlot(d, 1, { waitMs: 2_000, pollMs: 25 }))();
  // The same process, and a holder from a cast that stamped no start: both keep their place.
  for (const started of [processStartOf(process.pid)!, undefined]) {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), what: "alive", started }));
    expect(listFileSlots(d).holding.map((h) => h.what)).toEqual(["alive"]);
    await expect(acquireFileSlot(d, 1, { waitMs: 100, pollMs: 25 })).rejects.toThrow("are taken");
  }
  fs.rmSync(d, { recursive: true, force: true });
});

test("ps names one start for a process whatever the reader's time zone and language", () => {
  const read = (TZ: string, LC_ALL: string) => Date.parse(`${psStart(process.pid, { ...process.env, TZ, LC_ALL })} UTC`);
  const tokyo = read("Asia/Tokyo", "C");
  // Linux's ps reckons the start from the uptime and may be a second off between two reads; the zones are 14 hours apart.
  expect(Math.abs(tokyo - read("America/New_York", "de_DE.UTF-8"))).toBeLessThan(5_000);
  expect(Math.abs(tokyo - (Date.now() - process.uptime() * 1000))).toBeLessThan(60_000);
});

test("a holder stamps when it started", async () => {
  const d = slotDirOf("stamp");
  const release = await acquireFileSlot(d, 1);
  expect(JSON.parse(fs.readFileSync(path.join(d, "slot-0.lock"), "utf-8")).started).toBe(processStartOf(process.pid));
  release();
  fs.rmSync(d, { recursive: true, force: true });
});

test("a higher rank starts first, and a waiter moved up while it waits passes those ahead of it", async () => {
  const d = slotDirOf("rank");
  const order: string[] = [];
  const ahead: Record<string, number> = {};
  const held = await acquireFileSlot(d, 1);
  const wait = async (tag: string, rank: () => SlotRank) => {
    const n = listFileSlots(d).waiting.length;
    const got = acquireFileSlot(d, 1, { what: tag, pollMs: 20, rank, onAhead: (a) => { ahead[tag] = a; } }).then((r) => { order.push(tag); r(); });
    await pollUntil(() => listFileSlots(d).waiting.length === n + 1, `${tag} to queue`, { ms: 10_000 });
    return { got }; // wrapped: a promise returned bare would be waited for here
  };
  let moved: SlotRank = SLOT_RANK.usual;
  const all = [await wait("one", () => SLOT_RANK.usual), await wait("late", () => moved), await wait("returning", () => SLOT_RANK.ahead)];
  await pollUntil(() => ahead.one === 1 && ahead.late === 2 && ahead.returning === 0, "each to know its place", { ms: 10_000 });
  moved = SLOT_RANK.first;
  await pollUntil(() => ahead.one === 2 && ahead.late === 0 && ahead.returning === 1, "the moved one to lead", { ms: 10_000 });
  held();
  await Promise.all(all.map((w) => w.got));
  expect(order).toEqual(["late", "returning", "one"]);
  expect(fs.readdirSync(path.join(d, "waiting"))).toEqual([]);
  fs.rmSync(d, { recursive: true, force: true });
});

test("a cap raised while a caller waits lets it in", async () => {
  const d = slotDirOf("cap");
  let cap = 0;
  let waited = false;
  const got = acquireFileSlot(d, () => cap, { pollMs: 20, onWait: () => { waited = true; } });
  await pollUntil(() => waited, "the caller to wait", { ms: 10_000 });
  cap = 1;
  (await got)();
  fs.rmSync(d, { recursive: true, force: true });
});
