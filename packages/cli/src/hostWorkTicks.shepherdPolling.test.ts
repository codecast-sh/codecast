// A machine that did not turn `shepherd_polling` on loads nothing and sends nothing for it.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let loaded = 0;
let ticked = 0;
mock.module("./watchedPrPoll.js", () => {
  loaded++;
  return { watchedPrTick: async () => { ticked++; } };
});

const { startHostWorkTicks } = await import("./hostWorkTicks.js");

let dir: string;
let before: string | undefined;
let timers: Array<{ ms: number; run: () => void }>;
const realSetInterval = globalThis.setInterval;

beforeEach(() => {
  loaded = 0;
  ticked = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-ticks-"));
  before = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
  timers = [];
  (globalThis as any).setInterval = (run: () => void, ms: number) => { timers.push({ ms, run }); return 0; };
  startHostWorkTicks({ siteUrl: () => null, token: () => null, deviceId: () => "d", log() {}, logError() {} });
});
afterEach(() => {
  globalThis.setInterval = realSetInterval;
  if (before === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = before;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function fireAll() {
  for (const t of timers) t.run();
  await new Promise((r) => setTimeout(r, 20));
}

describe("the watched pull request tick", () => {
  test("with the setting off (the default) the module is never loaded", async () => {
    await fireAll();
    expect(loaded).toBe(0);
    expect(ticked).toBe(0);
  });

  test("with the setting on it loads and ticks", async () => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shepherd_polling: true }));
    await fireAll();
    expect(loaded).toBe(1);
    expect(ticked).toBe(1);
  });

  test("with the setting turned off again it stops", async () => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shepherd_polling: false }));
    await fireAll();
    expect(ticked).toBe(0);
  });
});
