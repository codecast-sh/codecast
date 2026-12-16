import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SEND_RESTART_HOLD_MAX_MS, deploySendsRunning, restartWaitsForSends } from "./lineDeploySend";

// No install or restart under a deploy's running Send (lineDeploySend.ts): dp-6075's runner died when the daemon
// restarted into 1.1.442 mid-Send (Dec 16).

const NOW = 1_800_000_000_000;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "line-deploy-send-"));
const hold = (dir: string, deploy: string, pid: number, at = NOW - 60_000) => fs.writeFileSync(path.join(dir, `${deploy}.send.pid`), JSON.stringify({ pid, at }));
const DEAD_PID = 2 ** 22 + 12345;

describe("a deploy's Send held on this machine", () => {
  test("a Send a live process holds is running; one whose process died, a run's own pid file and a missing dir are not", () => {
    const dir = tmp();
    expect(deploySendsRunning(dir, NOW)).toEqual({ held: [], expired: [] });
    hold(dir, "dp-6075", process.pid);
    hold(dir, "dp-6037", DEAD_PID);
    fs.writeFileSync(path.join(dir, "dp-6009.pid"), JSON.stringify({ pid: process.pid, at: NOW }));
    expect(deploySendsRunning(dir, NOW)).toEqual({ held: ["dp-6075"], expired: [] });
    expect(deploySendsRunning(path.join(dir, "missing"), NOW)).toEqual({ held: [], expired: [] });
  });

  test("a restart waits while a Send runs, says so once, and goes ahead once it ends", () => {
    const dir = tmp();
    const lines: string[] = [];
    hold(dir, "dp-6075", process.pid);
    expect(restartWaitsForSends("the restart onto v1.1.442", (l) => lines.push(l), dir, NOW)).toBe(true);
    expect(restartWaitsForSends("the restart onto v1.1.442", (l) => lines.push(l), dir, NOW)).toBe(true);
    expect(lines).toEqual(["[UPDATE] the restart onto v1.1.442 waits for the deploy Send running here (dp-6075) to end"]);
    fs.rmSync(path.join(dir, "dp-6075.send.pid"));
    expect(restartWaitsForSends("the restart onto v1.1.442", (l) => lines.push(l), dir, NOW)).toBe(false);
  });

  test("a Send held past the cap (a hung process, a reused pid) stops holding the restart, and the release is said", () => {
    const dir = tmp();
    const lines: string[] = [];
    hold(dir, "dp-7001", process.pid, NOW - SEND_RESTART_HOLD_MAX_MS - 1);
    expect(restartWaitsForSends("the update to v1.1.450", (l) => lines.push(l), dir, NOW)).toBe(false);
    expect(lines).toEqual(["[UPDATE] the deploy Send of dp-7001 has run past 2 h; the update to v1.1.450 no longer waits on it"]);
  });

  // Every path that installs a binary or restarts the daemon onto one asks first, before it acts.
  test("each install and restart path asks before it acts", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf-8");
    const bodyOf = (sig: string) => { const at = src.indexOf(sig); expect(at).toBeGreaterThan(-1); return src.slice(at, src.indexOf("\n}\n", at)); };
    const before = (body: string, act: string) => {
      const asks = body.indexOf("restartWaitsForSends(");
      expect(asks).toBeGreaterThan(-1);
      expect(asks).toBeLessThan(body.indexOf(act));
    };
    before(bodyOf("async function checkForForcedUpdate("), "performUpdate(");
    before(bodyOf("async function checkDiskVersionMismatch("), "restartDaemonProcess(");
    // Before the daemon build and the restart stamp too: a held restart costs a directory read, not a build each tick.
    before(bodyOf("async function checkSourceChanged("), '["build", ');
    before(bodyOf("async function checkSourceChanged("), "SOURCE_RESTART_FILE, JSON.stringify(");
    const watchdog = bodyOf("// 3b. Check min_cli_version");
    before(watchdog, "await performUpdate()");
    before(watchdog.slice(watchdog.indexOf("// 3c.")), "process.kill(daemonPid");
  });
});
