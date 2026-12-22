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
  needle: string;
  /** The typed label attach commands use. It names an address and gives no access. */
  saved?: string | null;
  isSelf: boolean;
  deviceId: string;
  /** The cloud machine behind the device, as its managing machine reported it; absent for a laptop or a teammate's box. */
  cloudHost?: { instance_id?: string; managed_by?: string } | null;
  /** This machine's own host registry: the only place codecast keeps a key for a host. */
  registered: Pick<CloudHost, "id" | "deviceId" | "user" | "address" | "keyPath">[];
  keyExists: (path: string) => boolean;
  /** The managing machine's name, when it is one of the person's. */
  managerName?: string;
}

/**
 * What a bare `cast devices ssh-host <device>` prints: the saved label, then
 * whether THIS machine has a way in. codecast keeps a host's address and key
 * only on the machine that launched or adopted it, so "no ssh host saved" on
 * another one read as "set a label" when the machine held no key at all, and a
 * session made its own key and pushed it with the account's AWS login instead
 * (ct-116827).
 */
export function sshRouteLines(f: SshRouteFacts): string[] {
  const saved = f.saved ? `${f.name}: ssh ${f.saved}` : `${f.name} has no ssh host saved for attach commands (cast devices ssh-host ${f.needle} <host> saves one; it is a name and gives no access)`;
  if (f.isSelf) return [saved, "That is this machine."];
  const host = f.registered.find((h) => h.deviceId === f.deviceId || (!!f.cloudHost?.instance_id && h.id === f.cloudHost.instance_id));
  if (host?.address && host.keyPath && f.keyExists(host.keyPath)) {
    return [saved, `From this machine: ssh -i ${host.keyPath} ${host.user}@${host.address} (its last known address)`];
  }
  if (!f.cloudHost) return [saved];
  const holder = f.managerName ? `${f.managerName} manages it and holds one` : "the machine that manages it holds one";
  return [
    saved,
    `codecast has no key for it on this machine; ${holder}. Letting this machine in is a person's choice: ask them, and never push a key of your own with an AWS login. Work there without ssh: cast spawn --subagent --device ${f.needle} -- "<task>"`,
  ];
}
