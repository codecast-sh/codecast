// What the daemon's health tick hands the host disk sweep, and when it runs; what the sweep removes is hostDiskSweep.test.ts.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readLiveSessions, sweepHostDiskIfDue } from "./hostSweepRun.js";

const rows = [
  { conversation_id: "live", project_path: "/w/app", cloud_checkout_path: "/w/app/.codecast/worktrees/a" },
  { conversation_id: "bare", project_path: null },
];
const conversationOf = () => ({ "agent-1": "live", "agent-2": "ended", "agent-3": "live" });

test("who is live is the folders the live sessions sit in and the agent sessions behind them", async () => {
  expect(await readLiveSessions({ liveSessions: async () => rows, conversationOf })).toEqual({
    inUsePaths: ["/w/app", "/w/app/.codecast/worktrees/a"], liveSessionIds: new Set(["agent-1", "agent-3"]),
  });
});

test("a due sweep runs once however often it is asked, and a roster that cannot be read is said, never thrown", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "host-sweep-run-"));
  fs.mkdirSync(path.join(home, "work"));
  const said: string[] = [];
  let reads = 0;
  const deps = {
    configDir: home, home, conversationOf, runTreesInUse: async () => new Set<string>(), log: (l: string) => said.push(l),
    liveSessions: async () => { reads++; throw new Error("offline"); },
  };
  await Promise.all([sweepHostDiskIfDue(deps), sweepHostDiskIfDue(deps)]);
  await sweepHostDiskIfDue(deps);
  expect(reads).toBe(1);
  expect(said).toEqual(["[DISK] sweep failed: offline"]);
});
