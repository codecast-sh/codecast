import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { CloudHost } from "../browser/cloudHost.js";
import type { HostDeviceRow } from "./adopt.js";
import { autoReboot, describeAsker } from "./autoReboot.js";
import type { HostProvider } from "./providers/types.js";

// ensureUp against a hung host, whole: a fake `aws` that keeps the instance's
// tags in a file, a fake `ssh` that answers only once the host was rebooted, a
// codecast server that lists the devices, and a clock that skips the waits.

const HOST = { id: "i-0abc", provider: "aws", region: "us-west-2", platform: "linux", user: "ubuntu", keyPath: "/k", deviceId: "dev-1" };
const device = (over: object = {}) => ({ device_id: "dev-1", label: "Worker", cloud_host: { managed_by: "m", instance_id: "i-0abc", provider: "aws" }, ...over });
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-reboot-")); });
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** `shared`: the AWS two machines have in common. `holdWrite`: create-tags leaves the file `say`, then lands once `until` is there.
 *  `tagWrite`: AWS refuses it, or another machine's claim lands while it is on its way. */
/** `running`: the flows on the machine; `impaired`: for how many minutes, or that AWS does not say. */
interface Case { running?: number | "down"; impaired?: number | "unsaid"; devices?: object[] | "down"; tag?: string; tagWrite?: "refused" | "raced"; reboot?: "refused"; shared?: string; holdWrite?: { say: string; until: string } }
let n = 0;
async function wake({ running = 0, impaired = 2, devices = [device()], tag, tagWrite, reboot, shared, holdWrite }: Case): Promise<{ calls: string[]; reboots: number; told: any[]; tag: string; error?: string }> {
  const home = path.join(dir, String(n++));
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const f = (name: string) => path.join(shared ?? home, name);
  if (!fs.existsSync(f("calls"))) fs.writeFileSync(f("calls"), "");
  if (!fs.existsSync(f("tags"))) fs.writeFileSync(f("tags"), JSON.stringify(tag ? [{ Key: "codecast:auto-reboot/earlier", Value: tag }] : []));
  const other = JSON.stringify([{ Key: "codecast:auto-reboot/other", Value: `${new Date().toISOString()} machine other` }]);
  const edit = (js: string) => `"${process.execPath}" -e '
    const fs = require("fs"), arg = process.argv.slice(1).find((a) => a.startsWith("[{"));
    const tags = JSON.parse(fs.readFileSync("${f("tags")}", "utf-8")), given = JSON.parse(arg);
    fs.writeFileSync("${f("tags")}", JSON.stringify(${js}));' -- "$@"; echo '{}'`;
  const write = tagWrite === "refused" ? `echo "An error occurred (UnauthorizedOperation)" >&2; exit 254`
    : edit(`[...tags.filter((t) => !given.some((g) => g.Key === t.Key)), ...given${tagWrite === "raced" ? `, ...${other}` : ""}]`);
  fs.writeFileSync(path.join(bin, "aws"), `#!/bin/sh
echo "$*" >> "${f("calls")}"
case "$*" in
  *describe-instances*) echo "{\\"Reservations\\":[{\\"Instances\\":[{\\"State\\":{\\"Name\\":\\"running\\"},\\"PublicIpAddress\\":\\"203.0.113.9\\",\\"Tags\\":$(cat "${f("tags")}")}]}]}";;
  *describe-instance-status*) echo '{"InstanceStatuses":[{"InstanceStatus":{"Status":"impaired","Details":[{"Name":"reachability","Status":"failed"${impaired === "unsaid" ? "" : `,"ImpairedSince":"${ago(impaired)}"`}}]}}]}';;
  *create-tags*) ${holdWrite ? `touch "${f(holdWrite.say)}"; for i in $(seq 100); do [ -f "${f(holdWrite.until)}" ] && break; sleep 0.1; done; ` : ""}${write};;
  *delete-tags*) ${edit("tags.filter((t) => !given.some((g) => g.Key === t.Key))")};;
  *reboot-instances*) ${reboot === "refused" ? `echo "An error occurred (UnauthorizedOperation)" >&2; exit 254` : ""}
    touch "${f("rebooted")}"; echo '{}';;
  *) echo '{}';;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\n[ -f "${f("rebooted")}" ] && exit 0\nexit 255\n`, { mode: 0o755 });
  const { stdout } = await promisify(execFile)(process.execPath, ["-e", `
    import { mock } from "bun:test";
    const devices = ${JSON.stringify(devices)}, told = [];
    mock.module(${JSON.stringify(path.resolve(import.meta.dir, "../remote/convexClient.ts"))}, () => ({
      convexClient: async () => ({ token: "t", api: { devices: { listDevices: "listDevices" }, hostReboots: { runningFlows: "runningFlows", tellRunOwners: "tellRunOwners" } }, client: {
        query: async (name, args) => {
          if (name === "runningFlows") { if (${JSON.stringify(running)} === "down") throw new Error("server unreachable"); return { running: args.device_ids.includes("dev-1") ? ${JSON.stringify(running)} : 0 }; }
          if (devices === "down") throw new Error("server unreachable");
          return devices;
        },
        mutation: async (name, args) => { told.push({ name, ...args, rebooted: require("fs").existsSync(${JSON.stringify(f("rebooted"))}) }); },
      } }),
    }));
    const { ensureUp } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../browser/cloudHost.ts"))});
    const real = Date.now; const late = globalThis.setTimeout;
    let skipped = 0;
    Date.now = () => real() + skipped;
    globalThis.setTimeout = (fn, ms, ...a) => { skipped += ms ?? 0; return late(fn, 0, ...a); };
    let error;
    try { await ensureUp(${JSON.stringify(HOST)}); } catch (e) { error = e.message; }
    console.log(JSON.stringify({ error, told }));
    process.exit(0);
  `], { env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CODECAST_CONVERSATION_ID: "jx-asker" }, timeout: 30_000 });
  const calls = fs.readFileSync(f("calls"), "utf-8").trim().split("\n");
  return { calls, reboots: calls.filter((c) => c.includes("reboot-instances")).length, tag: fs.readFileSync(f("tags"), "utf-8"), ...JSON.parse(stdout.trim().split("\n").pop()!) };
}

