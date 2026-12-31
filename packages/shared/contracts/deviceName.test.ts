import { describe, expect, it } from "bun:test";
import { compareMachineChips, deviceDisplayName, deviceKindLabel, deviceOwnName, distinctDeviceNames, listedDeviceNames, machinePools, nextPoolHostName, isCloudAssignedHostname, isRemoteHost } from "./deviceName";

describe("deviceDisplayName", () => {
  it("shows a laptop by its hostname without the OS prefix and .local", () => {
    expect(deviceDisplayName({ label: "macOS - MacBook-Pro-4.local", platform: "darwin" })).toBe("MacBook-Pro-4");
    expect(deviceDisplayName({ label: "Linux - Anduril", platform: "linux", is_remote: false })).toBe("Anduril");
  });

  it("names an AWS instance by kind instead of its private-IP hostname", () => {
    expect(
      deviceDisplayName({ label: "macOS - ip-172-31-29-242.us-east-2.compute.internal", platform: "darwin", is_remote: false }),
    ).toBe("AWS Mac");
    expect(deviceDisplayName({ label: "Linux - ip-172-31-40-243", platform: "linux", is_remote: false })).toBe("AWS Linux");
    expect(deviceDisplayName({ label: "ip-10-0-0-1", platform: "win32" })).toBe("AWS Windows");
  });

  it("shows a name a person set ahead of the cloud host's name and the hostname", () => {
    const host = { label: "Linux - ip-172-31-34-114", platform: "linux", is_remote: true, cloud_host: { name: "union-line-1" } };
    expect(deviceDisplayName({ ...host, display_name: "Work box" })).toBe("Work box");
    expect(deviceDisplayName({ ...host, display_name: "  " })).toBe("Union Line 1");
    expect(deviceDisplayName({ label: "macOS - MacBook-Pro-4.local", platform: "darwin", display_name: "Desk" })).toBe("Desk");
  });

  it("names a cloud host by its own name when its laptop reports one, so eight hosts read apart", () => {
    const host = { label: "Linux - ip-172-31-34-114", platform: "linux", is_remote: true };
    expect(deviceDisplayName({ ...host, cloud_host: { name: "union-line-1" } })).toBe("Union Line 1");
    expect(deviceDisplayName({ ...host, cloud_host: { name: "codecast-ci-2" } })).toBe("Codecast CI 2");
    expect(deviceDisplayName({ ...host, cloud_host: { name: "worker-4" } })).toBe("Worker 4");
    expect(deviceDisplayName({ ...host, cloud_host: { name: "codecast-linux-24c732" } })).toBe("codecast-linux-24c732");
    expect(deviceDisplayName({ ...host, cloud_host: { name: "  " } })).toBe("Cloud Linux");
    expect(deviceDisplayName({ ...host, cloud_host: null })).toBe("Cloud Linux");
  });

  it("does not mistake a real name that starts with ip- for an AWS hostname", () => {
    expect(deviceDisplayName({ label: "Linux - ip-man", platform: "linux" })).toBe("ip-man");
    expect(deviceDisplayName({ label: "Linux - ip-172-31", platform: "linux" })).toBe("ip-172-31");
  });

  it("shows a named remote Mac by its real name and generated remote hosts by kind", () => {
    expect(deviceDisplayName({ label: "macOS - InterGalactic", platform: "darwin", is_remote: true })).toBe("InterGalactic");
    expect(deviceDisplayName({ label: "Linux - ip-172-31-40-243", platform: "linux", is_remote: true })).toBe("Cloud Linux");
    expect(deviceDisplayName({ label: "macOS - 36563bd2-ab96", platform: "darwin", is_remote: true })).toBe("Cloud Mac");
    expect(deviceDisplayName({ label: "macOS - 36563bd2-ab96-4045-8aec-894b84a2f66c.local", platform: "darwin", is_remote: true })).toBe("Cloud Mac");
    expect(deviceDisplayName({ label: "macOS - ip-172-31-29-242.us-east-2.compute.internal", platform: "darwin", is_remote: true })).toBe("Cloud Mac");
  });

  it("falls back to the raw label and handles a missing device", () => {
    expect(deviceDisplayName({ label: "macOS - ", platform: "darwin" })).toBe("macOS - ");
    expect(deviceDisplayName(null)).toBe("Unknown device");
  });
});

