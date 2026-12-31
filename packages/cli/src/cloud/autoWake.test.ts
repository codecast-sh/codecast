// The daemon's own start of a sleeping host, end to end short of the provider:
// the server lists the host on every beat, the child runs bootEc2 against an
// instance that refuses, and what decides the next try is what that left on the
// host's registry entry.

import { beforeEach, describe, expect, setSystemTime, test, afterEach } from "bun:test";
import * as fs from "node:fs";
import { AutoWake, REFUSED_START_WAIT_MS } from "./autoWake.js";
import { HostReports } from "./hostReports.js";
import { hostForDevice, readHosts, upsertHost, type CloudHost } from "../browser/cloudHost.js";
import { bootEc2 } from "../hosts/providers/ec2Start.js";
import { codecastPath } from "../codecastDir.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";

isolateCodecastDirEachTest();

const HOST: CloudHost = { id: "i-0abc", provider: "aws", region: "us-east-1", platform: "darwin", user: "ec2-user", keyPath: "/k", deviceId: "dev-h" };
const BLOCKED = "An error occurred (Blocked) when calling the StartInstances operation:\n  This account is currently blocked and not recognized as a valid account.";
const CAPACITY = "An error occurred (InsufficientInstanceCapacity) when calling the StartInstances operation";
const T0 = Date.UTC(2027, 0, 1, 8, 0);
const MINUTE = 60_000;

beforeEach(() => { setSystemTime(new Date(T0)); upsertHost(HOST); });
afterEach(() => { setSystemTime(); });
const after = (ms: number) => setSystemTime(new Date(T0 + ms));

/** The provider: `refuse` is what StartInstances answers, or null when it starts. */
const provider = { refuse: null as string | null, starts: 0 };
beforeEach(() => { provider.refuse = null; provider.starts = 0; });

async function start(): Promise<{ code: number; stdout: string; stderr: string }> {
  let running = false;
  try {
    await bootEc2(hostForDevice("dev-h")!, {
      describe: () => ({ State: { Name: running ? "running" : "stopped" }, PublicIpAddress: "192.0.2.1" }),
      start: () => { provider.starts++; if (provider.refuse) throw new Error(provider.refuse); running = true; },
      healSecurityGroup: false,
    }, { onProgress: () => {}, onPhase: () => {} });
    return { code: 0, stdout: "up", stderr: "" };
  } catch (err) {
    return { code: 1, stdout: "", stderr: (err as Error).message };
  }
}

/** One daemon process: its memory is new, the registry is the machine's. */
function daemon() {
  const lines: string[] = [];
  const shown: any[] = [];
  const reports = new HostReports({
    runCast: async (args) => args[1] === "report"
      ? { code: 0, stdout: JSON.stringify([{ host_device_id: "dev-h", report: { managed_by: "lap", instance_id: "i-0abc", provider: "aws", state: "stopped", images: [], logins_held: [], at: Date.now() } }]), stderr: "" }
      : start(),
    report: async (_id, report) => { shown.push(structuredClone(report.last_action)); },
    hostIdForDevice: (id) => hostForDevice(id)?.id ?? null,
    log: (l) => lines.push(l),
  });
  const wake = new AutoWake({ isRemoteDevice: () => false, hostForDevice, hostReports: async () => reports, log: (l) => lines.push(l) });
  return { lines, shown, reports, beat: () => wake.wake("dev-h", "Build box") };
}

// The boot loop polls every four seconds, so a start that works is followed only to its call here.
async function startWorks() {
  provider.refuse = null;
  const real = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void) => real(fn, 0)) as typeof setTimeout;
  try { return await start(); } finally { globalThis.setTimeout = real; }
}

describe("a host whose account the provider has blocked", () => {
  test("is tried once, then left for 6 hours, then tried again", async () => {
    provider.refuse = BLOCKED;
    const d = daemon();
    await d.beat();
    expect(provider.starts).toBe(1);
    for (const at of [2 * MINUTE, 60 * MINUTE, REFUSED_START_WAIT_MS - 1]) { after(at); await d.beat(); }
    expect(provider.starts).toBe(1);
    after(REFUSED_START_WAIT_MS);
    await d.beat();
    expect(provider.starts).toBe(2);
    after(REFUSED_START_WAIT_MS + 5 * MINUTE);
    await d.beat();
    expect(provider.starts).toBe(2);
  });

  test("still waits after the daemon restarts, and its row says why and until when", async () => {
    provider.refuse = BLOCKED;
    await daemon().beat();
    after(10 * MINUTE);
    const d = daemon();
    await d.beat();
    await d.beat();
    expect(provider.starts).toBe(1);
    expect(d.shown.at(-1)).toMatchObject({ action: "wake", status: "failed", at: T0 + 10 * MINUTE });
    expect(d.shown.at(-1).detail).toContain("This account is currently blocked");
    expect(d.shown.at(-1).detail).toContain("next automatic try after 2027-01-01 14:00 UTC");
    expect(d.lines.filter((l) => l.includes("not waking i-0abc"))).toHaveLength(1);
  });

  test("a person's own start tries at once, and one refused again waits from then", async () => {
    provider.refuse = BLOCKED;
    const d = daemon();
    await d.beat();
    after(60 * MINUTE);
    await expect(d.reports.act({ host_device_id: "dev-h", action: "wake" })).rejects.toThrow("blocked");
    expect(provider.starts).toBe(2);
    after(REFUSED_START_WAIT_MS + MINUTE);
    await d.beat();
    expect(provider.starts).toBe(2);
    after(REFUSED_START_WAIT_MS + 60 * MINUTE);
    await d.beat();
    expect(provider.starts).toBe(3);
  });

  test("a start that works ends the wait, so the next sleep wakes as usual", async () => {
    provider.refuse = BLOCKED;
    const d = daemon();
    await d.beat();
    expect(readHosts()[0]!.startRefused?.at).toBe(T0);
    expect(await startWorks()).toMatchObject({ code: 0 });
    expect(readHosts()[0]!.startRefused).toBeUndefined();
    provider.refuse = CAPACITY;
    await d.beat();
    expect(provider.starts).toBe(3);
  });

  test("a wait does not write over a start a person has running", async () => {
    provider.refuse = BLOCKED;
    await start();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const reports = new HostReports({
      runCast: async (args) => { if (args[1] === "report") return { code: 0, stdout: "[]", stderr: "" }; await gate; return { code: 0, stdout: "up", stderr: "" }; },
      report: async () => {}, hostIdForDevice: () => "i-0abc", log: () => {},
    });
    const running = reports.act({ host_device_id: "dev-h", action: "wake" });
    expect(await reports.held("dev-h", "wake", "blocked")).toBe(false);
    release();
    expect(await running).toBe("up");
    expect(await reports.held("dev-h", "wake", "blocked")).toBe(true);
  });
});

describe("every other failure", () => {
  test("is tried again on the next beat, and leaves the registry as it was", async () => {
    provider.refuse = CAPACITY;
    const before = fs.readFileSync(codecastPath("browser", "hosts.json"), "utf8");
    const d = daemon();
    for (let i = 0; i < 3; i++) { after(i * 2 * MINUTE); await d.beat(); }
    expect(provider.starts).toBe(3);
    expect(fs.readFileSync(codecastPath("browser", "hosts.json"), "utf8")).toBe(before);
  });

  test("a refusal dated ahead of this machine's clock holds nothing", async () => {
    upsertHost({ ...HOST, startRefused: { at: T0 + 24 * 60 * MINUTE, detail: "blocked" } });
    provider.refuse = CAPACITY;
    await daemon().beat();
    expect(provider.starts).toBe(1);
  });
});
