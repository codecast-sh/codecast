import type { CloudHost } from "../browser/cloudHost.js";

/**
 * What `cast devices ssh-host <device> [host]` was asked to do. A bare device
 * reads the saved host: an agent asking "how do I reach this box" must never
 * wipe the answer, so clearing takes its own flag.
 */
export type SshHostIntent =
  | { kind: "show" }
  | { kind: "set"; host: string }
  | { kind: "clear" }
  | { kind: "error"; message: string };

export function sshHostIntent(host: string | undefined, o: { clear?: boolean }): SshHostIntent {
  const given = host?.trim() ?? "";
  if (o.clear && given) return { kind: "error", message: "give a host or --clear, not both" };
  if (o.clear) return { kind: "clear" };
  if (given) return { kind: "set", host: given };
  return { kind: "show" };
}

export interface SshRouteFacts {
  name: string;
  /** The typed label attach commands use. It names an address and gives no access. */
  saved?: string | null;
  isSelf: boolean;
  deviceId: string;
  /** The cloud machine behind the device, as its managing machine reported it; absent for a laptop or a teammate's box. */
  cloudHost?: { instance_id?: string; managed_by?: string } | null;
  /** The hosts this machine launched, was given with `cast hosts add`, or adopted to move a session (hosts.json). */
  registered: CloudHost[];
  /** The hosts `cast check` let this machine into, for typechecks alone (check-hosts.json). */
  checkHosts: CloudHost[];
  keyExists: (path: string) => boolean;
  /** The ssh command that reaches a host with a known address. */
  sshCommand: (host: CloudHost) => string;
  /** This machine is the one that manages the host. */
  managedHere: boolean;
  /** The managing machine's name, when it is one of the person's. */
  managerName?: string;
}

/**
 * What a bare `cast devices ssh-host <device>` prints: the saved label, then
 * whether THIS machine has a way in. A host's address and key are kept per
 * machine: by the one that launched it, and by any other that was given the
 * host, moved a session there, or let itself in for `cast check`. With only
 * "no ssh host saved" to go on, a session on a machine that held no key made
 * its own and pushed it with the account's AWS login (ct-116827).
 */
export function sshRouteLines(f: SshRouteFacts): string[] {
  const saved = f.saved ? `${f.name}: ssh ${f.saved}` : `${f.name} has no ssh host saved for attach commands (cast devices ssh-host ${f.deviceId.slice(0, 8)} <host> saves one; it is a name and gives no access)`;
  if (f.isSelf) return [saved, "That is this machine."];
  const isIt = (h: CloudHost) => h.deviceId === f.deviceId || (!!f.cloudHost?.instance_id && h.id === f.cloudHost.instance_id);
  const hasKey = (h: CloudHost) => !!h.keyPath && f.keyExists(h.keyPath);
  // Spawn takes a whole name or the eight characters of the id cast prints, never the part of a name this command matched.
  const withoutSsh = `Work there without ssh: cast spawn --subagent --device ${f.deviceId.slice(0, 8)} -- "<task>"`;

  const host = f.registered.find(isIt);
  if (host && hasKey(host)) {
    return [saved, host.address
      ? `From this machine: ${f.sshCommand(host)} (its last known address)`
      : `This machine has a key for it (${host.keyPath}), but its address is not known until the host is up: cast hosts wake ${host.id}`];
  }
  if (f.checkHosts.some((h) => isIt(h) && hasKey(h))) {
    return [saved, `This machine has a key for it that cast check put there for typechecks only. Using it for anything else is a person's choice: ask them. ${withoutSsh}`];
  }
  if (!host && !f.cloudHost) return [saved, "codecast keeps no key record for this machine, so it cannot say whether ssh to it works from here."];
  const missing = host?.keyPath ? `The key file codecast saved for it is gone from this machine (${host.keyPath}).` : "codecast has no key recorded for it here.";
  const manager = f.managedHere ? "This machine manages it." : f.managerName ? `${f.managerName} manages it.` : "Another machine manages it.";
  return [saved, `${missing} An entry in ~/.ssh/config is not checked. ${manager} If you have no way in, letting this machine in is a person's choice: ask them, and never push a key of your own with an AWS login. ${withoutSsh}`];
}
