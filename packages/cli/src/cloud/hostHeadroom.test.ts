import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FAKE_BOX, installFakeNamespace } from "../test-helpers/fakeNamespace";
import { policiesInScope, chooseCloudHost, CloudHostFull, headroomFromProbe, sizeFor, tooSmallFor, type Headroom, type HostChoiceDeps } from "./hostHeadroom";
import { placementStays } from "./cli";
import { defaultHostOf, writeHosts, type CloudHost } from "../browser/cloudHost";

const linux = (avail: number, swapTotal: number, swapFree: number, fullAvg60 = 0.5) =>
  `Linux\n---\nMemTotal: 3924688 kB\nMemAvailable: ${avail} kB\nSwapTotal: ${swapTotal} kB\nSwapFree: ${swapFree} kB\n---\nsome avg10=1.68 avg60=1.41 avg300=2.45 total=1\nfull avg10=1.23 avg60=${fullAvg60} avg300=1.82 total=1\n`;
const mac = (level: number) =>
  `Darwin\n---\nMach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 2000000.\nPages inactive: 400000.\nPages speculative: 1000.\nPages occupied by compressor: 0.\n---\nvm.swapusage: total = 0.00M  used = 0.00M  free = 0.00M  (encrypted)\nkern.memorystatus_vm_pressure_level: ${level}\nhw.memsize: 51539607552\n`;

test("a t3.medium with its swap full has no room, though 2 GB reads as available", () => {
  // The ubuntu host on 2026-10-14, minutes after five OOM kills.
  expect(headroomFromProbe(linux(2014028, 2097148, 123712))).toEqual({ fit: false, why: "swap 1.9 of 2.0 GB used", memoryAvailable: 2014028 * 1024, memoryTotal: 3924688 * 1024 });
});

test("memory stalls and low free memory each refuse; a calm host has room", () => {
  expect(headroomFromProbe(linux(3_000_000, 2097148, 2_000_000, 12)).why).toBe("memory pressure critical");
  // One session held back at its own soft limit, on a host with most of its memory free.
  expect(headroomFromProbe(linux(9_000_000, 0, 0, 40).replace("MemTotal: 3924688", "MemTotal: 16000000")).fit).toBe(true);
  expect(headroomFromProbe(linux(500_000, 0, 0)).why).toBe("0.5 GB of memory free");
  expect(headroomFromProbe(linux(3_000_000, 2097148, 2_000_000)).fit).toBe(true);
  expect(headroomFromProbe(mac(1)).fit).toBe(true);
  expect(headroomFromProbe(mac(4)).why).toBe("memory pressure critical");
});

const host = (id: string, extra: Partial<CloudHost> = {}): CloudHost => ({ id, provider: "aws", region: "r", user: "u", keyPath: "k", address: "1.2.3.4", deviceId: `dev-${id}`, ...extra });

function deps(hosts: CloudHost[], rooms: Record<string, Headroom>, asleep: string[] = [], runLeft: Record<string, number> = {}): HostChoiceDeps & { probed: string[] } {
  const probed: string[] = [];
  return {
    probed,
    resolve: (arg) => hosts.find((h) => h.id === arg) ?? hosts[0],
    hosts: () => hosts,
    state: (h) => (asleep.includes(h.id) ? "stopped" : "running"),
    runLeft: (h) => runLeft[h.id],
    probe: (h) => { probed.push(h.id); return rooms[h.id]; },
  };
}

test("an isolated placement moves to the awake host with the most room", () => {
  const d = deps([host("small"), host("asleep"), host("mid"), host("big")], {
    small: { fit: false, why: "swap 1.9 of 2.0 GB used" },
    mid: { fit: true, memoryAvailable: 8 * 1024 ** 3 },
    big: { fit: true, memoryAvailable: 30 * 1024 ** 3 },
  }, ["asleep"]);
  const said: string[] = [];
  const r = chooseCloudHost("small", (m) => said.push(m), { fallback: true }, d);
  expect(r).toEqual({ host: host("big"), moved: true, from: host("small"), why: "swap 1.9 of 2.0 GB used" });
  expect(d.probed).not.toContain("asleep");
  expect(said[0]).toContain("small has no room for another session (swap 1.9 of 2.0 GB used): placing on big instead");
});

