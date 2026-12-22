import { describe, expect, test } from "bun:test";
import { adoptForCheck, adoptHostForDevice, awsWhy, type AdoptDeps, type CheckAdoptDeps, type HostDeviceRow } from "./adopt.js";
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

describe("adoptForCheck: a machine with no host registers one of the same person's", () => {
  const row = (id: string, over: Partial<HostDeviceRow["cloud_host"] & {}> = {}, dev: Partial<HostDeviceRow> = {}): HostDeviceRow =>
    ({ device_id: id, label: id, cloud_host: { managed_by: "laptop", instance_id: `i-${id}`, provider: "aws", state: "running", ...over }, ...dev });
  function check(rows: HostDeviceRow[], over: Partial<CheckAdoptDeps> = {}) {
    const calls: any[] = [];
    const d: CheckAdoptDeps = {
      ...deps(calls), devices: async () => [{ device_id: "me", label: "home-mac" }, ...rows], self: () => "me", registered: () => [],
      look: () => ({ state: "running", mac: false, sshOpen: true }), grant: (h) => calls.push({ grant: h.id }), ...over,
    };
    return { calls, run: () => adoptForCheck(() => {}, d), upserts: () => calls.filter((c) => c.upsert).map((c) => c.upsert.id) };
  }

  test("registers one running host, and names the machine and the host", async () => {
    const c = check([row("a"), row("b")]);
    expect(await c.run()).toEqual({ adopted: { machine: "home-mac", host: "a (i-a)" } });
    expect(c.upserts()).toEqual(["i-a"]);
    // Never rebooted to get in.
    expect(c.calls.find((x) => x.opts).opts).toEqual({ grantKey: "ssh-ed25519 AAAA mine", reboot: false });
  });

  test("with no AWS access it stops at the first host, touches nothing, and says so without AWS's own words", async () => {
    const denied = () => { throw new AwsCliFailed("An error occurred (UnauthorizedOperation) when calling the DescribeInstances operation: User: arn:aws:iam::123456789012:user/jo is not authorized"); };
    for (const over of [{ look: denied }, { grant: denied }]) {
      const c = check([row("a"), row("b")], over);
      expect(await c.run()).toEqual({ why: "this machine has no AWS access to add one (UnauthorizedOperation)" });
      expect(c.calls).toEqual([]);
    }
    expect(awsWhy("the aws CLI is not installed (or not on any known PATH) on this machine")).toBe("the aws CLI is not installed");
    expect(awsWhy("Unable to locate credentials. You can configure credentials by running \"aws configure\".")).toBe("no credentials");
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
      expect(await c.run()).toEqual({ why });
      expect(c.calls).toEqual([]);
    }
  });

  test("a machine with any host registered is left as it is, without asking the server", async () => {
    const c = check([row("a")], { registered: () => [{ id: "i-x" } as any], devices: async () => { throw new Error("asked"); } });
    expect(await c.run()).toEqual({});
  });
});