describe("isCloudAssignedHostname / isRemoteHost", () => {
  it("treats AWS ip-*, grok-bot-vm and htch-runtime hostnames as cloud boxes", () => {
    expect(isCloudAssignedHostname("Linux - grok-bot-vm-2307902")).toBe(true);
    expect(isCloudAssignedHostname("Linux - ip-172-31-40-243")).toBe(true);
    expect(isCloudAssignedHostname("macOS - ip-172-31-29-242.us-east-2.compute.internal")).toBe(true);
    expect(isCloudAssignedHostname("Linux - htch-runtime")).toBe(true);
    expect(isCloudAssignedHostname("Linux - htch-runtime-4f21")).toBe(true);
    expect(isCloudAssignedHostname("Linux - Anduril")).toBe(false);
    expect(isCloudAssignedHostname("macOS - MacBook-Pro-4.local")).toBe(false);
    expect(isCloudAssignedHostname("Linux - ip-man")).toBe(false);
  });

  it("counts a flagged remote and an unflagged cloud hostname as a remote host", () => {
    expect(isRemoteHost({ is_remote: true, label: "Mac-mini" })).toBe(true);
    expect(isRemoteHost({ is_remote: false, label: "Linux - grok-bot-vm-2307902" })).toBe(true);
    expect(isRemoteHost({ is_remote: false, label: "Linux - htch-runtime" })).toBe(true);
    expect(isRemoteHost({ is_remote: false, label: "Linux - Anduril" })).toBe(false);
    expect(isRemoteHost({ label: "MacBook" })).toBe(false);
  });
});

describe("deviceKindLabel", () => {
  it("does not read the win inside darwin as Windows", () => {
    expect(deviceKindLabel({ label: "", platform: "darwin" })).toBe("Mac");
    expect(deviceKindLabel({ label: "", platform: "win32" })).toBe("Windows");
    expect(deviceKindLabel({ label: "", platform: "linux", is_remote: true })).toBe("Remote");
  });
});

describe("compareMachineChips", () => {
  it("puts the machines you sit at before cloud-named hosts that never set is_remote", () => {
    const devices = [
      { label: "Linux - htch-runtime", platform: "linux", is_remote: false },
      { label: "Linux - grok-bot-vm-23079abc", platform: "linux", is_remote: false },
      { label: "macOS - MacBook-Pro.local", platform: "darwin", is_remote: false },
      { label: "Linux - ip-10-0-0-1", platform: "linux", is_remote: true },
    ];
    expect([...devices].sort(compareMachineChips).map(deviceDisplayName)).toEqual([
      "MacBook-Pro", "Cloud Linux", "grok-bot-vm-23079abc", "htch-runtime",
    ]);
  });

  it("orders same-named hosts live first, then the offline ones most recently seen first", () => {
    const host = (id: string, online: boolean, last_seen: number) => ({ id, label: "Linux - ip-10-0-0-1", platform: "linux", is_remote: true, online, last_seen });
    const devices = [host("dead-long", false, 1), host("asleep", false, 50), host("live", true, 10)];
    expect([...devices].sort(compareMachineChips).map((d) => d.id)).toEqual(["live", "asleep", "dead-long"]);
  });
});

describe("distinctDeviceNames", () => {
  it("adds the hostname only where two machines would read the same", () => {
    const cloud = (id: string, host: string) => ({ device_id: id, label: `Linux - ${host}`, platform: "linux", is_remote: true, hostname: host });
    const names = distinctDeviceNames([
      { device_id: "mac", label: "macOS - MacBook-Pro-182.local", platform: "darwin" },
      { device_id: "a", label: "Linux - ip-172-31-34-114", platform: "linux", is_remote: true, hostname: "ip-172-31-34-114.us-west-2.compute.internal" },
      cloud("b", "ip-172-31-40-243"),
      cloud("c", "grok-bot-vm-1"),
    ]);
    expect(names.get("mac")).toEqual({ name: "MacBook-Pro-182" });
    expect(names.get("a")!.name).toBe(names.get("b")!.name);
    expect(names.get("a")!.host).toBe("ip-172-31-34-114");
    expect(names.get("b")!.host).toBe("ip-172-31-40-243");
  });
});

describe("listedDeviceNames", () => {
  const mini = (device_id: string, hostname = "Mac-mini") => ({ device_id, label: "macOS - Mac-mini", hostname, platform: "darwin" });
  it("rows that share a name and a hostname fall back to a short machine id", () => {
    const names = listedDeviceNames([mini("6ebf36a73ebbd46f"), mini("965fa002dd353cd5")]);
    expect(names.get("6ebf36a73ebbd46f")).toEqual({ name: "Mac-mini", host: "6ebf36" });
    expect(names.get("965fa002dd353cd5")).toEqual({ name: "Mac-mini", host: "965fa0" });
  });
  it("a hostname that tells them apart is kept, and a lone name stays bare", () => {
    const names = listedDeviceNames([mini("a1", "office-mini"), mini("b2", "Mac-mini"), { device_id: "c3", label: "Linux - union-team-armen", platform: "linux" }]);
    expect(names.get("a1")).toEqual({ name: "Mac-mini", host: "office-mini" });
    expect(names.get("c3")).toEqual({ name: "union-team-armen" });
  });
});

