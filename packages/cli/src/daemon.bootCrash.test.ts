// A daemon that crashes while it boots reports the crash only while uploads are on. Runs the real daemon entry in a
// subprocess against a local fake server, with a directory where the pid file should be: main() loads the upload switch
// first, then dies on that directory at the lock, and the "Fatal error" report is sent or not as the choice says.
// NODE_ENV is not "test" in the child, or its log would go to a shared temp file instead of the config dir. Home and config dirs are a temp dir, no agent runs, and the fake server never leaves the machine.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { childDone, spawn } from "./proc.js";
import { personEnv } from "./sessionIdentity.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";

const daemonEntry = path.join(import.meta.dir, "daemon.ts");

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
      return new Response("{}");
    },
  });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: "test-token", user_id: "user-1", convex_url: `http://127.0.0.1:${server.port}` }));
  fs.mkdirSync(path.join(dir, "daemon.pid"));
});

afterEach(() => {
  void server.stop(true);
  if (prevDir === undefined) delete process.env.CODECAST_DIR;
  else pointCodecastDir(prevDir);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function bootAndCrash(extraEnv: Record<string, string> = {}): Promise<number | null> {
  const child = spawn(process.execPath, [daemonEntry], {
    env: { ...personEnv(process.env), HOME: dir, CODECAST_DIR: dir, CODECAST_NO_AUTOSTART: "1", NO_COLOR: "1", NODE_ENV: "production", ...extraEnv },
    stdio: "ignore",
  });
  return childDone(child);
}

// The local log always has the crash, so a report that never arrives is the switch's doing and not a boot that went elsewhere.
const crashLogged = () => fs.readFileSync(path.join(dir, "daemon.log"), "utf-8").includes("Fatal error: EISDIR");

const fatalReports = () => received.filter((r) => r.path === "/cli/log-batch").flatMap((r) => r.body.logs ?? []).filter((l: any) => String(l.message).includes("Fatal error"));

describe("a daemon that crashes during boot", () => {
  test("with uploads on, the Fatal error report is sent, so the switch was loaded before the crash", async () => {
    expect(await bootAndCrash()).toBe(1);
    expect(crashLogged()).toBe(true);
    expect(fatalReports()).toHaveLength(1);
  });

  test("with CODECAST_TELEMETRY_DISABLED=1 the same crash reports nothing", async () => {
    expect(await bootAndCrash({ CODECAST_TELEMETRY_DISABLED: "1" })).toBe(1);
    expect(crashLogged()).toBe(true);
    expect(received.filter((r) => r.path.startsWith("/cli/log"))).toEqual([]);
  });

  test.each([["the choice cast start saved", { telemetryEnvDisabled: true }], ["the server's opt-out", { telemetryOptOut: true }]])("with %s the same crash reports nothing", async (_name, state) => {
    fs.writeFileSync(path.join(dir, "daemon.state"), JSON.stringify(state));
    expect(await bootAndCrash()).toBe(1);
    expect(crashLogged()).toBe(true);
    expect(received.filter((r) => r.path.startsWith("/cli/log"))).toEqual([]);
  });
});
