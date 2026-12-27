import { execFileSync } from "../proc.js";
import { remoteExec } from "../browser/remote.js";
import { pushCodecastConfig } from "../browser/provisionLinux.js";
import { agentCliInstallScript, parseAgentCliReport } from "../browser/provisionAgents.js";
import { readInstalledClientVersions } from "../remote/agentAuth.js";
import { ssh, sshBase, sshDestination, type RemoteHost } from "../remote/session-move.js";
import { REMOTE_DEVICE_MARKER_REL } from "../remote/device.js";
import { cwdGitRoot } from "../cloud/hostGit.js";
import { readHostDeviceId, readyHostHome, remoteRepoPath, waitForDeviceOnline } from "../cloud/prepare.js";
import { convexClient } from "../remote/convexClient.js";
import { SSHD_KEEPALIVE_SCRIPT } from "../cloud/reach.js";
import { macDesktopScript, parseMacDesktop } from "./macLogin.js";
import { HELD_CONFIG, startHostHold } from "./recordsHold.js";
import { DAEMON_STOP_SIGKILL_MS } from "../shutdownBudget.js";

/**
 * FUSE for reached folders (cloud/reach.ts): FUSE-T needs no kernel extension
 * (it serves each mount over a local NFS server), and its sshfs build mounts
 * the laptop's folder. Both are Apple-notarized installer packages, installed
 * with sudo rather than Homebrew because a Mac host's Homebrew often belongs to
 * another login (ec2-user) than the one sessions run as.
 */
const FUSE_T_PKG = "https://github.com/macos-fuse-t/fuse-t/releases/download/1.2.9/fuse-t-macos-installer-1.2.9.pkg";
const FUSE_T_SSHFS_PKG = "https://github.com/macos-fuse-t/sshfs/releases/download/1.0.2/sshfs-macos-installer-1.0.2.pkg";

export const MAC_REACH_SCRIPT = `if ! pkgutil --pkgs='org\\.fuse-t\\.core.*' >/dev/null || [ ! -x /usr/local/bin/sshfs ]; then
  pkgdir=$(mktemp -d)
  curl -fsSL -o "$pkgdir/fuse-t.pkg" ${FUSE_T_PKG}
  curl -fsSL -o "$pkgdir/sshfs.pkg" ${FUSE_T_SSHFS_PKG}
  sudo -n installer -pkg "$pkgdir/fuse-t.pkg" -target / >/dev/null
  sudo -n installer -pkg "$pkgdir/sshfs.pkg" -target / >/dev/null
  rm -rf "$pkgdir"
fi
${SSHD_KEEPALIVE_SCRIPT}`;

/** The browser `cast browser` drives. A stock AWS macOS image has none. */
const MAC_CHROME_SCRIPT = `if [ ! -d "/Applications/Google Chrome.app" ]; then
  chromedir=$(mktemp -d)
  curl -fsSL -o "$chromedir/chrome.dmg" https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg
  hdiutil attach -nobrowse -readonly -mountpoint "$chromedir/mnt" "$chromedir/chrome.dmg" >/dev/null
  sudo -n ditto "$chromedir/mnt/Google Chrome.app" "/Applications/Google Chrome.app"
  hdiutil detach "$chromedir/mnt" -quiet
  rm -rf "$chromedir"
fi`;

export const MAC_HOST_PATH = 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"';

export function macServiceLabel(user: string): string {
  if (!/^[a-zA-Z_][\w-]*$/.test(user)) throw new Error("unsupported Mac username");
  return `sh.codecast.remote.${user}`;
}

export function macBaseScript(): string {
  return `set -euo pipefail
${MAC_HOST_PATH}
[ "$(uname -s)" = Darwin ] || { echo 'This setup requires macOS' >&2; exit 1; }
command -v brew >/dev/null || { echo 'Homebrew is required on this Mac: https://brew.sh' >&2; exit 1; }
export HOMEBREW_NO_AUTO_UPDATE=1
for tool in tmux jq node python3; do
  command -v "$tool" >/dev/null || brew install "$tool"
done
command -v git >/dev/null
command -v bun >/dev/null || curl -fsSL https://bun.sh/install | bash
mkdir -p "$HOME/work" "$HOME/.codecast"
for agent in .codex .claude .gemini .grok; do
  if [ -L "$HOME/$agent" ]; then
    echo "$agent is a linked configuration directory. Use a dedicated login with regular agent directories; setup will not replace shared dotfiles." >&2
    exit 1
  fi
done
${MAC_CHROME_SCRIPT}
${MAC_REACH_SCRIPT}
echo MAC-BASE-OK`;
}

/** Where macDaemonScript left the daemon: running in the login's desktop session, or installed to start when the login signs into it. */
export type MacDaemon = "running" | "at-login";

