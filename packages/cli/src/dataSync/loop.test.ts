import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { syncOnce } from "./engine.js";
import { FOLDER, fakeServer } from "./engine.testkit.js";
import { startDataSyncLoop, type DataSyncLoop } from "./loop.js";

let loop: DataSyncLoop | undefined;
const dirs: string[] = [];
afterEach(() => { loop?.stop(); loop = undefined; for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function start(firstTickMs: number) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "data-sync-loop-"));
  dirs.push(home);
  const stateDir = path.join(home, "state");
  fs.mkdirSync(stateDir);
  fs.mkdirSync(path.join(home, "shared"));
  fs.writeFileSync(path.join(stateDir, "state.json"), JSON.stringify({ cursor: 0, folders: { shared: { files: {} } } }));
  const passes: EventEmitter[] = [];
  loop = startDataSyncLoop({
    shouldRun: () => true, log: () => {}, deviceId: "here", firstTickMs, stateDir, home, minGapMs: 0,
    startPass: () => { const c = Object.assign(new EventEmitter(), { kill: () => true }); passes.push(c); return c as any; },
  });
  return { home, passes };
}
const until = async (ok: () => boolean) => { for (let i = 0; i < 400 && !ok(); i++) await Bun.sleep(25); };

test("another machine's change starts a pass at once; the first head and this machine's own do not", async () => {
  const { passes } = start(60_000);
  loop!.remoteHead({ seq: 1, device_id: "there" });
  loop!.remoteHead({ seq: 2, device_id: "here" });
  await Bun.sleep(500);
  expect(passes.length).toBe(0);
  loop!.remoteHead({ seq: 3, device_id: "there" });
  await until(() => passes.length === 1);
  expect(passes.length).toBe(1);
  // A change that lands during a pass is read by one more, not by a second pass beside it.
  loop!.remoteHead({ seq: 4, device_id: "there" });
  await Bun.sleep(400);
  expect(passes.length).toBe(1);
  passes[0]!.emit("close");
  await until(() => passes.length === 2);
  expect(passes.length).toBe(2);
}, 30_000);

test("a file written in a synced folder starts a pass", async () => {
  const { home, passes } = start(1);
  await until(() => passes.length === 1);
  passes[0]!.emit("close");
  await Bun.sleep(300);
  fs.writeFileSync(path.join(home, "shared", "a.txt"), "one");
  await until(() => passes.length === 2);
  expect(passes.length).toBe(2);
}, 30_000);

test("a file written on one machine reaches another in seconds, with the minute tick far off", async () => {
  const server = fakeServer();
  const loops = new Map<string, DataSyncLoop>();
  const machine = (id: string) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `data-sync-${id}-`));
    dirs.push(home);
    fs.mkdirSync(path.join(home, FOLDER), { recursive: true });
    const stateDir = path.join(home, "state");
    const inner = server.forDevice(id);
    // The commit moves the head, which the server's subscription tells every machine.
    const api = { ...inner, commit: async (c: Parameters<typeof inner.commit>[0]) => {
      const r = await inner.commit(c);
      for (const l of loops.values()) l.remoteHead({ seq: r.seqs.at(-1)!, device_id: id });
      return r;
    } };
    loops.set(id, startDataSyncLoop({
      shouldRun: () => true, log: () => {}, deviceId: id, firstTickMs: 1, stateDir, home, minGapMs: 0,
      startPass: () => {
        const c = Object.assign(new EventEmitter(), { kill: () => true });
        void syncOnce({ home, stateDir, api }).then(() => c.emit("close"), (e) => c.emit("error", e));
        return c as any;
      },
    }));
    return path.join(home, FOLDER, "a.txt");
  };
  const [a, b] = [machine("a"), machine("b")];
  try {
    await Bun.sleep(1_000);
    for (const l of loops.values()) l.remoteHead({ seq: -1, device_id: null });
    const began = Date.now();
    fs.writeFileSync(a, "one");
    await until(() => fs.existsSync(b));
    expect(fs.readFileSync(b, "utf8")).toBe("one");
    console.log(`reached the other machine in ${Date.now() - began} ms`);
  } finally { for (const l of loops.values()) l.stop(); }
}, 30_000);
