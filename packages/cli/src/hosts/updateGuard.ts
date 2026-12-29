/** What `cast hosts update` and `cast hosts provision` ask before they put a cast on a machine. */

import { hostReservations, type CloudHost } from "../browser/cloudHost.js";
import { copiesToEntry } from "../remote/recordsHost.js";
import type { RemoteHost } from "../remote/session-move.js";
import { readHostUpdates } from "./startRestart.js";
import { readHostCastVersion, type HostCastPlatform } from "./updateHost.js";

export const CONFIRM_FLAG = "--confirm <id>";
export const CONFIRM_HELP = "Go ahead on a host whose automatic updates are off, by repeating its id";

/** Why nothing is installed on a machine kept for its records, asked before it is woken or dialed. Nothing overrides it here. */
export async function recordsRefusal(h: CloudHost, rows?: Parameters<typeof hostReservations>[0]): Promise<string | null> {
  const [read] = await hostReservations(rows, Date.now(), [h]);
  const { home, why } = copiesToEntry(read?.host ?? h);
  return home ? null : `nothing was started or installed on ${h.id}: ${why}`;
}

/**
 * Why the host keeps the cast it has, or null. Somebody turned its automatic updates off, or nobody could read the
 * setting: then an update takes the host's id once more (`confirmed`). A host without a cast has no setting yet.
 */
export function updatesOffRefusal(
  host: RemoteHost, id: string, platform: HostCastPlatform, command: "update" | "provision", confirmed?: string,
  deps: { updates?: typeof readHostUpdates; version?: typeof readHostCastVersion } = {},
): string | null {
  if (confirmed === id) return null;
  if (confirmed !== undefined) return `--confirm names ${confirmed}, and this is ${id}; nothing was installed`;
  const updates = (deps.updates ?? readHostUpdates)(host);
  if (updates === "on") return null;
  if (updates === "unreadable" && (deps.version ?? readHostCastVersion)(host, platform) === null) return null;
  const why = updates === "off" ? "its automatic updates are off" : "its update setting could not be read";
  return `nothing was installed on ${id}: ${why}. If whoever looks after it agrees: cast hosts ${command} ${id} --confirm ${id}`;
}