test("the asked host keeps the session when it has room or is asleep", () => {
  expect(chooseCloudHost("a", () => {}, { fallback: true }, deps([host("a"), host("b")], { a: { fit: true, memoryAvailable: 6 * 1024 ** 3 } })).moved).toBe(false);
  const d = deps([host("a"), host("b")], {}, ["a"]);
  expect(chooseCloudHost("a", () => {}, { fallback: true }, d)).toEqual({ host: host("a"), moved: false });
  expect(d.probed).toEqual([]);
});

test("no room anywhere, or a shared checkout, fails at once with what is full", () => {
  const full = { fit: false, why: "memory pressure critical" };
  expect(() => chooseCloudHost("a", () => {}, { fallback: true }, deps([host("a"), host("b")], { a: full, b: full }))).toThrow("a has no room for another session (memory pressure critical), and no other awake cloud host has room");
  const d = deps([host("a"), host("b")], { a: full, b: { fit: true } });
  expect(() => chooseCloudHost("a", () => {}, { fallback: false }, d)).toThrow("a has no room for another session (memory pressure critical): free memory there");
  expect(d.probed).toEqual(["a"]);
});

const GB = 1024 ** 3;

test("a tight host hands new sessions to a roomier one, same platform first", () => {
  const linux2 = host("linux2"), mac = host("mac", { platform: "darwin" });
  const d = deps([host("tight"), linux2, mac], {
    tight: { fit: true, memoryAvailable: 2 * GB },
    linux2: { fit: true, memoryAvailable: 5 * GB },
    mac: { fit: true, memoryAvailable: 30 * GB },
  });
  const said: string[] = [];
  expect(chooseCloudHost("tight", (m) => said.push(m), { fallback: true }, d)).toEqual({ host: linux2, moved: true, from: host("tight"), why: "only 2.0 GB free" });
  expect(said[0]).toBe("tight is tight (only 2.0 GB free): placing on linux2 instead (5.0 GB free)");
});

test("a tight host keeps the session when nothing roomier is awake", () => {
  const d = deps([host("tight"), host("other")], { tight: { fit: true, memoryAvailable: 2 * GB }, other: { fit: true, memoryAvailable: 3 * GB } });
  expect(chooseCloudHost("tight", () => {}, { fallback: true }, d)).toEqual({ host: host("tight"), moved: false });
});

const full: Headroom = { fit: false, why: "swap 1.9 of 2.0 GB used" };

test("autoscale wakes a sleeping host before it launches one", () => {
  const nap = host("nap", { autoscaled: true });
  const d = deps([host("a"), nap], { a: full }, ["nap"]);
  const said: string[] = [];
  const r = chooseCloudHost("a", (m) => said.push(m), { fallback: true, autoscale: { template: host("a"), maxExtra: 2, size: "t3.2xlarge" } }, d);
  expect(r).toEqual({ host: nap, moved: true, from: host("a"), why: "swap 1.9 of 2.0 GB used" });
  expect(said[0]).toBe("a has no room for another session (swap 1.9 of 2.0 GB used): waking nap (autoscale)");
  // Without autoscale the sleeping host is left asleep.
  expect(() => chooseCloudHost("a", () => {}, { fallback: true }, d)).toThrow("no other awake cloud host has room");
});

