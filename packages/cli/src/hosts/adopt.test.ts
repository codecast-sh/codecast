import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { registerHostRmCommand } from "./rmCommand.js";
import { readHosts, writeHosts } from "../browser/cloudHost.js";
import { adoptForCheck, adoptHostForDevice, currentCheckHosts, noAwsAccess, readCheckHosts, removeCheckHost, saveCheckHost, type AdoptDeps, type CheckAdoptDeps, type HostDeviceRow } from "./adopt.js";
import { AwsCliFailed } from "./providers/aws.js";

const devices: HostDeviceRow[] = [
  { device_id: "laptop-2", label: "MacBook-Pro-2" },
  { device_id: "host-1", label: "Linux - host", cloud_host: { managed_by: "laptop-2", instance_id: "i-not-registered-here", provider: "aws", region: "us-west-2" } },
  { device_id: "host-2", label: "Mac host", cloud_host: { managed_by: "laptop-2", instance_id: "i-mac", provider: "scaleway-mac" } },
  { device_id: "host-3", label: "Silent host" },
];

function deps(calls: any[]): AdoptDeps {
  return {
    devices: async () => devices,
    key: () => ({ path: "/tmp/mine", pub: "ssh-ed25519 AAAA mine" }),
    up: (async (host: any, _p: any, _ph: any, opts: any) => { calls.push({ host, opts }); return { ...host, address: "1.2.3.4" }; }) as any,
    upsert: (h) => calls.push({ upsert: h }),
  };
}

