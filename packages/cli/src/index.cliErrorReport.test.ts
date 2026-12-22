// `cast resume` exits right after logging a server failure: the report has to be on the wire before the process ends,
// and only while uploads are on. Runs the real entry in a subprocess against a local server (its /cli/feed answers 500).
// The `command:*` listener for an unknown command never fires (the root action's failUnknownCommand answers first), so
// the resume failures are the CLI error reports that exist.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { childDone, spawn } from "./proc.js";
import { personEnv } from "./sessionIdentity.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";

const cliEntry = path.join(import.meta.dir, "index.ts");

let dir: string;
let prevDir: string | undefined;
let server: ReturnType<typeof Bun.serve>;
let received: Array<{ path: string; body: Record<string, any> }>;

beforeEach(() => {
  prevDir = process.env.CODECAST_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-cli-error-report-"));
  pointCodecastDir(dir);
  received = [];
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const route = new URL(req.url).pathname;
      received.push({ path: route, body: structuredClone(await req.json().catch(() => ({}))) });
      return route === "/cli/feed" ? new Response("overloaded", { status: 500 }) : new Response("{}");
    },
  });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }));
});

afterEach(() => {
  void server.stop(true);
  if (prevDir === undefined) delete process.env.CODECAST_DIR;
  else pointCodecastDir(prevDir);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function runResume(extraEnv: Record<string, string> = {}): Promise<number | null> {
  const child = spawn(process.execPath, [cliEntry, "resume", "some words to search"], {
    env: { ...personEnv(process.env), HOME: dir, CODECAST_DIR: dir, CODECAST_NO_AUTOSTART: "1", NO_COLOR: "1", ...extraEnv },
    stdio: "ignore",
  });
  return childDone(child);
}

describe("a failed cast resume", () => {
  test("reports the failure to /cli/log before the process exits (review item 1)", async () => {
    expect(await runResume()).toBe(1);
    const logs = received.filter((r) => r.path === "/cli/log" && r.body.level === "error");
    expect(logs).toHaveLength(1);
    expect(logs[0]!.body).toMatchObject({ level: "error", api_token: "test-token" });
    expect(String(logs[0]!.body.message)).toContain("[CLI] resume: HTTP 500: overloaded");
  });

  test("sends nothing while CODECAST_TELEMETRY_DISABLED is set, and still exits 1", async () => {
    expect(await runResume({ CODECAST_TELEMETRY_DISABLED: "1" })).toBe(1);
    expect(received.filter((r) => r.path === "/cli/log")).toEqual([]);
  });

  test("sends nothing after an opt-out the daemon saved", async () => {
    fs.writeFileSync(path.join(dir, "daemon.state"), JSON.stringify({ telemetryOptOut: true }));
    expect(await runResume()).toBe(1);
    expect(received.filter((r) => r.path === "/cli/log")).toEqual([]);
  });
});