test("a host whose setup never finished is neither used, woken nor the default, and still counts against the cap", () => {
  const half = host("half", { autoscaled: true, setupUnfinished: true });
  const plan = { template: host("a"), maxExtra: 1, size: "t3.xlarge" };
  const rooms: Record<string, Headroom> = { a: { fit: false, why: "swap full" }, half: { fit: true, memoryAvailable: 30 * 1024 ** 3 } };
  for (const asleep of [[], ["half"]]) {
    const d = deps([host("a"), half], rooms, asleep);
    expect(() => chooseCloudHost("a", () => {}, { fallback: true, autoscale: plan }, d)).toThrow("autoscale already added 1 of 1 hosts");
    expect(d.probed).not.toContain("half");
  }
  expect(defaultHostOf([half, host("b")]).id).toBe("b");
  expect(() => defaultHostOf([half])).toThrow("half: setup not finished");
  // Once provisioning finishes, the same host is woken.
  const done = { ...half, setupUnfinished: undefined };
  expect(chooseCloudHost("a", () => {}, { fallback: true, autoscale: plan }, deps([host("a"), done], rooms, ["half"])).host.id).toBe("half");
});

test("autoscale launches like the template under its cap, and says when the cap is reached", () => {
  const plan = { template: host("a"), maxExtra: 1, size: "t3.2xlarge" };
  const r = chooseCloudHost("a", () => {}, { fallback: true, autoscale: plan }, deps([host("a")], { a: full }));
  expect(r.launch).toEqual({ like: host("a"), size: "t3.2xlarge" });
  const added = host("auto1", { autoscaled: true });
  const busy = deps([host("a"), added], { a: full, auto1: full });
  expect(() => chooseCloudHost("a", () => {}, { fallback: true, autoscale: plan }, busy)).toThrow("autoscale already added 1 of 1 hosts");
});

test("a tight host that still fits keeps the session rather than waiting on a launch", () => {
  const d = deps([host("a")], { a: { fit: true, memoryAvailable: 2 * GB } });
  expect(chooseCloudHost("a", () => {}, { fallback: true, autoscale: { template: host("a"), maxExtra: 3, size: "t3.2xlarge" } }, d)).toEqual({ host: host("a"), moved: false });
});

const GiB = 1024 ** 3;
const need = { memoryBytes: 12 * GiB };

test("a host is measured against the memory the repo declares", () => {
  expect(headroomFromProbe(mac(1)).memoryTotal).toBe(48 * GiB);
  // The t3.medium of jx72f3a against codecast's need.
  expect(tooSmallFor({ memoryTotal: 3924688 * 1024 }, need)).toStartWith("it has 3.7 GB of memory and this repo needs 12.0 GB");
  // A 16 GB instance reports 15.3 GiB to the kernel and fits.
  expect(tooSmallFor({ memoryTotal: 15.3 * GiB }, need)).toBeUndefined();
  expect(tooSmallFor({ memoryTotal: 2 * GiB }, undefined)).toBeUndefined();
  expect(tooSmallFor({}, need)).toBeUndefined();
});

test("new hosts are sized to the need, never below the size asked for", () => {
  expect(sizeFor(need, "t3.2xlarge")).toBe("t3.2xlarge");
  expect(sizeFor({ memoryBytes: 40 * GiB }, "t3.2xlarge")).toBe("r7i.2xlarge");
  expect(sizeFor(undefined, "r7i.2xlarge")).toBe("r7i.2xlarge");
  // A policy saved before the memory floor names a size no longer offered: it gets the smallest offered.
  expect(sizeFor(undefined, "t3.large")).toBe("t3.2xlarge");
  expect(sizeFor(need, "t3.xlarge")).toBe("t3.2xlarge");
  // A need past every offered size gets the largest offered, never a size below the floor.
  expect(sizeFor({ memoryBytes: 128 * GiB }, "t3.2xlarge")).toBe("r7i.2xlarge");
  expect(sizeFor({ memoryBytes: 128 * GiB }, "t3.large")).toBe("r7i.2xlarge");
});

