import { expect, test } from "bun:test";
import { nextHostName, optionsLike } from "./create";
import { hostActionArgs } from "../cloud/hostReports";
import type { CloudHost } from "../browser/cloudHost";

const host: CloudHost = { id: "i-1", provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/k.pem", profile: "acme" };
const inst = { SubnetId: "subnet-1", SecurityGroups: [{ GroupId: "sg-1" }], KeyName: "kp" };

test("--like copies region, network, key and profile; given options win", () => {
  expect(optionsLike({}, host, inst, "codecast-worker-9")).toEqual({
    name: "codecast-worker-9", key: "/k.pem", keyName: "kp", subnet: "subnet-1", securityGroup: "sg-1", region: "us-west-2", profile: "acme",
  });
  expect(optionsLike({ subnet: "subnet-9", name: "mine" }, host, inst, "x")).toMatchObject({ subnet: "subnet-9", name: "mine" });
  expect(() => optionsLike({}, host, { SubnetId: "s" }, "x")).toThrow("no subnet, security group or key pair");
});

test("a clone launches a Linux host like the source at an offered size only", () => {
  expect(hostActionArgs("clone", "i-1", undefined, "t3.2xlarge")).toEqual(["hosts", "create", "linux", "--like", "i-1", "--type", "t3.2xlarge"]);
  expect(() => hostActionArgs("clone", "i-1", undefined, "t3.xlarge")).toThrow("clone needs a host size");
  expect(() => hostActionArgs("clone", "i-1", undefined, "p5.48xlarge")).toThrow("clone needs a host size");
});

test("an unnamed machine takes the next number its pool has free, on either record", async () => {
  const calls: string[][] = [];
  const deps = {
    devices: async () => [{ display_name: "Codecast Worker 8", cloud_host: { name: "cast-cloud-x" } }, { cloud_host: { name: "codecast-mac-1" } }],
    aws: (_: unknown, args: string[]) => { calls.push(args); return { Reservations: [{ Instances: [{ Tags: [{ Key: "Name", Value: "codecast-worker-10" }] }] }] }; },
  };
  expect(await nextHostName("linux", { region: "us-west-2" }, undefined, deps)).toBe("codecast-worker-11");
  expect(calls[0]).toContain("Name=tag:Name,Values=codecast-worker-*");
  expect(await nextHostName("mac", { region: "us-west-2" }, undefined, { ...deps, aws: () => ({}) })).toBe("codecast-mac-2");
});

test("a copy joins the pool of the host it copies, and AWS alone names it when the server is out of reach", async () => {
  const devices = async () => [
    { device_id: "a", display_name: "Union Line 3", cloud_host: { name: "cast-cloud-x" } }, { device_id: "b", cloud_host: { name: "union-line-6" } },
    { device_id: "c", display_name: "Build box", cloud_host: { name: "build-box" } },
  ];
  const at = { region: "us-west-2" };
  const none = () => ({});
  expect(await nextHostName("linux", at, { deviceId: "a", name: "cast-cloud-x" }, { devices, aws: none })).toBe("union-line-7");
  expect(await nextHostName("linux", at, { deviceId: "c", name: "build-box" }, { devices, aws: none })).toBe("codecast-worker-1");
  expect(await nextHostName("mac", at, { deviceId: "a", name: "union-line-3", platform: "linux" }, { devices, aws: none })).toBe("codecast-mac-1");
  expect(await nextHostName("linux", at, { deviceId: "a", name: "union-line-3", platform: "linux" }, { devices, aws: none })).toBe("union-line-7");
  const down = async () => { throw new Error("unreachable"); };
  expect(await nextHostName("linux", at, { deviceId: "a", name: "union-line-3" }, { devices: down, aws: () => ({ Reservations: [{ Instances: [{ Tags: [{ Key: "Name", Value: "union-line-3" }] }] }] }) })).toBe("union-line-4");
});
