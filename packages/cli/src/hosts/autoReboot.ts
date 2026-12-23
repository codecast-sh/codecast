/**
 * Whether codecast may restart a running host whose OS stopped answering
 * (browser/cloudHost.ts ensureUp).
 *
 * Any command from any of a person's machines can find the same host hung. On
 * 2026-12-23 two Macs restarted one server while it was kept for a job. So a
 * reserved host is left to a person, and so is one whose reservation is unknown.
 */
import type { CloudHost } from "../browser/cloudHost.js";

/** Why `host` must not be rebooted automatically, read fresh from the server, or undefined when nothing speaks against it. */
export async function rebootRefusal(host: CloudHost): Promise<string | undefined> {
  let rows;
  try {
    const { serverDevices } = await import("./adopt.js");
    rows = (await serverDevices()).filter((d) => d.cloud_host?.instance_id === host.id || (!!host.deviceId && d.device_id === host.deviceId));
  } catch (err) {
    return `codecast could not read whether it is reserved (${err instanceof Error ? err.message : String(err)}). A person can reboot it`;
  }
  if (!rows.length) return "codecast lists no device for it, so whether it is reserved is unknown. A person can reboot it";
  // A host set up twice has two rows, and a reservation on either holds it.
  const reserved = rows.map((d) => d.reserved_for?.trim()).find(Boolean);
  return reserved ? `it is reserved for "${reserved}". A person or the job's owner must reboot it` : undefined;
}