/**
 * The daemon runs in the login's desktop session, from the LaunchAgent
 * `cast setup` installs on any Mac, and launchd starts it when the login signs
 * in, which macDesktopScript arranges at every boot. A job outside that
 * session cannot open the login keychain, where codecast keeps the Claude
 * logins its sessions start with. Under the boot-time system job earlier host
 * setup installed, the eval host's daemon failed every minute to store one
 * (Dec 12, 2026), so this script deletes that job.
 *
 * Host setup and `cast hosts update --restart` both run it, so a Mac set up
 * with the boot-time job moves to the login session on its next update. With
 * `restart`, a login-session job that is already loaded has its daemon
 * stopped and is started again onto the newly installed cast. `kickstart -k`
 * takes the job down whole and ended every session on the Mac with it
 * (2026-10-16), and the bootout in `cast stop` takes it down the same way;
 * stopping only the process leaves their panes running. The stop escalates as
 * `cast stop` does, and the kickstart waits until the process is gone, because
 * launchd holds back a KeepAlive job whose recent runs crashed.
 */
export function macDaemonScript(host: Pick<RemoteHost, "user">, opts: { restart?: boolean } = {}): string {
  const label = macServiceLabel(host.user);
  const setup = `sudo launchctl asuser "$uid" sudo -n -H -u '${host.user}' env PATH="$PATH" CODECAST_NO_AUTOSTART=1 "$CAST_BIN" setup`;
  const start = opts.restart
    ? `if sudo launchctl print "gui/$uid/sh.codecast.daemon" >/dev/null 2>&1; then
  pid=$(cat "$HOME/.codecast/daemon.pid" 2>/dev/null || true)
  case "$pid" in ''|*[!0-9]*) ;; *)
    kill -TERM "$pid" 2>/dev/null || true
    for attempt in $(seq 1 ${DAEMON_STOP_SIGKILL_MS / 1000}); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
    kill -KILL "$pid" 2>/dev/null || true
    for attempt in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done;;
  esac
  sudo -n launchctl kickstart "gui/$uid/sh.codecast.daemon"
else
  ${setup}
fi`
    : `# A job already running keeps its daemon, since \`cast setup\` boots the job out to reload it.
if running; then echo MAC-DAEMON-OK; exit 0; fi
${setup}`;
  return `set -euo pipefail
${MAC_HOST_PATH}
sudo -n true
uid=$(id -u)
CAST_BIN=$(command -v cast)
case "$CAST_BIN" in *[!a-zA-Z0-9/_.-]*) echo 'Invalid cast path' >&2; exit 1;; esac
if [ -f /Library/LaunchDaemons/${label}.plist ] || sudo launchctl print system/${label} >/dev/null 2>&1; then
  sudo launchctl bootout system/${label} 2>/dev/null || true
  sudo rm -f /Library/LaunchDaemons/${label}.plist
  # From here a failure leaves the Mac with no daemon at all, so it says so.
  trap 'status=$?; [ "$status" = 0 ] || echo "NO DAEMON RUNS ON THIS MAC: the boot-time job ${label} was removed and the login-session job did not start; rerun host setup" >&2' EXIT
fi
# The marker makes the box a remote device for any daemon started here (remote/device.ts).
mkdir -p "$HOME/.codecast"
: > "$HOME/${REMOTE_DEVICE_MARKER_REL}"
# With CODECAST_NO_AUTOSTART, cast starts no daemon from this ssh login, where it would run outside the desktop session.
if ! sudo launchctl print "gui/$uid" >/dev/null 2>&1; then
  CODECAST_NO_AUTOSTART=1 "$CAST_BIN" setup
  echo MAC-DAEMON-AT-LOGIN
  exit 0
fi
running() { case "$(sudo launchctl print "gui/$uid/sh.codecast.daemon" 2>/dev/null || true)" in *"state = running"*) return 0;; esac; return 1; }
${start}
for attempt in {1..30}; do
  if running; then echo MAC-DAEMON-OK; exit 0; fi
  sleep 1
done
echo 'The daemon did not start; inspect ~/.codecast/launchd.err.log' >&2
exit 1`;
}

/** Restart a Mac host's daemon onto a newly installed cast (macDaemonScript), saying where it was left. */
export function restartMacDaemon(host: RemoteHost): MacDaemon {
  const out = run(host, macDaemonScript(host, { restart: true }), 90_000);
  if (out.includes("MAC-DAEMON-OK")) return "running";
  if (out.includes("MAC-DAEMON-AT-LOGIN")) return "at-login";
  throw new Error(`Mac daemon restart failed: ${out.slice(-600)}`);
}

function run(host: RemoteHost, script: string, timeout: number): string {
  return execFileSync("ssh", [...sshBase(host), sshDestination(host), "bash -s"], {
    input: `${MAC_HOST_PATH}\n${script}`, encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"],
  });
}

/**
 * codecast's base image, built on a fresh AWS Mac from its bootstrap login:
 * runtimes and Chrome, the managed codecast login signed into the desktop, the
 * signed release of cast (its helper matches the grants a person then gives
 * once), and the agent CLIs. Nothing personal: no configuration push, no agent
 * logins, no daemon and so no device identity.
 */