describe("ensureUp on a running host whose OS stopped answering", () => {
  test("reboots an unreserved one, after recording which machine, session and command asked", async () => {
    const r = await wake({});
    expect(r.error).toBeUndefined();
    expect(r.reboots).toBe(1);
    const at = (what: string) => r.calls.findIndex((c) => c.includes(what));
    expect(at("create-tags")).toBeGreaterThan(-1);
    expect(at("create-tags")).toBeLessThan(at("reboot-instances"));
    expect(r.tag).toContain(`machine ${os.hostname()}`);
    expect(r.tag).toContain("session jx-asker");
    expect(r.tag).toContain("command cast ");
  }, 40_000);

  test("reboots again once the last automatic reboot is surely over 15 minutes old", async () => {
    expect((await wake({ tag: `${ago(23)} machine other` })).reboots).toBe(1);
  }, 40_000);

  test.each<[string, Case, string]>([
    ["reserved for a job", { devices: [device({ reserved_for: "Union overnight checks" })] }, 'reserved for "Union overnight checks". A person or the job\'s owner must reboot it'],
    ["reserved on its current device row, with an old unreserved one listed first", { devices: [device({ device_id: "dev-old" }), device({ reserved_for: "Union overnight checks" })] }, 'reserved for "Union overnight checks"'],
    ["whose reservation cannot be read", { devices: "down" }, "could not read whether it is reserved (server unreachable)"],
    ["the server lists no device for", { devices: [] }, "lists no device for it"],
    ["another machine rebooted 10 minutes ago", { tag: `${ago(10)} machine other` }, "an automatic reboot of it was claimed at"],
    ["another machine is claiming at the same moment", { tagWrite: "raced" }, "another machine asked to reboot it at the same moment"],
    ["whose reboot cannot be recorded", { tagWrite: "refused" }, "could not be recorded"],
  ])("leaves alone one %s, and says so", async (_name, c, why) => {
    const r = await wake(c);
    expect(r.reboots).toBe(0);
    expect(r.error).toContain("i-0abc is running but never accepted SSH at 203.0.113.9; its OS is not responding and codecast did not reboot it");
    expect(r.error).toContain(why);
  }, 40_000);
});

