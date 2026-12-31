// The daemon's log upload paths stop while the telemetry switch is off, and a line logged then is never sent later.
// The local log file is not touched by any of this: log() writes it before the remote queue is asked.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logUploadForTests, setActiveConfigForTests } from "./daemon.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { noteHeartbeat } from "./telemetrySwitch.js";

const { enqueue, flush, sendNow, load, queueFile, queue, arm, log, logFile } = logUploadForTests;

let dir: string;
let prevDir: string | undefined;
let prevEnv: string | undefined;
let prevFetch: typeof fetch;
let sent: Array<{ url: string; body: Record<string, any> }>;

const src = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const line = (message: string, level: "warn" | "error" = "error") => ({ level, message, timestamp: Date.now() });
const optOut = (on: boolean) => {
  if (noteHeartbeat({ telemetry_opt_out: on }, queueFile)) queue().length = 0;
};

beforeEach(async () => {
  prevDir = process.env.CODECAST_DIR;
  prevEnv = process.env.CODECAST_TELEMETRY_DISABLED;
  delete process.env.CODECAST_TELEMETRY_DISABLED;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-daemon-telemetry-"));
  pointCodecastDir(dir);
  setActiveConfigForTests({ auth_token: "tok", convex_url: "https://x.convex.cloud" } as any);
  queue().length = 0;
  fs.rmSync(queueFile, { force: true });
  await arm();
  prevFetch = globalThis.fetch;
  sent = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return new Response("{}");
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = prevFetch;
  setActiveConfigForTests(null);
  queue().length = 0;
  fs.rmSync(queueFile, { force: true });
  if (prevDir === undefined) delete process.env.CODECAST_DIR;
  else pointCodecastDir(prevDir);
  if (prevEnv === undefined) delete process.env.CODECAST_TELEMETRY_DISABLED;
  else process.env.CODECAST_TELEMETRY_DISABLED = prevEnv;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("with uploads on", () => {
  test("a warn line is queued and flushed to /cli/log-batch, and sendLogImmediate posts /cli/log", async () => {
    enqueue(line("flushed"));
    await flush();
    sendNow("error", "immediate");
    await settle();
    expect(sent.map((s) => s.url)).toEqual(["https://x.convex.site/cli/log-batch", "https://x.convex.site/cli/log"]);
    expect(sent[0]!.body.logs.map((l: any) => l.message)).toEqual(["flushed"]);
  });
});

describe("a secret in a line", () => {
  // Built here, so no scanner takes the fixture for a real one.
  const secret = `ghp_${"a1B2c3D4e5F6".repeat(3)}`;
  const url = `https://x-access-token:${secret}@github.com/o/r.git`;

  test("leaves the machine on no send path, whatever part of the line holds it", async () => {
    enqueue({ ...line(`clone of ${url} failed`), metadata: { stack: `Error: ${url}\n  at clone`, error_code: secret } });
    log(`${"x".repeat(1980)} ${secret}`, "error");
    queue().push(line(`queued by an older version ${secret}`));
    await flush();
    sendNow("error", `now ${secret}`, { stack: secret });
    await settle();
    expect(sent).toHaveLength(2);
    expect(sent[0]!.body.logs).toHaveLength(3);
    expect(JSON.stringify(sent)).not.toContain("ghp_");
    expect(sent[0]!.body.logs[0].message).toStartWith("clone of https://");
  });
});

describe.each([
  ["CODECAST_TELEMETRY_DISABLED=1", () => { process.env.CODECAST_TELEMETRY_DISABLED = "1"; }],
  ["the heartbeat flag", () => optOut(true)],
])("%s", (_name, turnOff) => {
  test("every send path stays quiet and nothing reaches the queue", async () => {
    turnOff();
    enqueue(line("while off"));
    expect(queue()).toEqual([]);
    await flush();
    sendNow("error", "while off");
    await settle();
    expect(sent).toEqual([]);
  });
});

describe("the choice cast start saved (review item 4)", () => {
  test("a daemon with no env var in its own process stays quiet and queues nothing", async () => {
    fs.writeFileSync(path.join(dir, "daemon.state"), JSON.stringify({ telemetryEnvDisabled: true }));
    expect(process.env.CODECAST_TELEMETRY_DISABLED).toBeUndefined();
    enqueue(line("while saved off"));
    expect(queue()).toEqual([]);
    await flush();
    sendNow("error", "while saved off");
    await settle();
    expect(sent).toEqual([]);
  });

  test("a running daemon drops what it held when uploads went off, so turning them on again sends none of it", async () => {
    enqueue(line("held before"));
    expect(queue()).toHaveLength(1);
    process.env.CODECAST_TELEMETRY_DISABLED = "1";
    await flush();
    expect(queue()).toEqual([]);
    delete process.env.CODECAST_TELEMETRY_DISABLED;
    await flush();
    expect(sent).toEqual([]);
  });

  test("a heartbeat answer with the flag clear does not lift it", () => {
    fs.writeFileSync(path.join(dir, "daemon.state"), JSON.stringify({ telemetryEnvDisabled: true }));
    optOut(false);
    enqueue(line("still off"));
    expect(queue()).toEqual([]);
  });
});

describe("the local log", () => {
  test("still gets the line while uploads are off, and the remote queue does not", () => {
    process.env.CODECAST_TELEMETRY_DISABLED = "1";
    const message = `kept on disk ${Math.random().toString(36).slice(2)}`;
    log(message, "error");
    expect(fs.readFileSync(logFile, "utf-8")).toContain(message);
    expect(queue()).toEqual([]);
  });
});

describe("opting out", () => {
  test("drops what was queued before, and a later opt-in uploads only new lines", async () => {
    enqueue(line("before"));
    optOut(true);
    expect(queue()).toEqual([]);
    enqueue(line("during"));
    optOut(false);
    enqueue(line("after"));
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.logs.map((l: any) => l.message)).toEqual(["after"]);
  });

  test("a restart honours the stored flag before its first heartbeat, and discards the queue file", async () => {
    fs.writeFileSync(queueFile, JSON.stringify([line("from the last run")]));
    noteHeartbeat({ telemetry_opt_out: true }, queueFile);
    fs.writeFileSync(queueFile, JSON.stringify([line("from the last run")]));
    load();
    expect(queue()).toEqual([]);
    expect(fs.existsSync(queueFile)).toBe(false);
    enqueue(line("after restart"));
    await flush();
    expect(queue()).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("with the flag clear a restart reloads the queue file as before", () => {
    fs.writeFileSync(queueFile, JSON.stringify([line("from the last run")]));
    load();
    expect(queue().map((l) => l.message)).toEqual(["from the last run"]);
  });
});

// That main() loads the switch before the crash path is proven by daemon.bootCrash.test.ts, in a subprocess.
describe("a boot error (review item 2)", () => {
  test("with uploads on it is queued for the next boot, as on main", () => {
    enqueue(line("Fatal error: could not take the lock"));
    expect(queue().map((l) => l.message)).toEqual(["Fatal error: could not take the lock"]);
  });
});

describe("a batch in flight during an opt-out (review item 3)", () => {
  test.each([
    ["a server error", () => new Response("no", { status: 500 })],
    ["a network failure", () => { throw new Error("offline"); }],
  ])("is not put back after %s", async (_name, fail) => {
    enqueue(line("in flight"));
    globalThis.fetch = (async () => {
      optOut(true);
      return fail();
    }) as unknown as typeof fetch;
    await flush();
    expect(queue()).toEqual([]);
    expect(fs.existsSync(queueFile)).toBe(false);
    optOut(false);
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response("{}");
    }) as unknown as typeof fetch;
    await flush();
    expect(sent).toEqual([]);
  });

  test("with uploads still on a failed batch goes back to memory and disk", async () => {
    enqueue(line("retry me"));
    globalThis.fetch = (async () => new Response("no", { status: 500 })) as unknown as typeof fetch;
    await flush();
    expect(queue().map((l) => l.message)).toEqual(["retry me"]);
    expect(JSON.parse(fs.readFileSync(queueFile, "utf-8")).map((l: any) => l.message)).toEqual(["retry me"]);
  });
});

describe("source", () => {

  test("the heartbeat reply goes through the switch", () => {
    expect(src).toContain("logSwitch?.noteHeartbeat(data, LOG_QUEUE_FILE)");
  });

  test("no /cli/log or log-batch fetch is left outside the switch's own send and the batch flush", () => {
    const calls = src.match(/fetch\(`\$\{siteUrl\}\/cli\/log[^`]*`/g) ?? [];
    expect(calls.sort()).toEqual(["fetch(`${siteUrl}/cli/log-batch`", "fetch(`${siteUrl}/cli/log`"]);
  });
});
