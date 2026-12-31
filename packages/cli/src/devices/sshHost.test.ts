import { describe, expect, test } from "bun:test";
import { toRemoteHost, type CloudHost } from "../browser/cloudHost";
import { sshCommandTo } from "../remote/session-move";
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
    name: "pl1327-a", saved: null, isSelf: false, deviceId: "d1",
    cloudHost: { instance_id: "i-1", managed_by: "mac" }, registered: [], checkHosts: [], keyExists: () => true,
    sshCommand: (h) => sshCommandTo(toRemoteHost(h)), managedHere: false, managerName: "Main Mac",
  };
  const host: CloudHost = { id: "i-1", provider: "aws", region: "us-west-2", user: "ubuntu", address: "1.2.3.4", keyPath: "/k" };
  const route = (f: Partial<SshRouteFacts>) => sshRouteLines({ ...facts, ...f })[1];

  test("no key here: says so, names who manages it, and never offers the label as the way in", () => {
    const [saved, noKey] = sshRouteLines(facts);
    expect(saved).toContain("gives no access");
    expect(noKey).toContain("codecast has no key recorded for it here. An entry in ~/.ssh/config is not checked. Main Mac manages it.");
    // A label typed by hand does not make a route either.
    expect(sshRouteLines({ ...facts, saved: "box" })).toEqual(["pl1327-a: ssh box", noKey!]);
  });

  test("a registered host, found by device or by instance, prints the command that works from here", () => {
    for (const h of [host, { ...host, id: "i-other", deviceId: "d1" }]) {
      expect(route({ registered: [h] })).toBe("From this machine: ssh -i /k -o StrictHostKeyChecking=accept-new ubuntu@1.2.3.4 (its last known address)");
    }
  });

  test("the command carries the host's proxy and quotes what a shell would split", () => {
    const line = route({ registered: [{ ...host, keyPath: "/my keys/k", proxyCommand: "nsc ssh-proxy %h" }] });
    expect(line).toContain("ssh -i '/my keys/k' -o 'ProxyCommand=nsc ssh-proxy %h' ");
  });

  test("a key with no known address says both", () => {
    const line = route({ registered: [{ ...host, address: undefined }] });
    expect(line).toContain("has a key for it (/k), but its address is not known until the host is up: cast hosts wake i-1");
  });

  test("a host cast check let this machine into: the key is there, for typechecks only, and is not offered", () => {
    const line = route({ checkHosts: [host] });
    expect(line).toContain("cast check put there for typechecks only");
    expect(line).not.toContain("no key");
    expect(line).not.toContain("ssh -i");
    // A host registered for general use too keeps its command.
    expect(route({ checkHosts: [host], registered: [host] })).toContain("From this machine: ssh -i");
  });

  test("a key file that is gone is said to be gone, on the managing machine as on any other", () => {
    const gone = { registered: [host], keyExists: () => false };
    expect(route(gone)).toContain("The key file codecast saved for it is gone from this machine (/k).");
    expect(route({ ...gone, managedHere: true })).toContain("is gone from this machine (/k).");
  });

  test("the managing machine with no entry of its own reads as a sentence", () => {
    expect(route({ managedHere: true })).toContain("codecast has no key recorded for it here. An entry in ~/.ssh/config is not checked. This machine manages it.");
  });

  test("the commands it prints name the machine by the id every command takes, whatever part of its name was typed", () => {
    const cloud = { ...facts, name: "Cloud Linux", deviceId: "2f0a9c3e-77aa-4b1c-9d00-1234567890ab" };
    const [saved, noKey] = sshRouteLines(cloud);
    expect(saved).toContain("cast devices ssh-host 2f0a9c3e <host>");
    expect(noKey).toContain('cast spawn --subagent --device 2f0a9c3e -- "<task>"');
    expect(sshRouteLines({ ...cloud, checkHosts: [host] })[1]).toContain("--device 2f0a9c3e --");
  });

  test("another host's entry is no route", () => {
    const other = { ...host, id: "i-2" };
    expect(route({ registered: [other], checkHosts: [other] })).toContain("no key recorded for it");
  });

  test("this machine says so, and a machine that is no cloud host never lets its label pass for a working route", () => {
    expect(route({ isSelf: true })).toBe("That is this machine.");
    expect(sshRouteLines({ ...facts, saved: "Main-Mac", cloudHost: null })).toEqual([
      "pl1327-a: ssh Main-Mac", "codecast keeps no key record for this machine, so it cannot say whether ssh to it works from here.",
    ]);
  });
});