describe("adoptHostForDevice", () => {
  test("registers a host another machine launched, letting this machine's key in", async () => {
    const calls: any[] = [];
    const host = await adoptHostForDevice("host-1", () => {}, deps(calls));
    expect(host).toMatchObject({ id: "i-not-registered-here", provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/tmp/mine", deviceId: "host-1", address: "1.2.3.4" });
    expect(calls[0].opts).toEqual({ grantKey: "ssh-ed25519 AAAA mine" });
    expect(calls[1].upsert).toMatchObject({ id: "i-not-registered-here", deviceId: "host-1", keyPath: "/tmp/mine" });
  });

  test("names the launching machine when the provider cannot let another key in", async () => {
    await expect(adoptHostForDevice("host-2", () => {}, deps([]))).rejects.toThrow(/only MacBook-Pro-2, which launched it, holds its key/);
  });

  test("says so when the host never reported which machine it is", async () => {
    await expect(adoptHostForDevice("host-3", () => {}, deps([]))).rejects.toThrow(/has not reported which cloud machine/);
  });
});

describe("adoptForCheck: a machine with no host, or none with room, adds one of the same person's", () => {
  const row = (id: string, over: Partial<HostDeviceRow["cloud_host"] & {}> = {}, dev: Partial<HostDeviceRow> = {}): HostDeviceRow =>
    ({ device_id: id, label: id, cloud_host: { managed_by: "laptop", instance_id: `i-${id}`, provider: "aws", state: "running", ...over }, ...dev });
  function check(rows: HostDeviceRow[], over: Partial<CheckAdoptDeps> = {}) {
    const calls: any[] = [];
    const d: CheckAdoptDeps = {
      ...deps(calls), devices: async () => [{ device_id: "me", label: "home-mac" }, ...rows], self: () => "me", registered: () => [], removed: () => [],
      look: () => ({ state: "running", address: "1.2.3.4", mac: false, sshOpen: true }), grant: (h) => calls.push({ grant: h.id }), ...over,
    };
    return { calls, run: (have?: string[], signal?: AbortSignal) => adoptForCheck(() => {}, { have, signal }, d), upserts: () => calls.filter((c) => c.upsert).map((c) => c.upsert.id) };
  }

  test("registers one running host, and names the machine and the host", async () => {
    const c = check([row("a"), row("b")]);
    expect(await c.run()).toEqual({ adopted: { machine: "home-mac", host: "a (i-a)", id: "i-a" } });
    expect(c.upserts()).toEqual(["i-a"]);
    // Reached where it already runs: never started or rebooted to get in.
    expect(c.calls.find((x) => x.opts).opts).toEqual({ grantKey: "ssh-ed25519 AAAA mine", runningAt: "1.2.3.4" });
  });

  test("one it already looked at, has registered or was told to drop is never offered again", async () => {
    const rows = [row("a"), row("b"), row("c"), row("d")];
    const c = check(rows, { registered: () => [{ id: "i-b" }] as any, removed: () => ["i-c"] });
    expect((await c.run(["i-a"])).adopted?.id).toBe("i-d");
    expect((await c.run(["i-a", "i-d"])).why).toBe("none of your other machines is another running AWS host open to checks");
  });

  test("a check whose answer no longer matters puts no key on a host it had begun to look at", async () => {
    const over = new AbortController();
    const c = check([row("a")], { look: () => { over.abort(); return { state: "running", address: "1.2.3.4", mac: false, sshOpen: true }; } });
    expect(await c.run([], over.signal)).toEqual({});
    expect(c.calls).toEqual([]);
  });

  test("noOther only once every machine open to checks was looked at or can never take one; a failure that may pass is not that", async () => {
    const aws = (code: string) => () => { throw new AwsCliFailed(`An error occurred (${code}) when calling the DescribeInstances operation: no`); };
    const at = (over: object) => () => ({ state: "running" as const, address: "1.2.3.4", mac: false, sshOpen: true, ...over });
    const said = async (rows: HostDeviceRow[], over: Partial<CheckAdoptDeps> = {}, have: string[] = ["i-a"]) => (await check(rows, over).run(have)).noOther ?? false;
    expect(await said([row("a")])).toBe(true);
    expect(await said([], {}, [])).toBe(true);
    expect(await said([row("a"), row("b")], { removed: () => ["i-b"] })).toBe(true);
    expect(await said([row("a"), row("b", {}, { reserved_for: "CI" })])).toBe(true);
    // A registered host is one Check looks at itself, unless it is a Mac.
    for (const platform of ["darwin", "linux"] as const) expect(await said([row("a"), row("b")], { registered: () => [{ id: "i-b", platform }] as any })).toBe(platform === "darwin");
    for (const never of [{ mac: true }, { sshOpen: false }, { state: "missing" as const, address: undefined }]) expect(await said([row("a"), row("b")], { look: at(never) })).toBe(true);

    expect(await said([row("a")], { devices: async () => { throw new Error("offline"); } })).toBe(false);
    for (const code of ["RequestLimitExceeded", "UnauthorizedOperation"]) expect(await said([row("a"), row("b")], { look: aws(code) })).toBe(false);
    expect(await said([row("a"), row("b")], { grant: () => { throw new Error("no"); } })).toBe(false);
    expect(await said([row("a"), row("b")], { look: at({ state: "stopped" }) })).toBe(false);
    expect(await said([row("a"), row("b", { state: "stopped" })])).toBe(false);
    // One saved for checks that went silent is not in `have`, whatever became of it.
    expect(await said([row("a"), row("b")], { up: (async () => { throw new Error("no answer"); }) as never })).toBe(false);
  });

  test("with no AWS access it stops at the first host, touches nothing, and says so without AWS's own words", async () => {
    const denied = () => { throw new AwsCliFailed("An error occurred (UnauthorizedOperation) when calling the DescribeInstances operation: User: arn:aws:iam::123456789012:user/jo is not authorized"); };
    for (const over of [{ look: denied }, { grant: denied }]) {
      const c = check([row("a"), row("b")], over);
      expect(await c.run()).toEqual({ why: "this machine has no AWS access to add one (UnauthorizedOperation)" });
      expect(c.calls).toEqual([]);
    }
    expect(noAwsAccess("the aws CLI is not installed (or not on any known PATH) on this machine")).toBe("the aws CLI is not installed");
    expect(noAwsAccess("Unable to locate credentials. You can configure credentials by running \"aws configure\".")).toBe("no credentials");
  });

  test("leaves alone itself, a reserved host, a stopped one, another provider's, and one it would have to open or that is not there", async () => {
    const skipped = check([row("me"), row("r", {}, { reserved_for: "CI" }), row("s", { state: "stopped" }), row("m", { provider: "scaleway-mac" })]);
    expect((await skipped.run()).why).toContain("none of your other machines is a running AWS host");
    expect(skipped.calls).toEqual([]);
    for (const [look, why] of [
      [{ state: "running", mac: false, sshOpen: false }, "a does not admit SSH from here"],
      [{ state: "stopped", mac: false, sshOpen: true }, "a is stopped"],
      [{ state: "missing", mac: false, sshOpen: false }, "a is not in the AWS account this machine reaches"],
      [{ state: "running", mac: true, sshOpen: true }, "a is a Mac"],
    ] as const) {
      const c = check([row("a")], { look: () => look });
      const r = await c.run();
      expect([r.why, r.adopted]).toEqual([why, undefined]);
      expect(c.calls).toEqual([]);
    }
  });

  test("AWS refusing one host, or one call timing out, moves on to the next", async () => {
    for (const [message, said] of [
      ["An error occurred (EC2InstanceUnavailableException) when calling the SendSSHPublicKey operation: not ready", "EC2InstanceUnavailableException"],
      ["An error occurred (RequestLimitExceeded) when calling the DescribeInstances operation: slow down", "RequestLimitExceeded"],
      ["spawnSync aws ETIMEDOUT", "the call failed"],
    ] as const) {
      const fail = (only?: string) => (h: { id: string }) => { if (!only || h.id === only) throw new AwsCliFailed(message); };
      expect((await check([row("a"), row("b")], { grant: fail("i-a") }).run()).adopted?.id).toBe("i-b");
      expect(await check([row("a")], { grant: fail() }).run()).toEqual({ why: `AWS gave no access to a (${said})` });
    }
  });

  async function scratch(body: () => Promise<void>) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "check-host-"));
    const before = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = home;
    try { await body(); } finally {
      if (before === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = before;
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
  const removedNow = () => JSON.parse(fs.readFileSync(path.join(process.env.CODECAST_DIR!, "browser", "check-hosts.json"), "utf-8")).removed as string[];
  const ids = (hosts: Array<{ id: string }>) => hosts.map((h) => h.id);

  test("the check host stays out of the host registry, and is used only while it is the person's and unreserved", () => scratch(async () => {
    expect((await check([row("a")], { upsert: saveCheckHost }).run()).adopted?.id).toBe("i-a");
    expect(readCheckHosts()).toMatchObject([{ id: "i-a", address: "1.2.3.4" }]);
    // Credential pushes, the mirror and spawns all read this list.
    expect(readHosts()).toEqual([]);
    expect(ids(await currentCheckHosts(async () => [row("a")]))).toEqual(["i-a"]);
    expect(await currentCheckHosts(async () => [row("a", {}, { reserved_for: "CI" })])).toEqual([]);
    expect(await currentCheckHosts(async () => [])).toEqual([]);
    // With the server out of reach nobody can say it is still unreserved, so no check goes there.
    expect(await currentCheckHosts(async () => { throw new Error("offline"); })).toEqual([]);
  }));

  test("each host the key was put on can be undone, and one it could not be taken off can be tried again", () => scratch(async () => {
    await check([row("a")], { upsert: saveCheckHost }).run();
    // The first stops admitting SSH, so the next search finds the second.
    const second = check([row("a"), row("b")], { upsert: saveCheckHost, look: (h) => ({ state: "running", address: "1.2.3.4", mac: false, sshOpen: h.id === "i-b" }) });
    expect((await second.run()).adopted?.id).toBe("i-b");
    expect(ids(readCheckHosts())).toEqual(["i-a", "i-b"]);

    expect(removeCheckHost("i-other", false, () => true)).toBeNull();
    expect(removeCheckHost("i-a", false, () => false)).toEqual({ keyOut: false });
    expect(ids(readCheckHosts())).toEqual(["i-b"]);
    const out: string[] = [];
    const takeOut = (h: { id: string }) => { out.push(h.id); return true; };
    expect(removeCheckHost("i-a", false, takeOut)).toEqual({ keyOut: true });
    expect(removeCheckHost("i-b", false, takeOut)).toEqual({ keyOut: true });
    expect(out).toEqual(["i-a", "i-b"]);
    expect(readCheckHosts()).toEqual([]);

    const again = check([row("a"), row("b")], { removed: removedNow });
    expect((await again.run()).why).toContain("none of your other machines");
    expect(again.calls).toEqual([]);
  }));

  test("while one host's key comes off, a host saved and another removed meanwhile are both kept", () => scratch(async () => {
    const box = (id: string) => ({ id, provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/tmp/mine" }) as const;
    saveCheckHost(box("i-a"));
    saveCheckHost(box("i-c"));
    expect(removeCheckHost("i-a", false, () => {
      saveCheckHost(box("i-b"));
      return removeCheckHost("i-c", false, () => true)!.keyOut!;
    })).toEqual({ keyOut: true });
    expect(ids(readCheckHosts())).toEqual(["i-b"]);
    expect(removedNow().sort()).toEqual(["i-a", "i-c"]);
    expect(removeCheckHost("i-b", false, () => true)).toEqual({ keyOut: true });
  }));

  test("`cast hosts rm` keeps Check off a registered host too, and off its saved check host", () => scratch(async () => {
    const out: string[] = [];
    const rm = (id: string) => {
      const program = new Command();
      registerHostRmCommand(program, (m) => { throw new Error(m); }, (i, r) => removeCheckHost(i, r, (h) => { out.push(h.id); return true; }));
      return program.parseAsync(["rm", id, "--force"], { from: "user" });
    };
    const box = (id: string) => ({ id, provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/tmp/mine" }) as const;
    writeHosts([box("i-a"), box("i-b")]);
    saveCheckHost(box("i-b"));
    await rm("i-a");
    await rm("i-b");
    expect(readHosts()).toEqual([]);
    expect(readCheckHosts()).toEqual([]);
    expect(out).toEqual(["i-b"]);
    expect((await check([row("a"), row("b")], { removed: removedNow }).run()).adopted).toBeUndefined();
    await expect(rm("i-none")).rejects.toThrow("no host i-none is registered");
  }));
});
