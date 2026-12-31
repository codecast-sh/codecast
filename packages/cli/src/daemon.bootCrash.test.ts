// A daemon that crashes while it boots reports the crash only while uploads are on. Runs the real daemon entry in a
// subprocess against a local fake server, with a directory where the pid file should be: main() loads the upload switch
// first, then dies on that directory at the lock, and the "Fatal error" report is sent or not as the choice says.
// NODE_ENV is not "test" in the child, or its log would go to a shared temp file instead of the config dir. Home and config dirs are a temp dir, no agent runs, and the fake server never leaves the machine.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ChildProcess } from "node:child_process";
import { childDone, spawn } from "./proc.js";
import { personEnv } from "./sessionIdentity.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { loadScaledMs } from "./test-helpers/machineLoad.js";

const daemonEntry = path.join(import.meta.dir, "daemon.ts");
// Booting the real daemon takes 3 to 8s on a loaded host, and the CLI step runs the suite in parallel with no --timeout.
const BOOT_TIMEOUT_MS = Math.max(30_000, loadScaledMs(15_000));

let child: ChildProcess | undefined;
let graceTimer: ReturnType<typeof setTimeout> | undefined;
// A child still alive after its test is killed, so a later change that let it past the daemon.pid directory never
// leaves it running into the orphan sweep of a developer's real daemon.
function killChild(c = child): void {
  if (c && c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
}

let dir: string;
let prevDir: string | undefined;
let server: ReturnType<typeof Bun.serve>;
let received: Array<{ path: string; body: Record<string, any> }>;

beforeEach(() => {
  prevDir = process.env.CODECAST_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-daemon-boot-crash-"));
  pointCodecastDir(dir);
  received = [];
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      received.push({ path: new URL(req.url).pathname, body: structuredClone(await req.json().catch(() => ({}))) });
      // The report is the last thing the crash does: past a short grace for its own exit, the child is stopped here.
      const crashed = child;
      if (fatalReports().length && !graceTimer) graceTimer = setTimeout(() => killChild(crashed), loadScaledMs(3_000));
      return new Response("{}");
    },
  });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: "test-token", user_id: "user-1", convex_url: `http://127.0.0.1:${server.port}` }));
  fs.mkdirSync(path.join(dir, "daemon.pid"));
});

afterEach(() => {
  clearTimeout(graceTimer);
  graceTimer = undefined;
  killChild();
  child = undefined;
  void server.stop(true);
  if (prevDir === undefined) delete process.env.CODECAST_DIR;
  else pointCodecastDir(prevDir);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function bootAndCrash(extraEnv: Record<string, string> = {}): Promise<number | string | null> {
  const booted = child = spawn(process.execPath, [daemonEntry], {
    env: { ...personEnv(process.env), HOME: dir, CODECAST_DIR: dir, CODECAST_NO_AUTOSTART: "1", NO_COLOR: "1", NODE_ENV: "production", ...extraEnv },
    stdio: "ignore",
  });
  // A daemon ended by a signal has no exit code; name the signal, so a failure says what ended it.
  return (await childDone(booted)) ?? booted.signalCode;
}

// The local log always has the crash, so a report that never arrives is the switch's doing and not a boot that went elsewhere.
const crashLogged = () => fs.readFileSync(path.join(dir, "daemon.log"), "utf-8").includes("Fatal error: EISDIR");

const fatalReports = () => received.filter((r) => r.path === "/cli/log-batch").flatMap((r) => r.body.logs ?? []).filter((l: any) => String(l.message).includes("Fatal error"));

describe("a daemon that crashes during boot", () => {
  test("with uploads on, the Fatal error report is sent, so the switch was loaded before the crash", async () => {
    expect(await bootAndCrash()).toBe(1);
    expect(crashLogged()).toBe(true);
    expect(fatalReports()).toHaveLength(1);
  }, BOOT_TIMEOUT_MS);

  test("with CODECAST_TELEMETRY_DISABLED=1 the same crash reports nothing", async () => {
    expect(await bootAndCrash({ CODECAST_TELEMETRY_DISABLED: "1" })).toBe(1);
    expect(crashLogged()).toBe(true);
    expect(received.filter((r) => r.path.startsWith("/cli/log"))).toEqual([]);
  }, BOOT_TIMEOUT_MS);

  test.each([["the choice cast start saved", { telemetryEnvDisabled: true }], ["the server's opt-out", { telemetryOptOut: true }]])("with %s the same crash reports nothing", async (_name, state) => {
    fs.writeFileSync(path.join(dir, "daemon.state"), JSON.stringify(state));
    expect(await bootAndCrash()).toBe(1);
    expect(crashLogged()).toBe(true);
    expect(received.filter((r) => r.path.startsWith("/cli/log"))).toEqual([]);
  }, BOOT_TIMEOUT_MS);
});