test("a host too small for the repo yields to one that fits, even with room of its own", () => {
  const d = deps([host("small"), host("big")], {
    small: { fit: true, memoryAvailable: 2 * GiB, memoryTotal: 3.7 * GiB },
    big: { fit: true, memoryAvailable: 6 * GiB, memoryTotal: 15.3 * GiB },
  });
  const r = chooseCloudHost("small", () => {}, { fallback: true, need }, d);
  expect(r.host.id).toBe("big");
  expect(r.why).toStartWith("too small: it has 3.7 GB");
  // A roomier host that is itself too small is no better.
  const d2 = deps([host("small"), host("other")], {
    small: { fit: true, memoryAvailable: 2 * GiB, memoryTotal: 3.7 * GiB },
    other: { fit: true, memoryAvailable: 5 * GiB, memoryTotal: 7.6 * GiB },
  });
  const said: string[] = [];
  const r2 = chooseCloudHost("small", (m) => said.push(m), { fallback: true, need }, d2);
  expect(r2).toMatchObject({ host: host("small"), moved: false });
  expect(r2.small).toStartWith("it has 3.7 GB");
  expect(said.at(-1)).toContain("placing there anyway");
});

test("autoscale requires confirmation before a legacy or repo-driven price increase", () => {
  const choose = (size: string, memory = 12) => chooseCloudHost("a", () => {}, {
    fallback: true, need: { memoryBytes: memory * GiB }, autoscale: { template: host("a"), maxExtra: 1, size },
  }, deps([host("a")], { a: full }));
  expect(() => choose("t3.large")).toThrow("confirm");
  expect(() => choose("t3.xlarge")).toThrow("confirm");
  expect(() => choose("t3.2xlarge", 40)).toThrow("confirm r7i.2xlarge at $0.5292/hour per host");
  expect(choose("r7i.2xlarge", 40).launch?.size).toBe("r7i.2xlarge");
});

test("autoscale launches a host big enough for the repo; a shared checkout lands with the reason", () => {
  const rooms = { small: { fit: true, memoryAvailable: 2 * GiB, memoryTotal: 3.7 * GiB } };
  const r = chooseCloudHost("small", () => {}, { fallback: true, need, autoscale: { template: host("small"), maxExtra: 1, size: "t3.2xlarge" } }, deps([host("small")], rooms));
  expect(r.launch?.size).toBe("t3.2xlarge");
  const shared = chooseCloudHost("small", () => {}, { fallback: false, need }, deps([host("small")], rooms));
  expect(shared).toMatchObject({ host: host("small"), moved: false });
  expect(shared.small).toContain("needs 12.0 GB");
});

test("a host reserved for one job is never the fallback, awake or asleep", () => {
  const roomy = { fit: true, memoryAvailable: 30 * 1024 ** 3 };
  const d = deps([host("full"), host("line", { reservedFor: "Acme line" }), host("line-asleep", { reservedFor: "Acme line" })], {
    full: { fit: false, why: "memory pressure critical" },
    line: roomy,
  }, ["line-asleep"]);
  expect(() => chooseCloudHost("full", () => {}, { fallback: true, autoscale: { maxExtra: 0, size: "small", template: host("full") } as any }, d)).toThrow("no other awake cloud host has room");
  expect(d.probed).toEqual(["full"]);
});

test("a host under 10 minutes from its run limit is treated as full, and never picked to move to", () => {
  const roomy: Headroom = { fit: true, memoryAvailable: 30 * GB };
  const ending = deps([host("a"), host("b")], { a: roomy, b: roomy }, [], { a: 9 });
  const said: string[] = [];
  expect(chooseCloudHost("a", (m) => said.push(m), { fallback: true }, ending)).toEqual({ host: host("b"), moved: true, from: host("a"), why: "reaches its run limit in 9 min" });
  expect(ending.probed).toEqual(["b"]);
  expect(said[0]).toContain("a has no room for another session (reaches its run limit in 9 min): placing on b instead");

  const roomier = deps([host("a"), host("limited"), host("plain")], { a: { fit: false, why: "full" }, limited: { fit: true, memoryAvailable: 30 * GB }, plain: { fit: true, memoryAvailable: 5 * GB } }, [], { limited: 3 });
  expect(chooseCloudHost("a", () => {}, { fallback: true }, roomier).host.id).toBe("plain");
  expect(roomier.probed).not.toContain("limited");
});