describe("deviceOwnName", () => {
  it("a name that is the machine's own comes back as shown", () => {
    expect(deviceOwnName({ label: "macOS - Mac-mini", platform: "darwin", is_remote: true })).toBe("Mac-mini");
    expect(deviceOwnName({ label: "macOS - mini.corp.internal", platform: "darwin", is_remote: true })).toBe("mini");
    expect(deviceOwnName({ label: "Linux - ip-10-0-0-9", platform: "linux", is_remote: true, cloud_host: { name: "union-line-1" } })).toBe("Union Line 1");
    expect(deviceOwnName({ label: "Linux - ip-10-0-0-9", platform: "linux", display_name: "Work box" })).toBe("Work box");
  });

  it("a name generated from the machine's kind is not its own", () => {
    expect(deviceOwnName({ label: "Linux - ip-10-0-0-9", platform: "linux", is_remote: true })).toBeUndefined();
    expect(deviceOwnName({ label: "Linux - ip-10-0-0-9", platform: "linux" })).toBeUndefined();
    expect(deviceOwnName({ label: "macOS - 6f1c2a3b-1234-5678-9abc-def012345678", platform: "darwin", is_remote: true })).toBeUndefined();
  });
});

describe("machine pools", () => {
  const m = (device_id: string, name: string, over: object = {}) => ({ device_id, label: "Linux - ip-10-0-0-9", platform: "linux", is_remote: true, display_name: name, ...over });

  it("numbers the next machine past every known one, in either spelling", () => {
    expect(nextPoolHostName("codecast-worker", [])).toBe("codecast-worker-1");
    expect(nextPoolHostName("codecast-worker", ["Codecast Worker 8", "codecast-worker-4", "codecast-browser", "codecast-worker-x", null])).toBe("codecast-worker-9");
    expect(nextPoolHostName("union-mac", ["Union Mac 1 Intern", "Union Machine 7"])).toBe("union-mac-2");
  });

  it("files each machine by its numbered name, in number order", () => {
    const { computers, pools } = machinePools([
      m("w10", "Codecast Worker 10"), m("w2", "Codecast Worker 2"),
      m("new", "", { cloud_host: { name: "codecast-worker-11" } }),
      m("mac", "Ashot Main Mac", { is_remote: false, platform: "darwin", label: "macOS - MacBook-Pro" }),
      m("i", "Union Mac 1 Intern", { is_remote: false }), m("a", "Union Mac 1 Admin", { is_remote: false }),
    ]);
    expect(computers.map((d) => d.device_id)).toEqual(["mac"]);
    expect(pools.map((p) => [p.name, p.machines.map((d) => d.device_id)])).toEqual([["Codecast Worker", ["w2", "w10", "new"]], ["Union Mac", ["a", "i"]]]);
  });

  it("a pool set for a team gathers its machines, and an unfiled one numbered with its name", () => {
    const set = { routing_pool: { team: "t1", name: "Codecast Worker" } };
    const { computers, pools } = machinePools([
      m("w1", "Codecast Worker 1", set), m("w2", "Codecast Worker 2"), m("mac", "Desk", { is_remote: false, platform: "darwin", ...set }),
      m("u1", "Union Worker 1"),
    ]);
    expect(computers).toEqual([]);
    expect(pools.map((p) => [p.name, p.team, p.machines.map((d) => d.device_id)])).toEqual([["Codecast Worker", "t1", ["w1", "w2", "mac"]], ["Union Worker", undefined, ["u1"]]]);
  });

  it("two laptops whose names carry a number stay computers; beside a remote machine they are a pool", () => {
    const laptop = (id: string, name: string) => m(id, name, { is_remote: false, platform: "darwin", label: "macOS - MacBook-Pro" });
    const laptops = [laptop("a14", "MacBook Pro 14"), laptop("b16", "MacBook Pro 16"), laptop("c16", "MacBook Pro 16")];
    expect(machinePools(laptops)).toEqual({ computers: laptops, pools: [] });
    expect(machinePools([laptop("u1", "Union Mac 1"), m("u2", "Union Mac 2", { platform: "darwin" })]).pools.map((p) => p.machines.length)).toEqual([2]);
  });

  it("a short-lived CI machine joins its repository's pool, and a lone numbered laptop stays a computer", () => {
    const { computers, pools } = machinePools([
      m("ci1", "Codecast CI 1", { reserved_for: "ci: acme/app pool (pl-1)" }), m("spot", "", { reserved_for: "ci: acme/app pool" }),
      m("other", "", { reserved_for: "ci: acme/site pool" }), m("box", ""), m("mbp", "MacBook Pro 2", { is_remote: false, platform: "darwin", label: "macOS - MacBook-Pro-2" }),
    ]);
    expect(computers.map((d) => d.device_id)).toEqual(["mbp"]);
    expect(Object.fromEntries(pools.map((p) => [p.name, p.machines.map((d) => d.device_id).sort()]))).toEqual({ CI: ["other"], Cloud: ["box"], "Codecast CI": ["ci1", "spot"] });
  });
});