export async function buildMacBase(bootstrap: RemoteHost, log: (message: string) => void): Promise<{ login: RemoteHost; desktop: ReturnType<typeof parseMacDesktop> }> {
  const { provisionMacLogin } = await import("./macLogin.js");
  const { installHostRelease } = await import("./installRelease.js");
  const { BASE_IMAGE_LOGIN } = await import("./image.js");
  const base = (h: RemoteHost) => {
    const out = run(h, macBaseScript(), 30 * 60_000);
    if (!out.includes("MAC-BASE-OK")) throw new Error(`Mac setup did not complete: ${out.slice(-600)}`);
  };
  log(`runtimes and Chrome as ${bootstrap.user}, which owns Homebrew…`);
  base(bootstrap);
  const login = provisionMacLogin(bootstrap, BASE_IMAGE_LOGIN);
  log(`runtimes as ${login.user}…`);
  base(login);
  installHostRelease(login, "darwin", log);
  log("agent CLIs…");
  log(parseAgentCliReport(run(login, agentCliInstallScript(readInstalledClientVersions(), { upgradeCodex: true }), 15 * 60_000)));
  return { login, desktop: macDesktop(login) };
}

export async function provisionMacHost(host: RemoteHost, opts: { skipDaemon?: boolean; gitIdentity?: string }, log: (message: string) => void) {
  log("checking Mac and installing missing runtimes…");
  const base = run(host, macBaseScript(), 15 * 60_000);
  if (!base.includes("MAC-BASE-OK")) throw new Error(`Mac setup did not complete: ${base.slice(-600)}`);
  // A held machine hands its hold on (recordsHold.ts), as provisionLinuxHost does.
  const hold = startHostHold("darwin", (script) => run(host, script, 120_000));
  const { installMacCast } = await import("./updateMac.js");
  installMacCast(host, log);
  hold?.beforeConfig();
  log("installing missing agent CLIs…");
  const agents = run(host, agentCliInstallScript(readInstalledClientVersions(), { upgradeCodex: true }), 15 * 60_000);
  if (!agents.includes("AGENT-CLIS-OK")) throw new Error(`Agent setup did not complete: ${agents.slice(-600)}`);
  log(parseAgentCliReport(agents));
  log("connecting Codecast and syncing agent configuration…");
  await pushCodecastConfig(host, {}, hold ? HELD_CONFIG : {});
  const localGitRoot = cwdGitRoot();
  await readyHostHome(host, { onProgress: log, force: true, localGitRoot, repoPath: localGitRoot ? remoteRepoPath(host, localGitRoot) : undefined, gitIdentity: opts.gitIdentity });
  if (hold) {
    log("keeping every record there, as here: setting it and reading it back…");
    hold.beforeDaemon();
  }
  let daemon: MacDaemon | undefined;
  if (!opts.skipDaemon) {
    log(`starting the daemon in ${host.user}'s desktop session…`);
    const out = run(host, macDaemonScript(host), 60_000);
    daemon = out.includes("MAC-DAEMON-OK") ? "running" : out.includes("MAC-DAEMON-AT-LOGIN") ? "at-login" : undefined;
    if (!daemon) throw new Error(`Mac daemon setup failed: ${out.slice(-600)}`);
  }
  log("signing the session login into the Mac's desktop (cast computer, a headed browser)…");
  const desktop = macDesktop(host);
  // The read must not start a daemon from this ssh login, outside the desktop session.
  const deviceId = readHostDeviceId(host, (h, command, timeoutMs) => ssh(h, `export CODECAST_NO_AUTOSTART=1; ${command}`, timeoutMs));
  if (!deviceId) throw new Error("Mac did not report its Codecast device identity");
  const version = remoteExec(host, `${MAC_HOST_PATH}; cast --version`, 30_000).trim();
  if (daemon === "running") await waitForMacDaemon(deviceId, log);
  return { deviceId, version, daemon, ...desktop };
}

/** Wait for the Mac's daemon to report in. */
export async function waitForMacDaemon(deviceId: string, log: (message: string) => void): Promise<void> {
  const { client, api, token } = await convexClient();
  await waitForDeviceOnline(client, api, token, deviceId, log);
}

/** Make the session login the Mac's desktop and report where that stands. */
export function macDesktop(host: RemoteHost): ReturnType<typeof parseMacDesktop> {
  return parseMacDesktop(run(host, macDesktopScript(host.user), 60_000));
}

/** The helper grants macOS lets only a person at the screen give, still missing
 *  on a desktop that is live. Empty when both are on or unreadable. */
export function macMissingGrants(host: RemoteHost): string[] {
  try {
    const out = remoteExec(host, `${MAC_HOST_PATH}; cast computer permissions --json`, 120_000);
    const status = JSON.parse(out) as { permissions?: Array<{ id: string; status: string }> };
    return (status.permissions ?? []).filter((p) => p.status !== "granted").map((p) => p.id === "screenshots" ? "Screen Recording" : "Accessibility");
  } catch {
    return [];
  }
}

/** Whether any agent session runs on the Mac: a reboot would end it. */
export function macRunsSessions(host: RemoteHost): boolean {
  return remoteExec(host, "pgrep -x tmux >/dev/null && echo busy || echo idle", 30_000).trim() === "busy";
}
