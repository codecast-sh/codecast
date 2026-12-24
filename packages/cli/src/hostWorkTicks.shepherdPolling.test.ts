// A machine that did not turn `shepherd_polling` on sends nothing for it, and does not even import the poller.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { startHostWorkTicks } from "./hostWorkTicks.js";
import { resetPoll } from "./watchedPrPoll.js";

let dir: string;
let before: string | undefined;
let timers: Array<() => void>;
let requests: string[];
const realSetInterval = globalThis.setInterval;
const realFetch = globalThis.fetch;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "host-ticks-"));
  before = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
  timers = [];
  requests = [];
  resetPoll();
  (globalThis as any).setInterval = (run: () => void) => { timers.push(run); return 0; };
  (globalThis as any).fetch = async (url: string) => { requests.push(String(url)); return new Response(JSON.stringify({ results: [], watch: [] }), { status: 200 }); };
  startHostWorkTicks({ siteUrl: () => "https://codecast.example", token: () => "cli-token-for-tests", deviceId: () => "d", log() {}, logError() {} });
});
afterEach(() => {
  globalThis.setInterval = realSetInterval;
  globalThis.fetch = realFetch;
  if (before === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = before;
  fs.rmSync(dir, { recursive: true, force: true });
});

const fire = async () => { for (const run of timers) run(); await new Promise((r) => setTimeout(r, 50)); };
const watchRequests = () => requests.filter((u) => u.endsWith("/cli/pr/watch"));

describe("the watched pull request tick", () => {
  test("with the setting off (the default) it sends nothing", async () => {
    await fire();
    expect(watchRequests()).toHaveLength(0);
  });

  test("with the setting on it asks codecast what to look at", async () => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shepherd_polling: true }));
    await fire();
    expect(watchRequests()).toHaveLength(1);
  });

  test("turned off again, it stops", async () => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shepherd_polling: true }));
    await fire();
    expect(watchRequests()).toHaveLength(1);
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ shepherd_polling: false }));
    // The poller would ask at once if it were called: it holds no list.
    resetPoll();
    await fire();
    expect(watchRequests()).toHaveLength(1);
  });

  test("the setting is read before the poller is imported", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "hostWorkTicks.ts"), "utf8");
    const block = source.slice(source.indexOf('"watched pull requests"'));
    expect(block.indexOf("shepherd_polling")).toBeGreaterThan(-1);
    expect(block.indexOf("shepherd_polling")).toBeLessThan(block.indexOf('import("./watchedPrPoll.js")'));
  });
});
