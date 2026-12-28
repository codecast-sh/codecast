/**
 * A machine set up from a held one starts held. While this machine keeps every
 * record it has (`cast ws hold --host`), a host it provisions must keep its own
 * from the first session on, and an image brings an older cast whose sweeps
 * know nothing of that. So provisioning sets the hold before Claude first runs
 * there, and starts the host's daemon, the one thing that takes sessions, only
 * after reading every setting back.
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
 */
export const HOLD_NEW_DAEMON_SCRIPT = `set -u
if [ -e "$HOME/.codecast/config.json" ]; then echo DAEMON-LEFT; exit 0; fi
if sudo systemctl cat codecast-daemon.service >/dev/null 2>&1; then sudo systemctl disable --now codecast-daemon.service >/dev/null 2>&1; fi
if sudo systemctl is-active --quiet codecast-daemon.service; then echo DAEMON-STILL-RUNS; exit 1; fi
echo DAEMON-OFF`;

const HOST_PATH = 'export CODECAST_NO_AUTO_UPDATE=1 PATH="/usr/local/bin:$HOME/.local/bin:$HOME/.bun/bin:$PATH"';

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
    with open(p + ".new", "w") as f: json.dump(s, f, indent=2)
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

/** What still stands between this host and its first session; empty when every setting reads back right. */
export function recordsHoldMissing(out: string): string[] {
  const line = out.trim().split("\n").reverse().find((l) => l.startsWith("{"));
  let r: { cast?: unknown; auto_update?: unknown; cleanup_days?: unknown; hold?: unknown };
  try { r = JSON.parse(line ?? ""); } catch { return ["its settings could not be read back"]; }
  const missing: string[] = [];
  const version = typeof r.cast === "string" ? /^\d+\.\d+\.\d+$/.exec(r.cast)?.[0] : undefined;
  if (!version || compareVersions(version, RECORDS_HOLD_MIN_CAST) < 0) missing.push(`codecast is ${version ?? "unreadable"}, needs ${RECORDS_HOLD_MIN_CAST}`);
  if (r.auto_update !== false) missing.push("automatic updates are not off");
  if (typeof r.cleanup_days !== "number" || r.cleanup_days < HELD_CLEANUP_DAYS) missing.push(`Claude deletes session records after ${typeof r.cleanup_days === "number" ? r.cleanup_days : 30} days`);
  if (!r.hold) missing.push("the host hold is not set");
  return missing;
}

/** Set and read back, throwing with what is missing. `run` runs a script on the host. */
export function holdHostRecords(reason: string, run: (script: string) => string): void {
  if (!run(recordsHoldScript(reason)).includes("RECORDS-HOLD-SET")) throw new Error("could not set the records hold on the host");
  const missing = recordsHoldMissing(run(RECORDS_HOLD_READ_SCRIPT));
  if (missing.length) throw new Error(`the host does not keep its records yet, so its daemon stays off and it takes no session: ${missing.join("; ")}`);
}
