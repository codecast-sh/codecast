/** What this laptop leaves undone on a machine kept for its records, one case per writer: such a machine, one whose reservation was never read, and an ordinary one. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { writeHosts, type CloudHost } from "../browser/cloudHost";
import { writeBridgeState } from "../browser/bridge/host";
import { deviceWritesRefused, writesRefused } from "../remote/recordsHost";
import { BrowserLinks } from "./browserLink";
import { carryLoginsToHost, handleBrowserSyncCommand, type CarryDeps } from "./browserSync";
import { HostReports } from "./hostReports";
import { handleSyncRequest, type SyncRequestArgs } from "./syncRequests";

let dir: string, saved: string | undefined;
const base: CloudHost = { id: "i-1", provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/k", platform: "linux", address: "198.51.100.1", deviceId: "dev-1" };
const offline = async (): Promise<never> => { throw new Error("offline"); };
const KEPT = [
  ["kept for its records", { reservedFor: "records, until further notice", reservationReadAt: 1 }, "records, until further notice"],
  ["with a reservation never read", {}, "could not be read yet"],
] as const;
const register = (more: Partial<CloudHost>) => writeHosts([{ ...base, ...more }]);
const ordinary = () => register({ reservationReadAt: 1 });

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "records-writes-")));
  saved = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(dir, "codecast");
});
afterEach(() => {
  if (saved === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the one question", () => {
  test("the server's answer counts over the registry's, and the last known one while it is away", async () => {
    ordinary();
    const row = (reserved_for?: string) => async () => [{ device_id: "dev-1", reserved_for }];
    expect(await writesRefused(base, offline)).toBeUndefined();
    expect(await writesRefused(base, row("records: x"))).toBe("i-1 is left as it is: it is kept for its records (records: x): only the Claude and Codex logins it already has are renewed there");
    expect(await writesRefused(base, offline)).toContain("records: x");
    expect(await writesRefused(base, row("line slots"))).toBeUndefined();
  });

  test("another entry for the same machine counts, by address or device; an unregistered device has no answer", async () => {
    const records = { reservedFor: "records", reservationReadAt: 1 };
    for (const twin of [{ ...base, ...records, id: "i-2", deviceId: "dev-2" }, { ...base, ...records, id: "i-2", address: "198.51.100.2" }]) {
      writeHosts([{ ...base, reservationReadAt: 1 }, twin]);
      expect(await deviceWritesRefused("dev-1", offline)).toContain("kept for its records");
    }
    expect(await deviceWritesRefused("dev-9", offline)).toBeUndefined();
  });
});

describe("cast sync pull, push and status", () => {
  const ask = (op: SyncRequestArgs["op"], more: Partial<SyncRequestArgs> = {}, copy?: string) => {
    const seen = { dialed: 0, started: 0 };
    const jobs = { describe: () => (copy ? { dir: copy } : null), start: async () => { seen.started++; throw new Error("started"); }, syncNow: async () => { seen.started++; throw new Error("ticked"); } };
    const answer = handleSyncRequest({ op, conversation_id: "conv1", host_device_id: "dev-1", remote_cwd: "/w/r", local_root: "/r", ...more }, {
      jobs: jobs as any, hostFor: () => { seen.dialed++; return null; }, scopeFor: () => undefined, isProjectRoot: async () => true, reservations: offline,
    });
    return { answer, seen };
  };

  for (const [what, entry, why] of KEPT) test(`on a machine ${what}: refused before it is looked for`, async () => {
    register(entry);
    for (const [op, more] of [["pull", {}], ["pull", { paths: ["a"] }], ["pull", { ref: "main" }], ["push", {}], ["push", { paths: ["a"] }]] as const) {
      const { answer, seen } = ask(op, more as Partial<SyncRequestArgs>);
      await expect(answer).rejects.toThrow(why);
      expect(seen).toEqual({ dialed: 0, started: 0 });
    }
    const status = ask("status");
    expect((await status.answer).lines).toEqual([expect.stringContaining(why)]);
    expect(status.seen).toEqual({ dialed: 0, started: 0 });
    const push = ask("push", {}, "/copy");
    await expect(push.answer).rejects.toThrow(why);
    expect(push.seen).toEqual({ dialed: 0, started: 0 });
  });

  test("what only reads there goes on: a diff, and named files into a copy that exists", async () => {
    register(KEPT[0][1]);
    for (const [op, copy] of [["diff", undefined], ["push", "/copy"]] as const) {
      const { answer, seen } = ask(op, { paths: ["a"] }, copy);
      await expect(answer).rejects.toThrow("does not manage that cloud host");
      expect(seen.dialed).toBe(1);
    }
  });

  test("on an ordinary machine: every verb reaches for the host", async () => {
    ordinary();
    for (const op of ["pull", "push", "status", "diff"] as const) {
      const { answer, seen } = ask(op);
      await expect(answer).rejects.toThrow("does not manage that cloud host");
      expect(seen.dialed).toBe(1);
    }
  });
});

describe("browser cookies", () => {
  const args = { hostDeviceId: "dev-1", cdpPort: 37121, origin: "https://github.com", all: false };
  const carry = (all = false) => {
    let dialed = 0;
    const deps: CarryDeps = {
      writesRefused: (id) => deviceWritesRefused(id, offline),
      resolveCarryHost: async () => { dialed++; return { ok: false, reason: "asked the host" }; },
      withCdpTunnel: async () => { throw new Error("tunnel"); }, provisionLocalLogins: async () => { throw new Error("carried"); },
      loadMachinePolicy: () => null, readState: () => null, listRealProfiles: () => [], bridgeProfile: () => null,
    };
    return { run: () => carryLoginsToHost(all ? { ...args, origin: null, all } : args, deps), dialed: () => dialed };
  };
  const command = () => {
    const runs: string[][] = [];
    const run = () => handleBrowserSyncCommand(JSON.stringify({ host_device_id: "dev-1", cdp_port: 37121, origin: "https://github.com" }), {
      isRemoteDevice: () => false, runCastCommand: async (a) => { runs.push(a); return { code: 0, stdout: '{"ok":true}', stderr: "" }; }, log: () => {}, childErrorDetail: () => "", inFlight: new Map(), reservations: offline,
    });
    return { run, runs };
  };

  for (const [what, entry, why] of KEPT) test(`to a machine ${what}: none, on request or by itself`, async () => {
    register(entry);
    for (const all of [false, true]) {
      const c = carry(all);
      expect(await c.run()).toEqual({ ok: false, reason: expect.stringContaining(why) });
      expect(c.dialed()).toBe(0);
    }
    const d = command();
    expect(await d.run()).toEqual({ error: expect.stringContaining(why) });
    expect(d.runs).toEqual([]);
  });

  test("to an ordinary machine: as before", async () => {
    ordinary();
    const c = carry();
    expect(await c.run()).toEqual({ ok: false, reason: "asked the host" });
    expect(c.dialed()).toBe(1);
    const d = command();
    expect(await d.run()).toEqual({ result: '{"ok":true}' });
    expect(d.runs).toHaveLength(1);
  });
});

describe("the browser link", () => {
  let connect: ReturnType<typeof spyOn>;
  let dialed: number;
  beforeEach(() => {
    dialed = 0;
    writeBridgeState({ token: "made-up", port: 45999, extensionSeenAt: 1 } as Parameters<typeof writeBridgeState>[0]);
    connect = spyOn(net, "connect").mockImplementation((() => {
      dialed++;
      const sock = Object.assign(new EventEmitter(), { destroy() {}, setTimeout() {} });
      queueMicrotask(() => sock.emit("connect"));
      return sock;
    }) as unknown as typeof net.connect);
  });
  afterEach(() => { connect.mockRestore(); });
  const links = () => {
    const seen = { rewritten: 0, linked: 0, logs: [] as string[] };
    const l = new BrowserLinks({
      log: (m) => { seen.logs.push(m); }, reservations: offline,
      rewriteWatchdog: async () => { seen.rewritten++; return { version: 5 }; },
      spawn: (() => { seen.linked++; return Object.assign(new EventEmitter(), { stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }), stderr: new EventEmitter(), kill() {} }); }) as any,
    });
    return { l, seen };
  };

  for (const [what, entry, why] of KEPT) test(`leaves the idle watchdog of a machine ${what}, says so once, and dials nothing`, async () => {
    register({ ...entry, watchdogVersion: 3 });
    const { l, seen } = links();
    await l.tick(); await l.tick();
    expect(seen).toMatchObject({ rewritten: 0, linked: 0, logs: [expect.stringContaining(why)] });
    expect(dialed).toBe(0);
    l.closeAll("done");
  });

  test("still links to one whose watchdog is new enough", async () => {
    register({ ...KEPT[0][1], watchdogVersion: 4 });
    const { l, seen } = links();
    await l.tick();
    expect(seen).toMatchObject({ rewritten: 0, linked: 1 });
    l.closeAll("done");
  });

  test("updates an ordinary machine's watchdog and links, as before", async () => {
    register({ reservationReadAt: 1, watchdogVersion: 3 });
    const { l, seen } = links();
    await l.tick();
    expect(seen).toMatchObject({ rewritten: 1, linked: 1 });
    l.closeAll("done");
  });
});

describe("the Machines page's actions", () => {
  const page = () => {
    const calls: string[] = [], sent: any[] = [];
    const reports = new HostReports({
      runCast: async (a) => { calls.push(a.slice(0, 2).join(" ")); return { code: 0, stdout: a[1] === "report" ? JSON.stringify([{ host_device_id: "dev-1", report: { state: "running" } }]) : "done", stderr: "" }; },
      report: async (_id, r) => { sent.push(structuredClone(r)); }, hostIdForDevice: () => "i-1", log: () => {}, reservations: offline,
    });
    const act = (action: "setup" | "image" | "sleep" | "wake" | "delete_image") => reports.act({ host_device_id: "dev-1", action, image_id: "ami-0a" });
    return { act, calls, sent };
  };

  for (const [what, entry, why] of KEPT) test(`on a machine ${what}: setup and image are refused and the page shows why; sleep, wake and deleting an image are not`, async () => {
    register(entry);
    for (const action of ["setup", "image"] as const) {
      const { act, calls, sent } = page();
      await expect(act(action)).rejects.toThrow(why);
      expect(calls).toEqual(["hosts report"]);
      expect(sent.at(-1).last_action).toMatchObject({ action, status: "failed", detail: expect.stringContaining(why) });
    }
    for (const action of ["sleep", "wake", "delete_image"] as const) expect(await page().act(action)).toBe("done");
  });

  test("on an ordinary machine: all run", async () => {
    ordinary();
    for (const action of ["setup", "image", "sleep", "wake"] as const) {
      const { act, calls } = page();
      expect(await act(action)).toBe("done");
      expect(calls).toContain(`hosts ${action}`);
    }
  });
});
