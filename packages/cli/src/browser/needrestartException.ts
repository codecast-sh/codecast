/**
 * Ubuntu's daily security update runs needrestart, which restarts every service that has a process on a replaced
 * library. This keeps the codecast daemons out of that, with one file in needrestart's conf.d. The Linux setup and the
 * repair (provisionLinux.ts) both run the script; a daemon never does.
 */
import { shq } from "../remote/session-move.js";

/** Covers the owner's daemon and each person's on a shared host (sharedHost.ts). */
export const NEEDRESTART_EXCEPTION_CONF = String.raw`# Written by codecast's setup. needrestart never restarts a codecast daemon by itself.
#
# needrestart names the service because programs the daemon started (shells,
# tmux, agents) still use old copies of updated libraries. A restart stops the
# daemon alone and leaves those programs running (KillMode=process), so it
# refreshes nothing for them. They load the new libraries when they end and are
# started again, or when the machine reboots. The daemon's own process gets them
# when codecast updates, which restarts it.
#
# Security updates are installed as before. Other services are not affected.
$nrconf{override_rc}{qr(^codecast-daemon(-user\@.*)?\.service$)} = 0;
`;

const OFF = "NEEDRESTART-EXCEPTION-OFF:";

/**
 * POSIX sh that puts the file in place, for a user with passwordless sudo. Without needrestart, or where the folder may
 * not be written, it does nothing and says nothing. needrestart stops with an error on a file it cannot parse, so the
 * new one is checked beside conf.d, where needrestart does not read it, and then renamed into place. Always succeeds:
 * a failure is one line on stdout (needrestartExceptionOff).
 */
export function needrestartExceptionScript(): string {
  return `(
  dir=/etc/needrestart; file=$dir/conf.d/codecast.conf; conf=${shq(NEEDRESTART_EXCEPTION_CONF.trimEnd())}
  [ -d "$dir/conf.d" ] && sudo -n test -w "$dir/conf.d" 2>/dev/null || exit 0
  [ "$(cat "$file" 2>/dev/null)" != "$conf" ] || exit 0
  new=; why="could not write the file"
  if new=$(sudo -n mktemp "$dir/codecast.XXXXXX" 2>/dev/null) && printf '%s\\n' "$conf" | sudo -n tee "$new" >/dev/null 2>&1 && sudo -n chmod 644 "$new"; then
    why="perl -c refused the file"
    if perl -c "$new" >/dev/null 2>&1; then
      why="could not move the file into place"
      if sudo -n mv -f "$new" "$file" 2>/dev/null; then exit 0; fi
    fi
  fi
  [ -z "$new" ] || sudo -n rm -f "$new"
  echo "${OFF} $why, so a system update may still restart the codecast daemon"
) </dev/null || true`;
}

/** What the script's output says went wrong, or null. */
export const needrestartExceptionOff = (out: string): string | null =>
  out.split("\n").find((l) => l.startsWith(OFF))?.slice(OFF.length).trim() ?? null;
