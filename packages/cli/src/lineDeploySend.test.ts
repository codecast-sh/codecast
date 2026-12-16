import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { deploySendsRunning } from "./lineDeploySend";

// The daemon's forced update waits while a deploy's Send runs here (lineDeploySend.ts): dp-6075's runner died when the
// daemon restarted into 1.1.442 mid-Send (Dec 16).

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "line-deploy-send-"));
const hold = (dir: string, deploy: string, pid: number) => fs.writeFileSync(path.join(dir, `${deploy}.send.pid`), JSON.stringify({ pid, at: Date.now() }));

describe("a deploy's Send held on this machine", () => {
  test("a Send a live process holds is running; one whose process died, a run's own pid file and an empty dir are not", () => {
    const dir = tmp();
    expect(deploySendsRunning(dir)).toEqual([]);
    hold(dir, "dp-6075", process.pid);
    hold(dir, "dp-6037", 2 ** 22 + 12345);
    fs.writeFileSync(path.join(dir, "dp-6009.pid"), JSON.stringify({ pid: process.pid, at: Date.now() }));
    expect(deploySendsRunning(dir)).toEqual(["dp-6075"]);
    expect(deploySendsRunning(path.join(dir, "missing"))).toEqual([]);
  });

  test("the daemon's forced update asks for running Sends before it installs, and waits while there are any", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf-8");
    const start = src.indexOf("async function checkForForcedUpdate(");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    const asks = body.indexOf("deploySendsRunning(");
    expect(asks).toBeGreaterThan(-1);
    expect(asks).toBeLessThan(body.indexOf("performUpdate("));
  });
});