test("10 minutes left or more, no limit, or an unreadable start keeps the host", () => {
  const roomy: Headroom = { fit: true, memoryAvailable: 30 * GB };
  for (const left of [10, 240, undefined]) {
    const d = deps([host("a"), host("b")], { a: roomy, b: roomy }, [], left === undefined ? {} : { a: left });
    expect(chooseCloudHost("a", () => {}, { fallback: true }, d)).toEqual({ host: host("a"), moved: false });
  }
});

test("an ending host with nowhere to move is refused, and one with fallback off is refused too", () => {
  const d = deps([host("a")], { a: { fit: true } }, [], { a: 2 });
  expect(() => chooseCloudHost("a", () => {}, { fallback: true }, d)).toThrow("a has no room for another session (reaches its run limit in 2 min), and no other awake cloud host has room");
  expect(() => chooseCloudHost("a", () => {}, { fallback: false }, d)).toThrow("a has no room for another session (reaches its run limit in 2 min)");
});

test("a placement reads each host's state once, whether it asks for the state or the time left", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cast-headroom-"));
  const fake = installFakeNamespace(root);
  const saved = { HOME: process.env.HOME, FAKE_NS: process.env.FAKE_NS, CODECAST_DIR: process.env.CODECAST_DIR };
  Object.assign(process.env, { HOME: fake.home, FAKE_NS: fake.state, CODECAST_DIR: root });
  try {
    writeHosts([{ id: "box123", provider: "namespace", region: "iad", platform: "linux", user: "devbox", keyPath: "/k", address: "cast-box", proxyCommand: "/b/devbox ssh-proxy cast-box", maxRunMinutes: 240 }]);
    fake.set("devbox-list", JSON.stringify([FAKE_BOX]));
    fake.set("nsc-list", JSON.stringify([{ created_at: new Date(Date.now() - 235 * 60_000).toISOString() }]));
    expect(() => chooseCloudHost("box123", () => {}, { fallback: false })).toThrow("reaches its run limit in 4 min");
    expect(fake.calls().filter((c) => c[0] === "devbox")).toHaveLength(1);
    expect(fake.calls().filter((c) => c[0] === "nsc")).toHaveLength(1);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const refusal = (run: () => unknown): CloudHostFull => {
  try { run(); } catch (e) { if (e instanceof CloudHostFull) return e; throw e; }
  throw new Error("the host was not refused");
};

test("a named host that is full refuses, wakes and launches nothing, and lists the awake hosts with room", () => {
  const d = deps([host("full"), host("nap"), host("held", { reservedFor: "line" }), host("little"), host("mid"), host("big")], {
    full: { fit: false, why: "2.0 GB of memory free", memoryTotal: 32 * GB },
    little: { fit: true, memoryAvailable: 3 * GB, memoryTotal: 4 * GB },
    mid: { fit: true, memoryAvailable: 8 * GB, memoryTotal: 16 * GB },
    big: { fit: true, memoryAvailable: 20.5 * GB, memoryTotal: 32 * GB },
  }, ["nap"]);
  const e = refusal(() => chooseCloudHost("full", () => {}, { fallback: true, stay: "named", need: { memoryBytes: 6 * GB }, autoscale: { template: host("full"), maxExtra: 3, size: "t3.large" } }, d));
  expect(e.asked.id).toBe("full");
  expect(e.noRoom).toEqual({
    why: "2.0 GB of memory free", need: "6 GB",
    rooms: [{ host_id: "big", host_device_id: "dev-big", free_gb: 20 }, { host_id: "mid", host_device_id: "dev-mid", free_gb: 8 }],
  });
  expect(e.message).toBe("full has no room for another session: 2.0 GB of memory free, and this repository needs 6 GB. Room now: big, mid.");
  expect(d.probed).not.toContain("nap");
  expect(d.probed).not.toContain("held");
});

test("a named host keeps the session while it has any room, and is woken when asleep", () => {
  const d = deps([host("tight"), host("big")], { tight: { fit: true, memoryAvailable: 2 * GB }, big: { fit: true, memoryAvailable: 30 * GB } });
  expect(chooseCloudHost("tight", () => {}, { fallback: true, stay: "named" }, d)).toMatchObject({ host: { id: "tight" }, moved: false });
  expect(d.probed).toEqual(["tight"]);
  expect(chooseCloudHost("tight", () => {}, { fallback: true, stay: "named" }, deps([host("tight"), host("big")], {}, ["tight"]))).toEqual({ host: host("tight"), moved: false });
});

test("a full default moves with a clean checkout and stops with a changed one; the same start named never moves", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "stay-"));
  try {
    const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.t", ...a], { stdio: "ignore" });
    git("init", "-q");
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
    git("add", ".");
    git("commit", "-qm", "one");
    const place = (isDefault: boolean, from: "checkout" | "origin_main" = "checkout", poolPicked = false) => chooseCloudHost("full", () => {}, { fallback: true, stay: placementStays(isDefault, from, repo, poolPicked) }, deps([host("full"), host("big")], {
      full: { fit: false, why: "swap 1.9 of 2.0 GB used" }, big: { fit: true, memoryAvailable: 30 * GB },
    }));
    expect(place(true)).toMatchObject({ host: { id: "big" }, moved: true, from: { id: "full" } });
    expect(refusal(() => place(false)).noRoom.changes).toBeUndefined();
    fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
    const e = refusal(() => place(true));
    expect(e.noRoom).toEqual({ why: "swap 1.9 of 2.0 GB used", changes: true, rooms: [{ host_id: "big", host_device_id: "dev-big", free_gb: 30 }] });
    expect(e.message).toContain("uncommitted changes, so it was not moved");
    // Whoever picked a pool chose every machine in it, so the changes go along; a named machine is still binding.
    expect(place(true, "checkout", true)).toMatchObject({ host: { id: "big" }, moved: true });
    expect(() => place(false, "checkout", true)).toThrow();
    // A start from origin/main brings none of them.
    expect(place(true, "origin_main").moved).toBe(true);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  // A folder git cannot read is not known to be clean.
  expect(placementStays(true, "checkout", path.join(os.tmpdir(), "no-such-checkout"))).toBe("changes");
});

