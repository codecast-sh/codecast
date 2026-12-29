/**
 * `cast check` as flow-check.sh runs it (workspace/verify.test.ts): the real command body, on a pretend 7.6 GB Linux
 * machine that cannot hold cli, whose watcher answers web with STAND_IN_WEB_ERRORS errors. Its one host is too small on
 * the first ask (memory total STAND_IN_HOST_GB) and has room for a clean cli from the second. With
 * STAND_IN_HOST_S it has room at once, and its run takes that many seconds unless it is stopped. With STAND_IN_PHANTOM web's errors all name
 * what exists on disk, and are gone from the second ask. The tree is its own, one that runs tsc watchers, whatever
 * checker the repository's check.toml names.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { HostInfoWire } from "../run/hostRunner.js";
import { repoRoot } from "../check.js";
import { repoOf } from "../checkCapacity.js";
import { runCheckCommand } from "../checkCommand.js";
import { machineMemoryProbe, recordPeak } from "../watcherMemory.js";

const GB = 2 ** 30;
const args = process.argv.slice(2);
if (args.includes("--help")) { console.log("  --elsewhere"); process.exit(0); }
if (args[0] !== "check") process.exit(0);
const log = process.env.STAND_IN_LOG!;
fs.appendFileSync(log, `${args.join(" ")}\n`);
const slowS = Number(process.env.STAND_IN_HOST_S ?? 0);
const firstAsk = fs.readFileSync(log, "utf-8").trim().split("\n").length === 1;
const first = !slowS && firstAsk;
const phantom = !!process.env.STAND_IN_PHANTOM;

Object.assign(machineMemoryProbe, { platform: "linux", totalBytes: () => 7.6 * GB, read: () => ({ availableBytes: 6.7 * GB, swapUsedBytes: 0, swapTotalBytes: 0 }) });
const tree = path.join(path.dirname(log), "tree");
fs.mkdirSync(path.join(tree, ".codecast"), { recursive: true });
fs.writeFileSync(path.join(tree, ".codecast/check.toml"), '[projects]\ncli = "cli/tsconfig.json"\nweb = "web/tsconfig.json"\n');
process.chdir(tree);
const repo = repoOf(repoRoot());
for (const [project, gb] of [["cli", 6.1], ["web", 0.5]] as const) for (const at of [1, 2, 3]) recordPeak(repo, project, { at, bytes: gb * GB, outcome: "clean", root: repo });

const total = first ? Number(process.env.STAND_IN_HOST_GB) : 64;
const info: HostInfoWire = { host: "h", cpus: 4, memAvailGb: first ? 1 : 60, memTotalGb: total, diskFreeGb: 80, load1: 0, active: 0, queued: 0, slots: 2 };
const named = args.slice(1).filter((a) => !a.startsWith("--"));
await runCheckCommand(named.length ? named : ["cli", "web"], { elsewhere: true }, {
  ask: async (target) => {
    // A slow host is already checking cli when web turns out red.
    if (slowS) await Bun.sleep(400);
    const errors = phantom && !firstAsk ? 0 : Number(process.env.STAND_IN_WEB_ERRORS);
    return { project: target.name, errors, phantom: phantom ? errors : 0, phantomExamples: [], diagnostics: errors ? "web/a.ts(1,1): error TS1: no" : "", passAgeMs: 0, started: false, firstPass: false } as never;
  },
  hosts: (_root, note, signal) => ({
    signal,
    refusal: () => null,
    // The host answers after the watcher here: the order in which a red project was lost.
    hosts: async () => { await Bun.sleep(100); return [{ id: "i-a", info }]; },
    adopt: async () => ({ why: "none", noOther: true }),
    run: () => new Promise((resolve) => {
      const t = setTimeout(() => resolve({ code: 0 }), slowS * 1000);
      signal?.addEventListener("abort", () => { clearTimeout(t); resolve({ code: 130 }); });
    }),
    retire: async () => {}, note,
  }),
});