describe("a machine with a flow running on it", () => {
  test.each<[string, Case, string]>([
    ["impaired for 2 minutes", { running: 1 }, "1 flow is running on it, so it has until "],
    ["impaired for 2 minutes, its flows unreadable", { running: "down" }, "could not read whether a flow is running on it, so it has until "],
    ["impaired since AWS does not say when", { running: 2, impaired: "unsaid" }, "2 flows are running on it, and AWS does not say since when"],
  ])("is left alone while %s", async (_name, c, why) => {
    const r = await wake(c);
    expect(r.reboots).toBe(0);
    expect(r.error).toContain(why);
    expect(r.told).toEqual([]);
    expect(r.calls.some((x) => x.includes("create-tags"))).toBe(false);
  }, 40_000);

  test.each<[string, Case]>([["", { running: 1, impaired: 11 }], [" and its flows unreadable", { running: "down", impaired: 11 }]])("is restarted once impaired for 10 minutes%s, and its runs' owners are told after", async (_name, c) => {
    const r = await wake(c);
    expect(r.error).toBeUndefined();
    expect(r.reboots).toBe(1);
    expect(r.told).toEqual([{ name: "tellRunOwners", api_token: "t", device_ids: ["dev-1"], machine: "Worker", impaired_since: expect.any(Number), rebooted: true }]);
  }, 40_000);

  test("is left to a person when reserved, however long it is down", async () => {
    expect((await wake({ running: 1, impaired: 60, devices: [device({ reserved_for: "holds" })] })).reboots).toBe(0);
  }, 40_000);
});

describe("the claims on the instance", () => {
  test("one that gave way is taken back, so the host is not barred for 15 minutes by a reboot that never happened", async () => {
    const r = await wake({ tagWrite: "raced" });
    expect(JSON.parse(r.tag).map((t: { Key: string }) => t.Key)).toEqual(["codecast:auto-reboot/other"]);
  }, 40_000);

  test("one whose reboot AWS refused stays, since the answer may have been lost on the way back", async () => {
    const r = await wake({ reboot: "refused" });
    expect(r.error).toContain("UnauthorizedOperation");
    expect(r.tag).toContain("machine ");
  }, 40_000);

  test("old ones are cleared when a new one is written", async () => {
    const r = await wake({ tag: `${ago(23)} machine other` });
    expect(r.reboots).toBe(1);
    expect(JSON.parse(r.tag)).toHaveLength(1);
    expect(r.tag).not.toContain("machine other");
  }, 40_000);
});

describe("two machines that find the host hung together", () => {
  test("never both reboot it, however late the slower one's claim lands", async () => {
    // Neither sees a claim before writing its own, and the slow one's write
    // lands only once the other has rebooted.
    const shared = fs.mkdtempSync(path.join(dir, "shared-"));
    const [quick, slow] = await Promise.all([
      wake({ shared, holdWrite: { say: "quick-writing", until: "slow-writing" } }),
      wake({ shared, holdWrite: { say: "slow-writing", until: "rebooted" } }),
    ]);
    expect(quick.error).toBeUndefined();
    expect(slow.error).toContain("another machine asked to reboot it at the same moment");
    expect(slow.reboots).toBe(1);
  }, 40_000);
});