test("fallback never probes or wakes another pool", () => {
  const d = deps([host("full"), host("outside"), host("sleeping")], {
    full: { fit: false, why: "busy" }, outside: { fit: true },
  }, ["sleeping"]);
  const autoscale = { template: host("full"), maxExtra: 1, size: "t3.2xlarge" };
  const pick = chooseCloudHost("full", () => {}, { fallback: true, autoscale, eligible: new Set(["dev-full"]) }, d);
  expect(pick.launch?.like.id).toBe("full");
  expect(d.probed).toEqual(["full"]);
});

test("the autoscale cap is per pool: another pool's added hosts leave it free, an unfiled one does not", () => {
  const roster = [host("full"), { ...host("extra"), autoscaled: true }];
  const autoscale = { template: roster[0]!, maxExtra: 1, size: "t3.2xlarge" };
  const pick = (otherPools: string[]) => chooseCloudHost("full", () => {}, { fallback: true, autoscale, eligible: new Set(["dev-full"]), otherPools: new Set(otherPools) }, deps(roster, { full: { fit: false, why: "busy" } }, []));
  expect(pick(["dev-extra"]).launch?.like.id).toBe("full");
  expect(() => pick([])).toThrow("already added 1 of 1");
});

test("a session outside a pool never launches from the pool's template, so the pool's cap holds", () => {
  const policies = [{ device_id: "dev-pooled" }, { device_id: "dev-free" }];
  // On a host in no pool, of the pool's team: the pool's hosts are eligible, and in another pool than the session.
  expect(policiesInScope(policies, { eligible: new Set(["dev-pooled", "dev-free"]), otherPools: new Set(["dev-pooled"]) })).toEqual([{ device_id: "dev-free" }]);
  expect(policiesInScope(policies, { eligible: new Set(["dev-pooled"]), otherPools: new Set() })).toEqual([{ device_id: "dev-pooled" }]);
  expect(policiesInScope(policies, {})).toEqual(policies);
});
