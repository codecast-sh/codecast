// "A typecheck already running finishes" (ct-116989), through the real station, scripts/flow-check.sh and `cast check`:
// a pass that outlived its ask's wait compiles on for the next ask, so the check is not only queued, whatever else of it
// is. The compiler is a stand-in: a live process whose watch state stands mid-pass.
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
import { executeCommand } from "./commandStation";
import type { WorkflowNode } from "./types";

isolateCodecastDirEachTest();
const SRC = path.resolve(import.meta.dir, "..");
const REPO = path.resolve(SRC, "../../..");
let dir = "";
let origLog: typeof console.log;
const PATH = process.env.PATH;
beforeEach(() => {
  origLog = console.log;
  console.log = () => {};
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "queued-running-"));
  fs.writeFileSync(path.join(dir, "cast"), `#!/usr/bin/env bash\nexec "${process.execPath}" "${path.join(dir, "cast.ts")}" "$@"\n`, { mode: 0o755 });
  // Each ask's projects behave as its list says; an ask past the list finds every project clean.
  fs.writeFileSync(path.join(dir, "cast.ts"), `
    import * as fs from "node:fs";
    const args = process.argv.slice(2);
    if (args.includes("--help")) { console.log("  --elsewhere"); process.exit(0); }
    if (args[0] !== "check") process.exit(0);
    const { repoRoot, watchDir, writeWatchState } = await import(${JSON.stringify(path.join(SRC, "check.ts"))});
    const { CheckFailure } = await import(${JSON.stringify(path.join(SRC, "checkOutcome.ts"))});
    const { queueMark } = await import(${JSON.stringify(path.join(SRC, "stationQueue.ts"))});
    const { hostWords } = await import(${JSON.stringify(path.join(SRC, "checkElsewhere.ts"))});
    const { runCheckCommand } = await import(${JSON.stringify(path.join(SRC, "checkCommand.ts"))});
    const { machineMemoryProbe } = await import(${JSON.stringify(path.join(SRC, "watcherMemory.ts"))});
    Object.assign(machineMemoryProbe, { platform: "linux", totalBytes: () => 64 * 2 ** 30, read: () => ({ availableBytes: 60 * 2 ** 30, swapUsedBytes: 0, swapTotalBytes: 0 }) });
    const log = ${JSON.stringify(path.join(dir, "asks"))};
    fs.appendFileSync(log, args.join(" ") + "\\n");
    const n = fs.readFileSync(log, "utf-8").trim().split("\\n").length;
    const does = JSON.parse(process.env.STAND_IN!)[n - 1] ?? {};
    const named = args.slice(1).filter((a) => !a.startsWith("--"));
    await runCheckCommand(named.length ? named : ["cli", "web"], { elsewhere: true }, {
      ask: async (target) => {
        const state = (inProgress) => writeWatchState(watchDir(repoRoot(), target.name), { pid: ${process.pid}, project: target.name, tsconfig: target.tsconfig, root: repoRoot(), startedAt: 1, inProgress, askedAt: Date.now() });
        if (does[target.name] === "compiles") { state(true); throw new CheckFailure("still running", "wait-elapsed"); }
        if (does[target.name] === "killed") { process.kill(process.pid, "SIGKILL"); await Bun.sleep(10_000); }
        if (does[target.name] === "refused") throw new CheckFailure("no room", "busy");
        if (does[target.name] === "queues" || does[target.name] === "queues, then clean") {
          const leave = queueMark.wait();
          await Bun.sleep(3_500);
          leave();
          if (does[target.name] === "queues") throw new CheckFailure("still queued", "busy");
        }
        state(false);
        return { project: target.name, errors: 0, phantom: 0, phantomExamples: [], diagnostics: "", passAgeMs: 0, started: false, firstPass: false };
      },
      hosts: (_root, note, signal) => ({
        signal, note, refusal: () => null, adopt: async () => ({ why: "none", noOther: true }), retire: async () => {},
        hosts: async () => does.host ? [{ id: "i-a", info: { host: "h", cpus: 4, memAvailGb: 60, memTotalGb: 64, diskFreeGb: 80, load1: 0, active: 0, queued: 0, slots: 2 } }] : [],
        run: async () => {
          if (does.host === "killed") { process.kill(process.pid, "SIGKILL"); await Bun.sleep(10_000); }
          const heard = hostWords((text) => process.stderr.write(text));
          if (does.says) heard.hear(does.says);
          return { code: does.host, ...heard.end() };
        },
      }),
    });
  `);
  process.env.PATH = `${dir}:${PATH}`;
});
afterEach(() => {
  process.env.PATH = PATH;
  delete process.env.STAND_IN;
  console.log = origLog;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The change flow's Check once the review has asked for changes, `asks` saying what each ask finds. */
async function check(asks: Array<Record<string, string | number>>, queued = `"$CAST_STATION_QUEUED"`) {
  process.env.STAND_IN = JSON.stringify(asks);
  const ctx: Record<string, string> = {};
  const node = { id: "check", label: "Check", type: "command", timeout: 100, script: `FLOW_CHECK_PAUSE_S=3 FLOW_CHECK_QUEUED=${queued} NODE_OPTIONS= bash ${path.join(REPO, "scripts/flow-check.sh")}` } as WorkflowNode;
  const outcome = await executeCommand(node, ctx, REPO, { unwanted: Promise.resolve(), graceMs: 500 });
  return { outcome, output: ctx["check.output"]!, asks: fs.readFileSync(path.join(dir, "asks"), "utf-8").trim().split("\n").length };
}

test("a pass that outlived its ask compiles on between asks: the check finishes", async () => {
  expect(await check([{ cli: "compiles" }])).toMatchObject({ outcome: "success", asks: 2 });
}, 120_000);

test("a project queued behind another's running pass, in one ask: the check finishes", async () => {
  expect(await check([{ cli: "compiles", web: "queues" }])).toMatchObject({ outcome: "success", asks: 2 });
}, 120_000);

test("a pass a host was left compiling: the check finishes, though the next ask queues here first", async () => {
  expect(await check([{ cli: "refused", host: 124 }, { cli: "queues, then clean" }])).toMatchObject({ outcome: "success" });
}, 120_000);

test("a pass a host was left compiling is remembered through an ask that finds no host with room: the check finishes", async () => {
  expect(await check([{ cli: "refused", host: 124 }, { cli: "refused" }, { cli: "queues, then clean" }])).toMatchObject({ outcome: "success", asks: 3 });
}, 120_000);

test("a host left compiling one of its projects is remembered whatever it exited with", async () => {
  for (const host of [2, 70, 75]) {
    fs.rmSync(path.join(dir, "asks"), { force: true });
    const says = "cast: unjudged: cli web\ncast: still running: cli\n";
    expect([host, await check([{ cli: "refused", web: "refused", host, says }, { cli: "refused", web: "refused" }])]).toMatchObject([host, { outcome: "success", asks: 3 }]);
  }
}, 240_000);

test("an ask killed while a host compiles is remembered through an ask that finds no host", async () => {
  expect(await check([{ cli: "refused", host: "killed" }, { cli: "refused" }])).toMatchObject({ outcome: "success", asks: 3 });
}, 120_000);

test("an ask killed before it could say what runs puts no mark up; the next one, only queued, is stopped", async () => {
  expect(await check([{ cli: "killed" }])).toMatchObject({ outcome: "success", asks: 2 });
  fs.rmSync(path.join(dir, "asks"));
  expect(await check([{ cli: "killed" }, { cli: "refused" }])).toMatchObject({ outcome: "failure", asks: 2 });
}, 240_000);

test("only queued: it is stopped, and says which projects had passed", async () => {
  const r = await check([{ web: "queues" }]);
  expect(r).toMatchObject({ outcome: "failure", asks: 1 });
  expect(r.output).toStartWith("The typecheck did not finish: cli passed, and the rest was still queued when the review asked for changes, so it was stopped.");
}, 120_000);

test("a mark that cannot be written stops nothing: the check waits for its answer", async () => {
  expect(await check([{ cli: "refused" }], `${path.join(dir, "gone", "mark")}`)).toMatchObject({ outcome: "success", asks: 2 });
}, 120_000);
