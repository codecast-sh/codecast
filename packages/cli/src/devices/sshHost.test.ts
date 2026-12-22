import { describe, expect, test } from "bun:test";
import { sshHostIntent, sshRouteLines, type SshRouteFacts } from "./sshHost";

describe("sshHostIntent", () => {
  test("a bare device reads the saved host and never clears it", () => {
    expect(sshHostIntent(undefined, {})).toEqual({ kind: "show" });
    expect(sshHostIntent("  ", {})).toEqual({ kind: "show" });
  });

  test("a host sets it", () => {
    expect(sshHostIntent("ubuntu@10.0.0.4", {})).toEqual({ kind: "set", host: "ubuntu@10.0.0.4" });
  });

  test("clearing takes --clear", () => {
    expect(sshHostIntent(undefined, { clear: true })).toEqual({ kind: "clear" });
  });

  test("a host and --clear together are refused", () => {
    expect(sshHostIntent("box", { clear: true }).kind).toBe("error");
  });
});

describe("sshRouteLines", () => {
  const facts: SshRouteFacts = {
    name: "pl1327-a", needle: "pl1327-a", saved: null, isSelf: false, deviceId: "d1",
    cloudHost: { instance_id: "i-1", managed_by: "mac" }, registered: [], keyExists: () => true, managerName: "Main Mac",
  };
  const host = { id: "i-1", user: "ubuntu", address: "1.2.3.4", keyPath: "/k" };

  test("no key here: says so, names who holds one, and never offers the label as the way in", () => {
    const [saved, route] = sshRouteLines(facts);
    expect(saved).toContain("gives no access");
    expect(route).toContain("no key for it on this machine; Main Mac manages it and holds one");
    // A label typed by hand does not make a route either.
    expect(sshRouteLines({ ...facts, saved: "box" })).toEqual(["pl1327-a: ssh box", route!]);
  });

  test("a registered host, found by device or by instance, prints the command that works from here", () => {
    for (const h of [host, { ...host, id: "i-other", deviceId: "d1" }]) {
      expect(sshRouteLines({ ...facts, registered: [h] })[1]).toBe("From this machine: ssh -i /k ubuntu@1.2.3.4 (its last known address)");
    }
  });

  test("a registered host whose key file is gone, or another host's entry, is no route", () => {
    expect(sshRouteLines({ ...facts, registered: [host], keyExists: () => false })[1]).toContain("no key for it");
    expect(sshRouteLines({ ...facts, registered: [{ ...host, id: "i-2" }] })[1]).toContain("no key for it");
  });

  test("this machine, and a machine that is no cloud host, claim nothing about keys", () => {
    expect(sshRouteLines({ ...facts, isSelf: true })[1]).toBe("That is this machine.");
    expect(sshRouteLines({ ...facts, cloudHost: null })).toHaveLength(1);
  });
});
