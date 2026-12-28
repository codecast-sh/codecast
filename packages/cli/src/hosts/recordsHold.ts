/**
 * A machine set up from a held one starts held. While this machine keeps every
 * record it has (`cast ws hold --host`), a host it provisions must keep its own
 * from the first session on, and an image brings an older cast whose sweeps
 * know nothing of that. So provisioning sets the hold and reads it back before
 * the account's config lands, since from then on any cast command there can
 * start the daemon, the one thing that takes sessions. The config arrives with
 * automatic updates off, and every setting is set and read back once more
 * before provisioning starts the daemon itself.
 */

import { compareVersions } from "../browser/engine.js";
import { shq } from "../remote/session-move.js";
import { readTreePolicy, type TreePolicy } from "../workspace/treePolicy.js";

/** The first cast whose host hold covers logs, run folders and session files as well as worktrees. */
export const RECORDS_HOLD_MIN_CAST = "1.1.768";
/** How many days Claude keeps its session records on a held host: its own setting, whose default deletes them after 30. */
export const HELD_CLEANUP_DAYS = 3650;

/** Why this machine keeps everything, or null when it does not. A policy that cannot be read holds, as everywhere else. */
export function recordsHoldReason(policy: TreePolicy | { unreadable: string } = readTreePolicy()): string | null {
  return "unreadable" in policy ? "the machine that set this one up keeps its records" : policy.hold.host;
}

/**
 * A new host's daemon, off until its settings are read back. A clone boots with
 * its image's daemon enabled, which would come alive the moment this account's
 * config lands. Only a host with no codecast identity yet is new: one that has
 * it may be serving sessions, and is left running.
 *
 * On a Mac the daemon and its watchdog are launchd jobs, in the login's desktop
 * session or, from older setups, at boot. Their plists are set aside, so a
 * restart does not bring them back; `cast setup` writes them anew when
 * provisioning starts the daemon.
 */
export const HOLD_NEW_DAEMON_SCRIPT = `set -u
if [ -e "$HOME/.codecast/config.json" ]; then echo DAEMON-LEFT; exit 0; fi
if sudo systemctl cat codecast-daemon.service >/dev/null 2>&1; then sudo systemctl disable --now codecast-daemon.service >/dev/null 2>&1; fi
if sudo systemctl is-active --quiet codecast-daemon.service; then echo DAEMON-STILL-RUNS; exit 1; fi
echo DAEMON-OFF`;

export const HOLD_NEW_MAC_DAEMON_SCRIPT = `set -u
if [ -e "$HOME/.codecast/config.json" ]; then echo DAEMON-LEFT; exit 0; fi
uid=$(id -u)
aside() {
  if sudo -n launchctl print "$1" >/dev/null 2>&1; then sudo -n launchctl bootout "$1" >/dev/null 2>&1; fi
  if [ -e "$2" ]; then sudo -n mv "$2" "$2.held" || exit 1; fi
  for attempt in 1 2 3 4 5 6 7 8 9 10; do sudo -n launchctl print "$1" >/dev/null 2>&1 || return 0; sleep 1; done
  echo DAEMON-STILL-RUNS; exit 1
}
aside "gui/$uid/sh.codecast.watchdog" "$HOME/Library/LaunchAgents/sh.codecast.watchdog.plist"
aside "gui/$uid/sh.codecast.daemon" "$HOME/Library/LaunchAgents/sh.codecast.daemon.plist"
aside "system/sh.codecast.remote.$(id -un)" "/Library/LaunchDaemons/sh.codecast.remote.$(id -un).plist"
echo DAEMON-OFF`;

// No cast command of these scripts may start the daemon they come before.
const HOST_PATH = 'export CODECAST_NO_AUTOSTART=1 CODECAST_NO_AUTO_UPDATE=1 PATH="/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin:$PATH"';

/** Set the hold, automatic updates off and Claude's clean-up off. Safe to repeat. */
export function recordsHoldScript(reason: string): string {
  return `set -eu
${HOST_PATH}
cast ws hold --host --reason ${shq(reason)} >/dev/null
if [ -e "$HOME/.codecast/config.json" ]; then cast update --no-auto >/dev/null; fi
python3 - <<'PY'
import json, os
p = os.path.realpath(os.path.expanduser("~/.claude/settings.json"))
try:
    with open(p) as f: s = json.load(f)
except FileNotFoundError:
    s = {}
days = s.get("cleanupPeriodDays")
if not isinstance(days, (int, float)) or days < ${HELD_CLEANUP_DAYS}:
    s["cleanupPeriodDays"] = ${HELD_CLEANUP_DAYS}
    os.makedirs(os.path.dirname(p), exist_ok=True)
    # The file can hold provider keys: a new one is the owner's alone, an old one keeps its mode.
    mode = os.stat(p).st_mode & 0o777 if os.path.exists(p) else 0o600
    fd = os.open(p + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        os.fchmod(fd, mode)
        json.dump(s, f, indent=2)
    os.replace(p + ".new", p)
PY
echo RECORDS-HOLD-SET`;
}

