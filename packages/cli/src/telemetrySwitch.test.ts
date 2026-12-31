import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { envDisablesTelemetry, logUploadsOff, noteHeartbeat, postCliLog } from "./telemetrySwitch.js";

let dir: string;
let prevDir: string | undefined;
let prevEnv: string | undefined;
let prevFetch: typeof fetch;
let sent: Array<{ url: string; body: Record<string, unknown> }>;

const stateFile = () => path.join(dir, "daemon.state");
const queueFile = () => path.join(dir, "log-queue.json");

beforeEach(() => {
  prevDir = process.env.CODECAST_DIR;
  prevEnv = process.env.CODECAST_TELEMETRY_DISABLED;
  delete process.env.CODECAST_TELEMETRY_DISABLED;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-telemetry-switch-"));
  pointCodecastDir(dir);
  prevFetch = globalThis.fetch;
  sent = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response("{}");
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = prevFetch;
  if (prevDir === undefined) delete process.env.CODECAST_DIR;
  else pointCodecastDir(prevDir);
  if (prevEnv === undefined) delete process.env.CODECAST_TELEMETRY_DISABLED;
  else process.env.CODECAST_TELEMETRY_DISABLED = prevEnv;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the env var", () => {
  test.each(["1", "true", "TRUE", " 1 "])("%p turns uploads off", (value) => {
    process.env.CODECAST_TELEMETRY_DISABLED = value;
    expect(envDisablesTelemetry()).toBe(true);
    expect(logUploadsOff()).toBe(true);
  });

  test.each(["", "0", "false", "yes"])("%p leaves uploads on", (value) => {
    process.env.CODECAST_TELEMETRY_DISABLED = value;
    expect(logUploadsOff()).toBe(false);
  });

  test("stops the CLI's own /cli/log send", async () => {
    process.env.CODECAST_TELEMETRY_DISABLED = "1";
    await postCliLog("https://site.test", "tok", "error", "boom", { cli_version: "1.0.0" });
    expect(sent).toEqual([]);
  });
});

describe("the heartbeat flag", () => {
  test("is kept in the state file, so a restart honours it before the first beat", () => {
    fs.writeFileSync(stateFile(), JSON.stringify({ connected: true }));
    noteHeartbeat({ telemetry_opt_out: true }, queueFile());
    expect(JSON.parse(fs.readFileSync(stateFile(), "utf-8"))).toMatchObject({ connected: true, telemetryOptOut: true });
    expect(logUploadsOff()).toBe(true);
  });

  test("a state file left by an earlier daemon switches uploads off with no beat at all", () => {
    fs.writeFileSync(stateFile(), JSON.stringify({ telemetryOptOut: true }));
    expect(logUploadsOff()).toBe(true);
  });

  test("stops the CLI's own /cli/log send", async () => {
    noteHeartbeat({ telemetry_opt_out: true }, queueFile());
    await postCliLog("https://site.test", "tok", "error", "boom", { cli_version: "1.0.0" });
    expect(sent).toEqual([]);
  });

  test("false resumes uploads, and the send carries the line", async () => {
    noteHeartbeat({ telemetry_opt_out: true }, queueFile());
    noteHeartbeat({ telemetry_opt_out: false }, queueFile());
    expect(logUploadsOff()).toBe(false);
    expect(JSON.parse(fs.readFileSync(stateFile(), "utf-8"))).not.toHaveProperty("telemetryOptOut");
    await postCliLog("https://site.test", "tok", "warn", "back on", { metadata: { command: "x" }, cli_version: "1.0.0" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://site.test/cli/log");
    expect(sent[0]!.body).toMatchObject({ api_token: "tok", level: "warn", message: "back on", cli_version: "1.0.0" });
  });

  test("a secret in the CLI's own line or its metadata is redacted before the send", async () => {
    const secret = `ghp_${"a1B2c3D4e5F6".repeat(3)}`;
    await postCliLog("https://site.test", "tok", "error", `failed: ${secret}`, { metadata: { command: "x", error: secret }, cli_version: "1.0.0" });
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent)).not.toContain(secret);
    expect(sent[0]!.body).toMatchObject({ api_token: "tok", metadata: { command: "x" }, cli_version: "1.0.0" });
  });

  test("an answer without the flag (an older server) changes nothing", () => {
    noteHeartbeat({ telemetry_opt_out: true }, queueFile());
    expect(noteHeartbeat({ sync_mode: "all" }, queueFile())).toBe(false);
    expect(noteHeartbeat(null, queueFile())).toBe(false);
    expect(logUploadsOff()).toBe(true);
  });

  test("turning it on drops the persisted queue once, and reports it", () => {
    fs.writeFileSync(queueFile(), JSON.stringify([{ level: "error", message: "old", timestamp: 1 }]));
    expect(noteHeartbeat({ telemetry_opt_out: true }, queueFile())).toBe(true);
    expect(fs.existsSync(queueFile())).toBe(false);
    expect(noteHeartbeat({ telemetry_opt_out: true }, queueFile())).toBe(false);
  });
});
