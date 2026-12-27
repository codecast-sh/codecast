/**
 * While a host is held, or its never-touch list cannot be read, codecast deletes none of its records; with no hold every
 * clean-up does what it always did. Each case runs the real clean-up over a folder of its own under a state directory of
 * its own. recordHold.guard.test.ts keeps the list of deletions whole.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDir, type IsolatedCodecastDir } from "../test-helpers/codecastDir.js";
import { ownTempFolder } from "../test-helpers/ownTempFolder.js";
import { reapWhenGone, sweepStaleHomes } from "../ciRun/executor.js";
import { cleanupDeadHost } from "../claudeSdk/client.js";
import { sdkHostPaths } from "../claudeSdk/paths.js";
import { SCREENSHOT_TTL_MS, sweepScreenshots } from "../computer/screenshotFile.js";
import { indexHookClaims, sweepStatusLineStamps } from "../daemon.js";
import { rotateLog } from "../logRotation.js";
import { dropRecord, listRecords, pruneRecords, recordFile, saveRecord, type RunRecord } from "../run/records.js";
import { appendStatusSpool, listStatusSpools, SPOOL_MAX_BYTES, SPOOL_TTL_MS, statusSpoolPath, sweepStatusSpools } from "../statusSpool.js";
import { STATUSLINE_STAMP_DIR } from "../statuslineHook.js";
import { describeRoom, keptRoom, LOW_ROOM_BYTES, reportHeldRoom } from "./heldRoom.js";
import { dropRecordFile, dropRecordFileAsync, keptDir, mayDelete, numberLog } from "./recordHold.js";
import { treePolicyFile } from "./treePolicy.js";

ownTempFolder();

let state: IsolatedCodecastDir;
let dir: string;
let runDirBefore: string | undefined;
beforeEach(() => {
  state = isolateCodecastDir();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "record-hold-"));
  runDirBefore = process.env.CAST_RUN_LOCAL_DIR;
  process.env.CAST_RUN_LOCAL_DIR = path.join(dir, "run");
});
afterEach(() => {
  if (runDirBefore === undefined) delete process.env.CAST_RUN_LOCAL_DIR;
  else process.env.CAST_RUN_LOCAL_DIR = runDirBefore;
  fs.rmSync(dir, { recursive: true, force: true });
  state.restore();
});

const NOTHING = JSON.stringify({ archive: { on: false, idle_days: 3 }, hold: { host: false, paths: [] } });
const setList = (text: string | null) => (text === null ? fs.rmSync(treePolicyFile(), { force: true }) : fs.writeFileSync(treePolicyFile(), text));
const HELD: Array<[string, string]> = [["a held host", JSON.stringify({ hold: { host: "records are being kept" } })], ["an unreadable list", "{ not json"]];
const FREE: Array<[string, string | null]> = [["no list", null], ["a list that holds nothing", NOTHING]];

const old = (file: string, ageMs: number) => { const t = new Date(Date.now() - ageMs); fs.utimesSync(file, t, t); };
const put = (name: string, text = "x", ageMs = 0) => { const f = path.join(dir, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); if (ageMs) old(f, ageMs); return f; };
const aside = (kind: string) => { try { return fs.readdirSync(keptDir(kind)).sort(); } catch { return []; } };
const DAY = 86_400_000;

describe.each(HELD)("%s", (_name, list) => {
  beforeEach(() => setList(list));

  test("may delete nothing", () => {
    expect(mayDelete(dir)).toBe(false);
  });

  test("every rotated log keeps a number of its own", () => {
    const log = put("daemon.log", "first");
    put("daemon.log.1", "earlier");
    expect(rotateLog(log, 1)).toBe(true);
    fs.writeFileSync(log, "second");
    expect(rotateLog(log, 1)).toBe(true);
    expect([1, 2, 3].map((n) => fs.readFileSync(`${log}.${n}`, "utf-8"))).toEqual(["earlier", "first", "second"]);
    expect(fs.existsSync(log)).toBe(false);
  });

  test("a status file goes aside, so nothing reads it where it was, and twice keeps two", async () => {
    dropRecordFile(put("s1.json", "one"), "agent-status");
    await dropRecordFileAsync(put("s1.json", "two"), "agent-status");
    expect(fs.existsSync(path.join(dir, "s1.json"))).toBe(false);
    expect(aside("agent-status").map((n) => fs.readFileSync(path.join(keptDir("agent-status"), n), "utf-8")).sort()).toEqual(["one", "two"]);
  });

  test("a status spool past its time or its size is kept whole", async () => {
    await appendStatusSpool(dir, "old-1", { status: "idle", ts: 1 });
    old(statusSpoolPath(dir, "old-1"), SPOOL_TTL_MS + 60_000);
    const whole = `${JSON.stringify({ status: "thinking", ts: 1, message: "x".repeat(4096) })}\n`.repeat(Math.ceil(SPOOL_MAX_BYTES / 4096) + 8);
    fs.writeFileSync(statusSpoolPath(dir, "big-1"), whole);
    expect(await sweepStatusSpools(dir)).toEqual({ removed: ["old-1"], trimmed: ["big-1"] });
    expect((await listStatusSpools(dir)).map((s) => s.sessionId)).toEqual(["big-1"]);
    expect(fs.statSync(statusSpoolPath(dir, "big-1")).size).toBeLessThanOrEqual(SPOOL_MAX_BYTES);
    const [big, gone] = aside("agent-status");
    expect(gone).toStartWith("old-1");
    expect(fs.readFileSync(path.join(keptDir("agent-status"), big!), "utf-8")).toBe(whole);
  });

  test("an old session registration goes aside and is no longer a claim", async () => {
    put("dead.json", JSON.stringify({ pid: 1, term: "iTerm", ts: 1 }), 8 * DAY);
    const { files, pruned } = await indexHookClaims(dir, new Map());
    expect([files.size, pruned, fs.existsSync(path.join(dir, "dead.json"))]).toEqual([0, 1, false]);
    expect(aside("session-registry")).toHaveLength(1);
  });

  test("a dead session host keeps its log, spec and state, and its socket and job file go", () => {
    const p = sdkHostPaths("sess-dead-0001", dir);
    for (const f of [p.state, p.spec, p.log, p.plist, p.socket]) fs.writeFileSync(f, "{}");
    cleanupDeadHost("sess-dead-0001", dir, true);
    expect([p.state, p.spec, p.log, p.plist, p.socket].map((f) => fs.existsSync(f))).toEqual([false, false, true, false, false]);
    expect(aside("claude-sdk")).toHaveLength(2);
  });

  test("run records, pictures and CI homes stay", async () => {
    const record = (id: string, createdAt: number) => saveRecord({ id, createdAt } as RunRecord);
    record("raaaaaa1", 1);
    record("raaaaaa2", 2);
    pruneRecords(1);
    expect(listRecords()).toHaveLength(2);
    dropRecord("raaaaaa1");
    expect([fs.existsSync(recordFile("raaaaaa1")), aside("run").length]).toEqual([false, 1]);

    const shot = put("pictures/a-screenshot.png", "x", 2 * SCREENSHOT_TTL_MS);
    sweepScreenshots(path.dirname(shot));
    expect(fs.existsSync(shot)).toBe(true);

    const home = path.join(dir, "castci-home-old");
    fs.mkdirSync(home);
    old(home, 7 * 3600_000);
    expect(sweepStaleHomes(dir)).toEqual([]);
    reapWhenGone(2 ** 30, home);
    await Bun.sleep(300);
    expect(fs.existsSync(home)).toBe(true);
  });
});

describe.each(FREE)("%s", (_name, list) => {
  beforeEach(() => setList(list));

  test("every clean-up deletes as it always did, and sets nothing aside", async () => {
    expect(mayDelete(dir)).toBe(true);
    const log = put("daemon.log", "newest");
    put("daemon.log.1", "earlier");
    expect(rotateLog(log, 1)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(["daemon.log.1"]);
    expect(fs.readFileSync(`${log}.1`, "utf-8")).toBe("newest");

    dropRecordFile(put("s1.json"), "agent-status");
    await dropRecordFileAsync(put("s2.json"), "agent-status");
    await expect(dropRecordFileAsync(path.join(dir, "s2.json"), "agent-status")).rejects.toThrow("ENOENT");
    const p = sdkHostPaths("sess-dead-0001", dir);
    for (const f of [p.state, p.spec, p.log, p.plist, p.socket]) fs.writeFileSync(f, "{}");
    cleanupDeadHost("sess-dead-0001", dir, true);
    saveRecord({ id: "raaaaaa1", createdAt: 1 } as RunRecord);
    saveRecord({ id: "raaaaaa2", createdAt: 2 } as RunRecord);
    pruneRecords(1);
    expect(listRecords().map((r) => r.id)).toEqual(["raaaaaa2"]);
    const shot = put("pictures/a-screenshot.png", "x", 2 * SCREENSHOT_TTL_MS);
    sweepScreenshots(path.dirname(shot));
    expect(fs.existsSync(shot)).toBe(false);
    expect(fs.readdirSync(dir).sort()).toEqual(["daemon.log.1", "pictures", "run"]);
    expect(fs.existsSync(keptDir())).toBe(false);
  });
});

test("a held path covers its own records and leaves the rest of the machine as it was", () => {
  setList(JSON.stringify({ hold: { paths: [path.join(dir, "kept")] } }));
  const [kept, free] = [put("kept/a.json"), put("free/a.json")];
  for (const f of [kept, free]) dropRecordFile(f, "agent-status");
  expect([kept, free].map((f) => fs.existsSync(f))).toEqual([false, false]);
  expect(aside("agent-status")).toHaveLength(1);
});

test("a record that cannot be set aside stays where it is", () => {
  setList(HELD[0]![1]);
  fs.writeFileSync(keptDir(), "a file where the folder should be");
  const f = put("s1.json", "one");
  dropRecordFile(f, "agent-status");
  expect(fs.readFileSync(f, "utf-8")).toBe("one");
});

test("status line stamps are kept while held and swept otherwise", async () => {
  const stamp = path.join(state.dir, STATUSLINE_STAMP_DIR, "s1");
  fs.mkdirSync(path.dirname(stamp));
  fs.writeFileSync(stamp, "");
  for (const [list, stays] of [[HELD[0]![1], true], [null, false]] as const) {
    setList(list);
    await sweepStatusLineStamps(Date.now() + 1000);
    expect(fs.existsSync(stamp)).toBe(stays);
  }
});

test("numberLog never replaces a copy, whatever numbers are taken", () => {
  const log = put("reaper.log", "now");
  for (const n of [1, 2, 4]) put(`reaper.log.${n}`, `copy ${n}`);
  expect(numberLog(log)).toBe(`${log}.3`);
  expect([1, 2, 3, 4].map((n) => fs.readFileSync(`${log}.${n}`, "utf-8"))).toEqual(["copy 1", "copy 2", "now", "copy 4"]);
});

describe("room", () => {
  test("the kept records are counted by kind", async () => {
    fs.writeFileSync(path.join(state.dir, "daemon.log.1"), "x".repeat(3 * 1024 * 1024));
    fs.mkdirSync(keptDir("agent-status"), { recursive: true });
    const rooms = await keptRoom();
    const logs = rooms.find((r) => r.what === "logs")!;
    expect(logs.bytes).toBeGreaterThanOrEqual(3 * 1024 * 1024);
    expect(rooms.find((r) => r.what === "cast run")!.bytes).toBe(0);
    const line = describeRoom([logs, { what: "pictures", bytes: null }, { what: "cast run", bytes: 0 }], 20 * 1024 ** 3);
    expect(line).toBe("kept besides worktrees: 3 MB (logs 3 MB, pictures not measured); 20.0 GB free");
  });

  test("short of room, a held machine says so once an hour; one not held, or with room, says nothing", async () => {
    const lines: string[] = [];
    const ask = (free: number, now: number) => reportHeldRoom((l) => lines.push(l), { free: () => free, now: () => now });
    expect(await ask(1, 0)).toBe(false);
    setList(HELD[0]![1]);
    expect(await ask(LOW_ROOM_BYTES, 0)).toBe(false);
    expect(await ask(LOW_ROOM_BYTES - 1, 0)).toBe(true);
    expect(await ask(1, 3_599_999)).toBe(false);
    setList(HELD[1]![1]);
    expect(await ask(1, 3_600_000)).toBe(true);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("records are being kept");
    expect(lines[0]).toContain("nothing is deleted");
  });
});
