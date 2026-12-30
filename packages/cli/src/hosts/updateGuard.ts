/** What `cast hosts update` and `cast hosts provision` ask before they put a cast on a machine. */

import type { CloudHost } from "../browser/cloudHost.js";
import { remoteExec } from "../browser/remote.js";
import { shq, type RemoteHost } from "../remote/session-move.js";
import { BASE_IMAGE_LOGIN } from "./image.js";
import { readHostUpdates } from "./startRestart.js";
import { hostCastPlatform, NO_CAST, readHostCastVersion } from "./updateHost.js";

type Exec = typeof remoteExec;

export const CONFIRM_FLAG = "--confirm <id>";
export const CONFIRM_HELP = "Go ahead on a host whose automatic updates are off, by repeating its id";

/** The login `cast hosts provision` installs cast for, when it is another one than the login it dials. */
export function provisionedLogin(o: { addUser?: string; base?: boolean; serviceUser?: string }): string | undefined {
  return o.addUser ?? (o.base ? BASE_IMAGE_LOGIN : o.serviceUser);
}

/** Runs a script on the host as `login`, each login having its own cast and settings. A login that does not exist yet has no cast. */
export function execAs(login: string, exec: Exec = remoteExec): Exec {
  return (host, script, timeoutMs) => {
    if (login === host.user) return exec(host, script, timeoutMs);
    const name = shq(login);
    // From /, since the dialed login's home may be closed to the other one.
    return exec(host, `id -u -- ${name} >/dev/null 2>&1 || { echo ${NO_CAST}; exit 0; }; cd / && sudo -n -H -u ${name} env CODECAST_NO_AUTOSTART=1 bash -c ${shq(script)}`, timeoutMs);
  };
}

/**
 * Why `login` on the host (the dialed one unless named) keeps the cast it has, or null. Somebody turned its automatic
 * updates off, or nobody could read the setting: then an install takes the host's id once more (`confirmed`). A login
 * without a cast has no setting yet. Neither has a machine codecast itself launched from an image, until its first
 * setup is through: it has a cast, and its first boot removed the config that held the setting (cloneResetUserData).
 */
export function updatesOffRefusal(
  host: RemoteHost, entry: Pick<CloudHost, "id" | "provider" | "platform" | "setupUnfinished" | "firstSetup">, confirmed?: string, login = host.user, exec: Exec = remoteExec,
): string | null {
  const { id } = entry;
  if (confirmed === id) return null;
  if (confirmed !== undefined) return `--confirm names ${confirmed}, and this is ${id}; nothing was installed`;
  const run = execAs(login, exec);
  const updates = readHostUpdates(host, run);
  if (updates === "on") return null;
  if (updates === "unreadable" && entry.setupUnfinished && entry.firstSetup) return null;
  if (updates === "unreadable" && readHostCastVersion(host, hostCastPlatform(entry), undefined, run) === null) return null;
  const whose = login === host.user ? "its" : `${login}'s`;
  const why = updates === "off" ? `${whose} automatic updates are off` : `${whose} update setting could not be read`;
  return `nothing was installed on ${id}: ${why}. If whoever looks after it agrees, run the same command again with --confirm ${id} added`;
}
