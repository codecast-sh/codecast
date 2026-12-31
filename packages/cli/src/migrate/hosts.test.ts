// Asking a host which machine it is starts it, so one kept for its records or switched off has to be ruled out first.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Command } from "commander";
import { anyApi } from "convex/server";
import { toRemoteHost, type CloudHost } from "../browser/cloudHost.js";
import type { HostDeviceRow } from "../hosts/adopt.js";
import { registerMigrateCommandWith } from "./cli.js";
import { HOST_DEPS, hostResolver } from "./hosts.js";

const HOLDS = [["records, until lifted", "Kept is kept for its records"], ["off: account blocked", "Kept is switched off on purpose"]] as const;
const cloud_host = (instance_id: string) => ({ managed_by: "laptop", instance_id, provider: "aws" as const });

/** Resolves `target` with these device rows and registry entries; each host answers with the id in `says`. */
async function resolve(target: string, rows: HostDeviceRow[], hosts: Array<{ id: string; deviceId?: string }>, says: Record<string, string> = {}) {
  const started: string[] = [];
  const identity = async (h: { id: string }) => says[h.id];
  const deps = {
    devices: async () => rows, readHosts: () => hosts, toRemoteHost: () => ({}), learnHostDeviceId: identity, confirmHostDeviceId: identity,
    ensureUp: async (h: { id: string }) => { started.push(h.id); return h; },
    adoptHostForDevice: async () => { throw new Error("not registered"); },
  } as unknown as typeof HOST_DEPS;
  const answer = await hostResolver(() => {}, async () => true, deps)(target).then((r) => r.cloud.id, (e: Error) => e.message);
  return { answer, started };
}

test("looking for a host starts no held one, whichever of its device ids is held or asked for", async () => {
  for (const [reserved_for, why] of HOLDS) {
    const kept = { device_id: "kept", label: "Kept", is_remote: true, reserved_for, cloud_host: cloud_host("i-kept") };
    const again = { ...kept, device_id: "again", label: "Again", reserved_for: undefined };
    const open = { device_id: "open", label: "Open", is_remote: true, cloud_host: cloud_host("i-open") };
    const says = { "i-kept": "again", "i-open": "open" };
    // Neither entry has learned its device id: the open one is found by its row, and the held one is left alone.
    expect(await resolve("open", [kept, open], [{ id: "i-kept" }, { id: "i-open" }], says)).toEqual({ answer: "i-open", started: ["i-open"] });
    for (const hosts of [[{ id: "i-kept" }], [{ id: "i-kept", deviceId: "again" }], []]) for (const target of ["kept", "again"]) {
      expect(await resolve(target, [kept, again], hosts, says)).toEqual({ answer: expect.stringContaining(why), started: [] });
    }
    // A held machine whose row does not name its instance could be any host here.
    const unnamed = { ...kept, cloud_host: null };
    expect(await resolve("open", [unnamed, { ...open, cloud_host: null }], [{ id: "i-1" }, { id: "i-open" }], says)).toEqual({ answer: "not registered", started: [] });
  }
});

test("with no row to go by, only the hosts no row names are asked", async () => {
  const other = { device_id: "other", is_remote: true, cloud_host: cloud_host("i-other") };
  expect(await resolve("open", [other, { device_id: "open", is_remote: true }], [{ id: "i-other" }, { id: "i-open" }], { "i-open": "open" })).toEqual({ answer: "i-open", started: ["i-open", "i-open"] });
});

// ── reaching a host that may be up already ──
const registered = { id: "i-1", provider: "aws", user: "ubuntu", keyPath: "/k", address: "10.0.0.1", deviceId: "box" } as unknown as CloudHost;

function world(opts: { answers?: string; online?: boolean; failFirst?: boolean; rows?: HostDeviceRow[] }) {
  const ups: unknown[] = [];
  let asked = 0;
  const resolve = hostResolver(() => {}, async () => opts.online ?? true, {
    devices: async () => opts.rows ?? [], readHosts: () => [registered], toRemoteHost, learnHostDeviceId: async () => "box", confirmHostDeviceId: async () => "box",
    adoptHostForDevice: async () => { throw new Error("not registered"); },
    readHostDeviceId: () => { asked++; return opts.answers; },
    ensureUp: async (h, _p, _ph, o) => {
      ups.push(o?.runningAt);
      if (opts.failFirst && ups.length === 1) throw new Error("no route");
      return h;
    },
  });
  return { resolve, ups, asked: () => asked };
}

describe("hostResolver", () => {
  test("an online host that answers at its known address is reached without asking the provider to start it", async () => {
    const w = world({ answers: "box" });
    expect((await w.resolve("box")).host.address).toBe("10.0.0.1");
    expect(w.ups).toEqual(["10.0.0.1"]);
  });

  test("a held host is not asked who it is, online or not", async () => {
    for (const [reserved_for, why] of HOLDS) {
      const w = world({ answers: "box", rows: [{ device_id: "box", label: "Kept", is_remote: true, reserved_for }] });
      await expect(w.resolve("box")).rejects.toThrow(why);
      expect([w.asked(), w.ups]).toEqual([0, []]);
    }
  });

  test("another machine at the old address, or no answer, goes through the provider", async () => {
    for (const answers of ["someone-else", undefined]) {
      const w = world({ answers });
      await w.resolve("box");
      expect(w.ups).toEqual([undefined]);
    }
  });

  test("a sleeping host is not probed", async () => {
    const w = world({ answers: "box", online: false });
    await w.resolve("box");
    expect(w.asked()).toBe(0);
    expect(w.ups).toEqual([undefined]);
  });

  test("a step that needs a host already being woken joins that wake; a failed wake is tried again", async () => {
    const w = world({ answers: "box" });
    await Promise.all([w.resolve("box"), w.resolve("box")]);
    expect(w.ups).toHaveLength(1);
    const f = world({ online: false, failFirst: true });
    await expect(f.resolve("box")).rejects.toThrow("no route");
    await f.resolve("box");
    expect(f.ups).toHaveLength(2);
  });
});

const spies: Array<ReturnType<typeof spyOn>> = [];
beforeEach(() => { spies.push(spyOn(console, "error").mockImplementation(() => {}), spyOn(console, "log").mockImplementation(() => {})); });
afterEach(() => { for (const s of spies.splice(0)) s.mockRestore(); });

test("a rehearsal whose sessions are all skipped looks for no host", async () => {
  const looked: string[] = [];
  const client = {
    query: async () => [{ device_id: "kept", label: "Kept", is_remote: true, reserved_for: "off" }],
    mutation: async () => ({ rows: [], skipped: [{ conversation_id: "c1", reason: "Kept is switched off on purpose" }] }),
  };
  const program = new Command().exitOverride();
  registerMigrateCommandWith(program, {
    convexClient: async () => ({ client, token: "t", api: anyApi }),
    hostResolver: () => async (id: string) => { looked.push(id); throw new Error("started"); },
  } as never);
  await program.parseAsync(["migrate", "rehearse", "c1", "--to", "kept"], { from: "user" });
  expect(looked).toEqual([]);
  expect((console.error as any).mock.calls.flat().join("\n")).toContain("skip c1: Kept is switched off on purpose");
});
