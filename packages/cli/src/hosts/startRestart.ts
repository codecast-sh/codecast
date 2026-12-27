/**
 * What starting work on a host may do to the cast that runs there
 * (hosts/updateHost castForPrepare): whether the host takes updates by itself,
 * whether its daemon may restart now, and the line in the host's own log that
 * names who restarted it.
 *
 * A start used to install and restart whatever the host's settings said. One
 * cloud host was restarted nine times in 24 hours that way with change runs on
 * it (ct-119443).
 */
import { remoteExec } from "../browser/remote.js";
import { shq, type RemoteHost } from "../remote/session-move.js";

type Exec = typeof remoteExec;

const HOST_PATH = 'export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"';

/**
 * Prints the host's `auto_update` line when it has one, and SETTINGS-READ when
 * its settings could be read: every cast prints `web_url` then. A cast before
 * 1.1.200 never prints `auto_update`, so without that line the settings file
 * says whether updates were turned off.
 */
export const HOST_UPDATES_SCRIPT = [
  HOST_PATH,
  "out=$(CODECAST_NO_AUTO_UPDATE=1 cast config 2>/dev/null)",
  `printf '%s\\n' "$out" | awk '/^  auto_update:/ { print; said = 1 } /^  web_url:/ { print "SETTINGS-READ" } END { exit !said }' || ` +
    `{ grep -Eq '"auto_update" *: *false' "$HOME/.codecast/config.json" 2>/dev/null && echo "  auto_update: false"; }`,
  "true",
].join("\n");

/** As config/automaticUpdates.ts reads it: settings nobody could read count as off, since a person may have turned updates off in them. */
export function parseHostUpdates(out: string): "on" | "off" | "unreadable" {
  if (/^\s*auto_update: false\b/m.test(out)) return "off";
  return out.includes("SETTINGS-READ") ? "on" : "unreadable";
}

export function readHostUpdates(host: RemoteHost, exec: Exec = remoteExec): "on" | "off" | "unreadable" {
  try { return parseHostUpdates(exec(host, HOST_UPDATES_SCRIPT, 60_000)); } catch { return "unreadable"; }
}

const CHECK_DONE = "HOLD-CHECK-DONE";

/**
 * Work on the host a daemon restart must wait for, one `HOLD <what>` line
 * each: the pid files of flow runs and deploys (workflow/runResume.ts,
 * lineDeployRunner.ts), jobs of `cast run` (run/hostRunner.ts), and landings and gates
 * run by hand, which hold no pid file, from the process list, where bun's own
 * options may stand before cast's entry (bunIsolation.ts). Plain sh, so it
 * answers on a host whose cast predates it, and it prints labels only: a
 * command line can hold a prompt or a key.
 */
export const HOST_HOLDS_SCRIPT = [
  'd="$HOME/.codecast"',
  'held() { for f in "$1"/*.pid; do [ -f "$f" ] || continue; p=$(sed -n \'s/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p\' "$f" | head -1); [ -n "$p" ] && kill -0 "$p" 2>/dev/null && echo "HOLD $2"; done; }',
  'held "$d/workflow-runs" "a flow run"',
  'held "$d/line-deploys" "a deploy"',
  'for s in "$d"/run/runs/*/state.json; do [ -f "$s" ] || continue; grep -Eq \'"phase": *"(queued|preparing|running|collecting)"\' "$s" || continue; p=$(sed -n \'s/.*"pid": *\\([0-9][0-9]*\\).*/\\1/p\' "$s" | head -1); [ -n "$p" ] && kill -0 "$p" 2>/dev/null && echo "HOLD a cast run job"; done',
  `ps -eo args= | awk '
    function base(s) { sub(/.*\\//, "", s); return s }
    { i = 1; if (base($1) ~ /^(bun|node|sh|bash)$/) i = 2
      if (base($1) == "bun") while ($i ~ /^--/) i += ($i == "--cwd") ? 2 : 1
      if (base($i) !~ /^(cast|codecast|main\\.[jt]s|index\\.[jt]s)$/) next
      i++; if ($i == "--") i++
      v = $i; w = $(i + 1)
      if ((v == "workflow" && w == "run-daemon") || (v == "flow" && w == "run")) print "HOLD a flow run"
      else if (v == "land" || v == "ship" || ((v == "line" || v == "flow" || v == "pr") && w == "merge")) print "HOLD a landing"
      else if (v == "deploy" || (v == "line" && w == "deploy")) print "HOLD a deploy"
      else if (v == "ci" && w == "gate") print "HOLD a release gate" }'`,
  `echo ${CHECK_DONE}`,
].join("\n");

/** What the host reported, each kind once. Throws when the check did not run to its end. */
export function parseHostHolds(out: string): string[] {
  if (!out.includes(CHECK_DONE)) throw new Error("the check for running work did not finish");
  return [...new Set([...out.matchAll(/^HOLD (.+)$/gm)].map((m) => m[1].trim()))];
}

/** How many messages wait for this device's daemon to deliver them, asked of the server. */
export async function messagesWaitingFor(deviceId: string): Promise<number> {
  const { convexClient } = await import("../remote/convexClient.js");
  const { client, token, api } = await convexClient({ timeoutMs: 30_000 });
  return (await client.query(api.pendingMessages.getPendingMessagesForDaemon, { api_token: token, device_id: deviceId })).length;
}

/** How restartHeldBy's answer begins when the check itself failed, and no work was seen. */
export const WORK_UNKNOWN = "whether work runs on it could not be read";

/**
 * Why nothing may restart the host's daemon now, an install included, or null. A check that fails is a
 * reason too: a restart nobody could clear is the one that cuts work off.
 */
export async function restartHeldBy(
  host: RemoteHost,
  deviceId: string | undefined,
  deps: { exec?: Exec; waiting?: typeof messagesWaitingFor } = {},
): Promise<string | null> {
  try {
    const holds = parseHostHolds((deps.exec ?? remoteExec)(host, HOST_HOLDS_SCRIPT, 60_000));
    if (!deviceId) throw new Error("its device id is unknown, so the messages waiting for it cannot be counted");
    const waiting = await (deps.waiting ?? messagesWaitingFor)(deviceId);
    if (waiting) holds.push(waiting === 1 ? "a message to deliver" : `${waiting} messages to deliver`);
    return holds.length ? `${holds.join(", ")} on it` : null;
  } catch (err) {
    return `${WORK_UNKNOWN} (${err instanceof Error ? err.message : String(err)})`;
  }
}

/** Who started the work that brought an update to the host: this machine, and the session when one is known. */
export async function startedBy(session?: string): Promise<string> {
  const { deviceId, deviceLabel } = await import("../remote/device.js");
  const { sessionIdFromEnv } = await import("../sessionIdentity.js");
  const id = session ?? sessionIdFromEnv();
  return `${deviceLabel()} (device ${deviceId().slice(0, 8)}), ${id ? `session ${id}` : "no session (a wake or a command by hand)"}`;
}

/** Append one line to the host's daemon.log, in the daemon's own format. */
export function noteInHostLog(host: RemoteHost, line: string, exec: Exec = remoteExec): void {
  const text = `[${new Date().toISOString()}] [LIFECYCLE] ${line.replace(/\s+/g, " ")}`;
  exec(host, `mkdir -p "$HOME/.codecast" && printf '%s\\n' ${shq(text)} >> "$HOME/.codecast/daemon.log"`, 30_000);
}
