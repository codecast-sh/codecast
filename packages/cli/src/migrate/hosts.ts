/**
 * The cloud host a move goes to, and whether it can take the session: shared
 * by the runner (io.ts) and the rehearsal (rehearse.ts).
 */

import * as fs from "node:fs";
import { isOffReservation, isRecordsReservation } from "@codecast/shared/contracts";
import { ensureUp, readHosts, toRemoteHost, type CloudHost } from "../browser/cloudHost.js";
import { confirmHostDeviceId, learnHostDeviceId, readHostDeviceId, unconfirmedHost } from "../cloud/prepare.js";
import { adoptHostForDevice, serverDevices } from "../hosts/adopt.js";
import { readPushableCredentialAsync, remoteClaudeLoginLive, ssh, type RemoteHost } from "../remote/session-move.js";

/** What the resolver reaches outside this file, so a test can see which hosts it starts. */
export const HOST_DEPS = { devices: serverDevices, readHosts, ensureUp, toRemoteHost, learnHostDeviceId, confirmHostDeviceId, readHostDeviceId, adoptHostForDevice };

/**
 * Wakes and resolves the cloud host behind a device id, once per process:
 * from the registry, else by the instance its device row names, else by asking
 * each host here that no device row names, else by adopting the host another
 * of the person's machines launched. Throws when this machine cannot reach it.
 * A machine kept for its records or switched off is never started: the device
 * rows are read first, since asking a host who it is wakes it.
 *
 * `online` says whether the server hears from the host's daemon now. Such a
 * host is running, so when the machine at its last known address answers SSH
 * with this device id, the provider is not asked at all: its calls took over
 * 90 seconds on a busy laptop, for a host that was up all along.
 */
export function hostResolver(
  log: (line: string) => void,
  online?: (deviceId: string) => Promise<boolean>,
  deps: typeof HOST_DEPS = HOST_DEPS,
): (deviceId: string) => Promise<{ cloud: CloudHost; host: RemoteHost }> {
  const { readHosts, ensureUp, toRemoteHost, learnHostDeviceId, confirmHostDeviceId, readHostDeviceId, adoptHostForDevice } = deps;
  type Entry = { cloud: CloudHost; host: RemoteHost };
  // The promise is kept, so a step that needs a host already being woken joins
  // that wake; a failed one is dropped and tried again.
  const hosts = new Map<string, Promise<Entry>>();
  const resolve = async (deviceId: string): Promise<Entry> => {
    const rows = await deps.devices();
    const held = rows.filter((d) => isRecordsReservation(d) || isOffReservation(d));
    const refuseHeld = (instanceId: string | undefined, ...ids: Array<string | undefined>) => {
      const hold = held.find((d) => ids.includes(d.device_id) || (!!instanceId && d.cloud_host?.instance_id === instanceId));
      if (hold) throw new Error(`${hold.label ?? hold.device_id.slice(0, 8)} is ${isOffReservation(hold) ? "switched off on purpose" : "kept for its records"}, so it was not started`);
    };
    const instance = rows.find((d) => d.device_id === deviceId)?.cloud_host?.instance_id;
    refuseHeld(instance, deviceId);
    let cloud = readHosts().find((h) => h.deviceId === deviceId) ?? readHosts().find((h) => !!instance && h.id === instance);
    if (cloud?.address && (await online?.(deviceId).catch(() => false))) {
      const there = readHostDeviceId(toRemoteHost(cloud), (h, command) => ssh(h, command, 20_000, { quiet: true }));
      if (there === deviceId) {
        const up = await ensureUp(cloud, (m) => log(`  ${cloud!.id}: ${m}`), undefined, { runningAt: cloud.address });
        return { cloud: up, host: toRemoteHost(up) };
      }
    }
    // No row says which instance this is, so ask the hosts here that no row names either. One of those could be a held
    // machine whose row does not name its instance, and then none is asked.
    if (!cloud && !instance && !held.some((d) => d.is_remote && !d.cloud_host)) {
      for (const h of readHosts().filter((h) => !h.deviceId && !rows.some((d) => d.cloud_host?.instance_id === h.id))) {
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
    refuseHeld(cloud.id, cloud.deviceId);
    const up = await ensureUp(cloud, (m) => log(`  ${cloud!.id}: ${m}`));
    const host = toRemoteHost(up);
    const own = await confirmHostDeviceId(up, host);
    if (!own) throw new Error(unconfirmedHost(up.id));
    if (own !== deviceId) {
      throw new Error(`host ${up.id} reports device ${own.slice(0, 8)}, not ${deviceId.slice(0, 8)}: the registry was stale (cast hosts ls)`);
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

