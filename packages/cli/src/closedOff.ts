/**
 * Whether this process sits in a sandbox closed off from the machine (Linux): `unshare -rn`, bwrap, an agent's own
 * command sandbox. A cast command in one must not start the machine's daemon: a child inherits the sandbox, and a daemon
 * there holds the pid file while it can look up no host name and reach no tmux server (ct-122919: Codecast Worker 3 read
 * offline for two hours). Nothing in there gives the sandbox away by itself either: the user reads as root, for whom
 * findSystemDaemonUnit finds no unit.
 */
import * as fs from "node:fs";

/** Devices the kernel puts in every new network namespace once their module is loaded; none leads anywhere. */
const FALLBACK_DEVICES = /^(lo|tunl0|gre0|gretap0|erspan0|sit0|ip6tnl0|ip6gre0|ip_vti0|ip6_vti0)$/;

/** /proc/self/net/dev lists devices that are down too, so a laptop with its wifi off is not taken for a sandbox. */
export function onlyLoopback(netDev: string): boolean {
  const names = netDev.split("\n").slice(2).map((l) => l.split(":")[0]!.trim()).filter(Boolean);
  return names.length > 0 && names.every((n) => FALLBACK_DEVICES.test(n));
}

/** A user namespace that maps one user: what a tool makes without privileges. A machine maps all of them and a system container (LXC, rootless Docker) a range. */
export function mapsOneUser(uidMap: string): boolean {
  const rows = uidMap.trim().split("\n").map((l) => l.trim().split(/\s+/));
  return rows.length === 1 && rows[0]!.length === 3 && rows[0]![2] === "1";
}

const read = (file: string): string => { try { return fs.readFileSync(file, "utf-8"); } catch { return ""; } };

/** "network": no way out of this process's network. "user": a sandbox of one user. null: the machine itself, or a container that is one. */
export function closedOff(platform: string = process.platform, readFile: (file: string) => string = read): "network" | "user" | null {
  if (platform !== "linux") return null;
  if (onlyLoopback(readFile("/proc/self/net/dev"))) return "network";
  return mapsOneUser(readFile("/proc/self/uid_map")) ? "user" : null;
}