/** Print what the host holds now, as one JSON line. */
export const RECORDS_HOLD_READ_SCRIPT = `set -u
${HOST_PATH}
CAST_V=$(cast -V 2>/dev/null) python3 - <<'PY'
import json, os
def read(p):
    try:
        with open(os.path.expanduser(p)) as f: return json.load(f)
    except Exception: return {}
print(json.dumps(dict(
    cast=os.environ.get("CAST_V", "").strip(),
    auto_update=read("~/.codecast/config.json").get("auto_update"),
    cleanup_days=read("~/.claude/settings.json").get("cleanupPeriodDays"),
    hold=(read("~/.codecast/host-trees.json").get("hold") or {}).get("host"))))
PY`;

/** What still stands between this host and its first session; empty when every setting reads back right.
 *  Before the config lands (`config: false`) there is no updates setting to read yet. */
export function recordsHoldMissing(out: string, opts: { config: boolean } = { config: true }): string[] {
  const line = out.trim().split("\n").reverse().find((l) => l.startsWith("{"));
  let r: { cast?: unknown; auto_update?: unknown; cleanup_days?: unknown; hold?: unknown };
  try { r = JSON.parse(line ?? ""); } catch { return ["its settings could not be read back"]; }
  const missing: string[] = [];
  const version = typeof r.cast === "string" ? /^\d+\.\d+\.\d+$/.exec(r.cast)?.[0] : undefined;
  if (!version || compareVersions(version, RECORDS_HOLD_MIN_CAST) < 0) missing.push(`codecast is ${version ?? "unreadable"}, needs ${RECORDS_HOLD_MIN_CAST}`);
  if (opts.config && r.auto_update !== false) missing.push("automatic updates are not off");
  if (typeof r.cleanup_days !== "number" || r.cleanup_days < HELD_CLEANUP_DAYS) missing.push(`Claude deletes session records after ${typeof r.cleanup_days === "number" ? r.cleanup_days : 30} days`);
  if (!r.hold) missing.push("the host hold is not set");
  return missing;
}

/** Set and read back, throwing with what is missing. `run` runs a script on the host. */
export function holdHostRecords(reason: string, run: (script: string) => string, opts: { config: boolean } = { config: true }): void {
  if (!run(recordsHoldScript(reason)).includes("RECORDS-HOLD-SET")) throw new Error("could not set the records hold on the host");
  const missing = recordsHoldMissing(run(RECORDS_HOLD_READ_SCRIPT), opts);
  if (missing.length) throw new Error(`the host does not keep its records yet, so setup stops here and it takes no session: ${missing.join("; ")}`);
}

/** The settings a held machine's config push adds: updates are off from the first moment a daemon could run there. */
export const HELD_CONFIG = { auto_update: false } as const;

export interface HostHold {
  /** The host had no codecast identity when setup began, so nothing runs there that must be left alone. */
  isNew: boolean;
  /** Once cast is installed, before the account's config lands and before Claude first runs. */
  beforeConfig(): void;
  /** After every step that writes the host's settings, right before its daemon is started. */
  beforeDaemon(): void;
}

/**
 * The hold for a host this machine is setting up, or null when this machine
 * holds nothing. Called before the config push, it switches a new host's daemon
 * off. A new host that fails its last read-back has its daemon stopped, in case
 * a cast command started it meanwhile.
 */
export function startHostHold(platform: "linux" | "darwin", run: (script: string) => string, reason: string | null = recordsHoldReason()): HostHold | null {
  if (!reason) return null;
  const isNew = run(platform === "darwin" ? HOLD_NEW_MAC_DAEMON_SCRIPT : HOLD_NEW_DAEMON_SCRIPT).includes("DAEMON-OFF");
  return {
    isNew,
    beforeConfig: () => holdHostRecords(reason, run, { config: false }),
    beforeDaemon: () => {
      try { holdHostRecords(reason, run); } catch (err) {
        if (isNew) try { run(`${HOST_PATH}\ncast stop`); } catch { throw new Error(`${(err as Error).message}; its daemon could not be stopped either`); }
        throw err;
      }
    },
  };
}