describe("the 15 minutes between two automatic reboots", () => {
  const MIN = 60_000;
  /** The instance on a clock of its own: every AWS call takes `callMs`, and `settle` is how long the wait before the second read really lasts. */
  function aws() {
    let now = Date.parse("2026-12-23T00:00:00Z");
    const tags: Record<string, string> = {};
    let reboots = 0;
    const ask = (callMs: number, settle?: number, fail?: "second read" | "answer to the write") => {
      const slow = () => { now += callMs; };
      let reads = 0;
      const provider = {
        reboot: () => { slow(); reboots++; },
        rebootClaims: {
          read: () => { slow(); if (fail === "second read" && ++reads === 2) throw new Error("timed out"); return { ...tags }; },
          write: (_h: CloudHost, id: string, record: string) => { slow(); tags[id] = record; if (fail === "answer to the write") throw new Error("timed out"); },
          remove: (_h: CloudHost, ids: string[]) => { slow(); for (const id of ids) delete tags[id]; },
        },
      } as unknown as HostProvider;
      return autoReboot(HOST as unknown as CloudHost, provider, now, { running: async () => 0, tell: async () => {}, devices: async () => [device()] as unknown as HostDeviceRow[], now: () => now, sleep: async (ms) => { now += settle ?? ms; }, asker: () => "machine a" });
    };
    return { ask, tags, reboots: () => reboots, now: () => now, pass: (ms: number) => { now += ms; } };
  }

  test.each([1, 10, 40, 70, 119])("hold when each AWS call of the first machine takes %d seconds", async (seconds) => {
    const ec2 = aws();
    ec2.tags.old = "2026-12-22T00:00:00.000Z machine a";
    expect(await ec2.ask(seconds * 1000)).toBeUndefined();
    const first = ec2.now();
    while (await ec2.ask(100)) {
      ec2.pass(10_000);
      expect(ec2.now() - first).toBeLessThan(30 * MIN);
    }
    expect(ec2.now() - first).toBeGreaterThanOrEqual(15 * MIN);
  });

  test("a claim that went stale before its reboot, as on a laptop that slept, is dropped", async () => {
    const ec2 = aws();
    expect(await ec2.ask(100, 20 * MIN)).toContain("took too long");
    expect(ec2.tags).toEqual({});
    expect(await ec2.ask(100)).toBeUndefined();
  });

  test.each(["second read", "answer to the write"] as const)("a claim is taken back when the %s is lost, so the next try reboots", async (fail) => {
    const ec2 = aws();
    expect(await ec2.ask(100, undefined, fail)).toContain("could not be recorded (timed out)");
    expect(ec2.reboots()).toBe(0);
    expect(ec2.tags).toEqual({});
    expect(await ec2.ask(100)).toBeUndefined();
    expect(ec2.reboots()).toBe(1);
  });
});

describe("describeAsker", () => {
  test("names the verbs and never what a person typed after them", () => {
    expect(describeAsker({ CODECAST_SESSION_ID: "s1" }, ["hosts", "wake", "i-0abc"], "mac 1234")).toBe("machine mac 1234 / session s1 / command cast hosts wake");
    for (const key of ["CODECAST_CONVERSATION_ID", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "GROK_SESSION_ID", "CODECAST_MANAGED_SESSION", "CODECAST_RUN_CONVERSATION_ID"]) {
      expect(describeAsker({ [key]: "s2" }, ["spawn"], "mac 1234")).toContain("session s2");
    }
    expect(describeAsker({}, ["spawn", "--cloud", "--", "the secret plan"], "mac 1234")).toBe("machine mac 1234 / session none / command cast spawn");
    expect(describeAsker({}, ["spawn", "Fix the secret plan"], "Ashot's Mac")).toBe("machine Ashot_s Mac / session none / command cast spawn");
  });
});
