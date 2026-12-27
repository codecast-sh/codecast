/**
 * The cloud host a move goes to, and whether it can take the session: shared
 * by the runner (io.ts) and the rehearsal (rehearse.ts).
 */

import * as fs from "node:fs";
import { ensureUp, hostForDevice, readHosts, toRemoteHost, type CloudHost } from "../browser/cloudHost.js";
import { learnHostDeviceId, readHostDeviceId } from "../cloud/prepare.js";
import { adoptHostForDevice } from "../hosts/adopt.js";
import { readPushableCredentialAsync, remoteClaudeLoginLive, ssh, type RemoteHost } from "../remote/session-move.js";

/**
 * Wakes and resolves the cloud host behind a device id, once per process:
 * from the registry, else by asking each host this machine provisioned that
 * has not reported its device id yet, else by adopting the host another of
 * the person's machines launched. Throws when this machine cannot reach it.
 *
 * `online` says whether the server hears from the host's daemon now. Such a
 * host is running, so when the machine at its last known address answers SSH
 * with this device id, the provider is not asked at all: its calls took over
 * 90 seconds on a busy laptop, for a host that was up all along.
 */
export function hostResolver(
  log: (line: string) => void,
  online?: (deviceId: string) => Promise<boolean>,
  deps = { hostForDevice, ensureUp, readHostDeviceId },
): (deviceId: string) => Promise<{ cloud: CloudHost; host: RemoteHost }> {
  type Entry = { cloud: CloudHost; host: RemoteHost };
  // The promise is kept, so a step that needs a host already being woken joins
  // that wake; a failed one is dropped and tried again.
  const hosts = new Map<string, Promise<Entry>>();
  const resolve = async (deviceId: string): Promise<Entry> => {
    let cloud = deps.hostForDevice(deviceId);
    if (cloud?.address && (await online?.(deviceId).catch(() => false))) {
      const there = deps.readHostDeviceId(toRemoteHost(cloud), (h, command) => ssh(h, command, 20_000, { quiet: true }));
      if (there === deviceId) {
        const up = await deps.ensureUp(cloud, (m) => log(`  ${cloud!.id}: ${m}`), undefined, { runningAt: cloud.address });
        return { cloud: up, host: toRemoteHost(up) };
      }
    }
    if (!cloud) {
      // The registry knows the host but has not learned its device id yet
      // (nothing was placed on it from this machine). Wake each unlearned host
      // once and ask.
      for (const h of readHosts().filter((h) => !h.deviceId)) {
        try {
          const up = await ensureUp(h, (m) => log(`  ${h.id}: ${m}`));
          const id = await learnHostDeviceId(up, toRemoteHost(up));
          if (id === deviceId) { cloud = { ...up, deviceId: id }; break; }
        } catch (err) {
          log(`  ${h.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    // Another of the person's machines launched it: register it here from
    // its device row and let this machine's key in (hosts/adopt.ts).
    if (!cloud) cloud = await adoptHostForDevice(deviceId, log);
    const up = await deps.ensureUp(cloud, (m) => log(`  ${cloud!.id}: ${m}`));
    const host = toRemoteHost(up);
    const learned = await learnHostDeviceId(up, host);
    if (learned && learned !== deviceId) {
      throw new Error(`host ${up.id} reports device ${learned.slice(0, 8)}, not ${deviceId.slice(0, 8)} — the registry is stale (cast hosts ls)`);
    }
    return { cloud: up, host };
  };
  return (deviceId) => {
    const known = hosts.get(deviceId);
    if (known) return known;
    const entry = resolve(deviceId);
    hosts.set(deviceId, entry);
    entry.catch(() => hosts.delete(deviceId));
    return entry;
  };
}

/** Why the host could not run a Claude session now, or null. Every move pushes this machine's credential, so the host is asked only when there is nothing to push. */
export async function hostLoginGap(host: () => Promise<RemoteHost>): Promise<string | null> {
  const local = await readPushableCredentialAsync();
  if (local.cred) return null;
  return remoteClaudeLoginLive(await host()) ? null : `this machine has none to give it: ${local.reason}`;
}

/** Whether the host can take one more session from `localRoot` now (cloud/hostHeadroom). */
export async function hostRoom(cloud: CloudHost, localRoot: string | undefined): Promise<{ refuse?: string; small?: string }> {
  const { probeHeadroom, readRepoNeed, tooSmallFor } = await import("../cloud/hostHeadroom.js");
  const room = probeHeadroom(cloud);
  if (!room.fit) return { refuse: room.why ?? "no room" };
  const small = tooSmallFor(room, readRepoNeed(localRoot && fs.existsSync(localRoot) ? localRoot : undefined));
  return small ? { small } : {};
}

