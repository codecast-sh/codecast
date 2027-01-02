/**
 * Turn a bare Ubuntu EC2 instance into a full codecast remote service.
 *
 * One idempotent command installs four capabilities:
 *
 *   1. A real display. Chrome on the box renders into Xvfb (:99) instead of
 *      running headless, so its pixels exist somewhere a camera can point at.
 *   2. A live view. mediamtx serves the display as RTSP (VLC) and HLS (any
 *      browser). The encoder only runs while someone is actually watching
 *      (runOnDemand), so the stream costs zero CPU the rest of the time.
 *      Both listeners bind to loopback ONLY — the screen shows logged-in
 *      pages, and the way in is an SSH tunnel, never an open port.
 *   3. An idle watchdog. The box powers itself off after N minutes with no
 *      inbound SSH, no Chrome, no Claude and no viewer. EC2 turns an OS
 *      shutdown into a "stopped" instance, so idle time costs only the disk.
 *   4. A codecast daemon. The bundled cast CLI runs under bun as a systemd
 *      service with CODECAST_REMOTE_DEVICE=1, registering the box as a remote
 *      device sessions can be moved to (`cast remote move`).
 *
 * The provisioning script travels over ssh stdin (the same pattern as
 * remoteSnapshotScript in wipSnapshot.ts) — nothing needs to be present on the
 * box beforehand except the Ubuntu image itself.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { installHostRelease, type CastRelease, type HostCastSource } from "../hosts/installRelease.js";
import type { RemoteHost } from "../remote/session-move.js";
import { withReservation } from "../remote/recordsHost.js";
import { copyCredentialToRemote, ensureRemoteClaudeReady, shq, sshDestination, sshIdentity } from "../remote/session-move.js";
import { readInstalledClientVersions } from "../remote/agentAuth.js";
import { cwdGitRoot } from "../cloud/hostGit.js";
import { REMOTE_DEVICE_MARKER_REL } from "../remote/device.js";
import { REMOTE_BUNDLE_DIR } from "./castBundle.js";
import { bunWrapperScript } from "../bunIsolation.js";
import { portBlocksOff } from "../portBlock.js";
import { needrestartExceptionOff, needrestartExceptionScript } from "./needrestartException.js";
import { KEEP_SESSIONS_CONF, KEEP_SESSIONS_FILE, KEEP_SESSIONS_SETTINGS, NO_START_LIMIT } from "../systemdDaemonUnit.js";
import { addUserRootScript, addUserSelfScript, enableUserDaemonScript, isLinuxUserName, sharedHostMarkScript, sharedHostSetupScript, teammateSteps, USER_DAEMON_UNIT, userToolPath } from "./sharedHost.js";
import { summarizeHostTools } from "../cloud/hostTools.js";
import { agentCliInstallScript, parseAgentCliReport } from "./provisionAgents.js";
import { remoteExec, remoteExecAsync, scpTo } from "./remote.js";
import { ACCOUNT_MARKS_FILE, reservationsByAccount } from "../ccProfileFlags.js";
import { isDeviceBoundToken, secretFromStored } from "../bearerToken.js";
import { presentToken } from "@platform/auth/tokenFormat";
import { mintTokenForDevice } from "../remote/convexClient.js";
import { readHostDeviceId } from "../cloud/prepare.js";
import { defaultConfigDir } from "../config/configDir.js";
import { cloudIdleProbeScript } from "../cloud/idleProbe.js";
import announceA11yBusScript from "../computer/linux/announce-a11y-bus.py" with { type: "text" };
import { SSHD_KEEPALIVE_SCRIPT } from "../cloud/reach.js";
import { keychainSigningIdentity } from "../computer/helperApp.js";
import { HELD_CONFIG, startHostHold, type HostHold } from "../hosts/recordsHold.js";
import { SCREEN_DISPLAY, SCREEN_SIZE, RTSP_PORT, HLS_PORT, VNC_PORT, NOVNC_PORT } from "./hostScreen.js";
export { SCREEN_DISPLAY, SCREEN_SIZE, RTSP_PORT, HLS_PORT, VNC_PORT, NOVNC_PORT };

const MEDIAMTX_VERSION = "v1.20.1";

/**
 * The idle watchdog's version, recorded in the host registry by `cast hosts
 * provision` (watchdogVersion). Version 2 subtracts a live SSH agent bridge
 * (cloud/agentBridge.ts) from the inbound-ssh count, so the bridge cannot
 * keep the box awake and billing forever; `cast hosts forward-agent` refuses
 * to enable the bridge on a host provisioned before it. Version 3 subtracts
 * each reached folder's connection the same way (cloud/reach.ts) and comes
 * with sshfs installed; `cast hosts reach` refuses a host below it.
 * Version 4 subtracts the laptop Chrome link (cloud/browserLink.ts); the
 * laptop daemon holds no link to a host below it.
 */
export const IDLE_WATCHDOG_VERSION = 5;

export interface IdleConfig {
  action?: "poweroff" | "marker";
  home?: string;
}

export function idleConfigScript(minutes: number, { action, home }: IdleConfig = {}): string {
  return Object.entries({ minutes, action, home })
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `echo "${value}" | sudo tee /etc/cast-idle-${name} >/dev/null`)
    .join("\n");
}

export function idleInstallScript(): string {
  return `sudo mkdir -p /usr/local/lib/codecast
sudo tee /usr/local/lib/codecast/idle-probe.py >/dev/null <<'IDLE_PROBE'
${cloudIdleProbeScript}
IDLE_PROBE
sudo chmod 644 /usr/local/lib/codecast/idle-probe.py
sudo tee /usr/local/bin/cast-idle-check >/dev/null <<'IDLE'
#!/bin/bash
# Power off after N idle minutes. EC2 turns an OS shutdown into a stopped
# instance, so this is what makes idle time cost only the disk.
# "Active" means someone or something is genuinely using the machine:
#   - an inbound SSH connection (a person, a CDP tunnel, a stream viewer),
#     minus the laptop daemon's agent bridge: that connection exists only to
#     forward the laptop's ssh-agent and would otherwise hold the box awake
#     forever. Each bridge runs one sleeper with argv0 exactly
#     "cast-agent-bridge" (exec -a), and pgrep's anchored match counts only
#     those — the bash wrapper sshd runs also has the literal in its cmdline
#     and must not be counted, or a real session could read as idle. A
#     reached laptop folder (cast hosts reach) is the same: one connection
#     per folder, whose sshfs runs as "cast-reach :<path> <mountpoint> ...".
#     So is the laptop's Chrome link (one sleeper "cast-browser-link"),
#     which only lets this box's sessions reach the laptop's browser.
#   - the encoder running (someone is literally watching the screen)
#   - the codecast daemon's activity stamp is fresh: it touches
#     ~/.codecast/host-active when a message is delivered, a transcript grows
#     or a session launches. A dormant session's claude process is alive but
#     idle, so counting processes kept the box awake and billing forever;
#     the stamp lets it sleep, and the queued work that wakes it resumes the
#     session (its worktree and transcript are on this disk).
# Until the daemon has written a stamp at all (a box provisioned before this
# rule) the old process rules apply, so an upgrade never sleeps under a live
# session. The daemon's own outbound websocket deliberately does NOT count.
MINUTES=$(cat /etc/cast-idle-minutes 2>/dev/null || echo 0)
ACTION=$(cat /etc/cast-idle-action 2>/dev/null)
HOME_DIR=$(cat /etc/cast-idle-home 2>/dev/null)
[ -n "$HOME_DIR" ] || HOME_DIR=/home/ubuntu
MARKER=/.namespace/tasks/cast-idle
if [ "$ACTION" = marker ] && [ -e "$MARKER" ]; then
  boot=$(( $(date +%s) - $(cut -d. -f1 /proc/uptime) ))
  if [ "$MINUTES" -le 0 ] || [ "$(stat -c %Y "$MARKER")" -lt "$boot" ]; then rm -f "$MARKER"; fi
fi
[ "$MINUTES" -le 0 ] && exit 0
STATE=/run/cast-last-active
STAMP=$HOME_DIR/.codecast/host-active
active=0
conns=$(ss -Htn state established '( sport = :22 )' | wc -l)
bridges=$(pgrep -c -f '^cast-agent-bridge$' 2>/dev/null)
[ -n "$bridges" ] || bridges=0
reaches=$(pgrep -c -f '^cast-reach :' 2>/dev/null)
[ -n "$reaches" ] || reaches=0
links=$(pgrep -c -f '^cast-browser-link$' 2>/dev/null)
[ -n "$links" ] || links=0
[ $(( conns - bridges - reaches - links )) -gt 0 ] && active=1
pgrep -f 'x11grab' >/dev/null 2>&1 && active=1
if ! timeout 15s python3 /usr/local/lib/codecast/idle-probe.py "$HOME_DIR" > /run/cast-idle-work.json; then
  active=1
fi
if [ -f "$STAMP" ]; then
  [ $(( $(date +%s) - $(stat -c %Y "$STAMP") )) -lt 180 ] && active=1
else
  pgrep -f 'chrome' >/dev/null 2>&1 && active=1
  pgrep -x claude >/dev/null 2>&1 && active=1
fi
now=$(date +%s)
if [ "$active" = 1 ]; then
  echo "$now" > "$STATE"
  [ "$ACTION" = marker ] && touch "$MARKER"
  exit 0
fi
last=$(cat "$STATE" 2>/dev/null || echo "$now")
[ -f "$STATE" ] || echo "$now" > "$STATE"
if [ $(( now - last )) -ge $(( MINUTES * 60 )) ]; then
  if [ "$ACTION" = marker ]; then
    rm -f "$MARKER"
  else
    logger -t cast-idle "idle for $MINUTES minutes — powering off"
    systemctl poweroff
  fi
fi
IDLE
sudo chmod 755 /usr/local/bin/cast-idle-check`;
}

/** Where provisioning installs announce-a11y-bus.py, which cast-display.service runs as Xvfb starts. */
export const A11Y_ANNOUNCE_PATH = "/usr/local/lib/codecast/announce-a11y-bus.py";

/**
 * Everything that can be done with root and apt, in one shot. Idempotent:
 * every step checks before it acts, so re-running after a partial failure
 * (or to pick up a config change) is the intended repair path.
 */
export function baseProvisionScript(idleStopMinutes: number): string {
  const { width, height } = SCREEN_SIZE;
  return `set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

echo "[1/6] packages"
NEED=""
# The Noto fonts: a stock image ships only Liberation, so any page outside
# Latin script (Arabic, Hebrew, CJK, emoji) renders as missing-glyph boxes in
# the agent's screenshots, the browser view and VNC alike.
# The rest after the fonts are cast computer's: AT-SPI and its GObject bindings
# read an app's tree, libatk-adaptor bridges GTK3 apps onto the accessibility
# bus, python3-xlib finds windows, carries pointer and keyboard input and takes
# screenshots, and xclip carries paste. sshfs mounts the laptop folders the
# human approved with cast hosts reach. sqlite3 reads and writes Chrome's cookie
# databases (credentials.ts, profile.ts). gcc and libc6-dev give the host a C
# compiler: the CLI's own tests build a small C program.
for p in xvfb ffmpeg tmux git rsync curl jq sqlite3 fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
  at-spi2-core libatk-adaptor python3-gi gir1.2-atspi-2.0 python3-xlib xclip sshfs gcc libc6-dev; do dpkg -s "$p" >/dev/null 2>&1 || NEED="$NEED $p"; done
if [ -n "$NEED" ]; then sudo apt-get update -qq && sudo apt-get install -y -qq $NEED; fi
# Google ships Chrome for x86_64 Linux only: an arm64 host (Graviton) runs
# everything else, with no browser of its own.
ARCH=$(dpkg --print-architecture)
if [ "$ARCH" = amd64 ] && ! command -v google-chrome >/dev/null 2>&1; then
  dl=$(mktemp -d)
  wget -qO "$dl/chrome.deb" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
  sudo apt-get install -y -qq "$dl/chrome.deb" && rm -rf "$dl"
elif [ "$ARCH" != amd64 ]; then
  echo "no Chrome on $ARCH: this host has no browser of its own"
fi

${SSHD_KEEPALIVE_SCRIPT}

echo "[2/6] swap"
if [ ! -f /swapfile ]; then
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap -q /swapfile && sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

echo "[3/6] display (Xvfb ${SCREEN_DISPLAY})"
# Every time the display starts, announce the accessibility bus on it before
# any app launches: an app started on it with nothing but DISPLAY finds the bus
# only through the root window, and one that starts without it never joins.
# The script waits for the user's session bus (lingering starts it at boot).
# -noreset: Xvfb otherwise resets when its last client disconnects, which
# wipes the root window's properties, the announcement included.
sudo mkdir -p /usr/local/lib/codecast
sudo tee ${A11Y_ANNOUNCE_PATH} >/dev/null <<'A11Y'
${announceA11yBusScript}
A11Y
sudo chmod 644 ${A11Y_ANNOUNCE_PATH}
sudo tee /etc/systemd/system/cast-display.service >/dev/null <<'UNIT'
[Unit]
Description=Virtual display for the codecast remote browser
[Service]
User=ubuntu
ExecStart=/usr/bin/Xvfb ${SCREEN_DISPLAY} -screen 0 ${width}x${height}x24 -nolisten tcp -noreset
ExecStartPost=-/usr/bin/python3 ${A11Y_ANNOUNCE_PATH} ${SCREEN_DISPLAY}
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT

echo "[4/6] stream (mediamtx ${MEDIAMTX_VERSION}, loopback only)"
if [ ! -x /usr/local/bin/mediamtx ] || ! /usr/local/bin/mediamtx --version 2>/dev/null | grep -q "${MEDIAMTX_VERSION}"; then
  dl=$(mktemp -d)
  wget -qO "$dl/mediamtx.tar.gz" "https://github.com/bluenviron/mediamtx/releases/download/${MEDIAMTX_VERSION}/mediamtx_${MEDIAMTX_VERSION}_linux_$(dpkg --print-architecture).tar.gz"
  tar -xzf "$dl/mediamtx.tar.gz" -C "$dl" mediamtx
  sudo install -m 755 "$dl/mediamtx" /usr/local/bin/mediamtx
  rm -rf "$dl"
fi
sudo tee /etc/mediamtx.yml >/dev/null <<'MTX'
# The screen stream. Loopback only — reached through an SSH tunnel.
logLevel: info
api: no
metrics: no
playback: no
rtsp: yes
rtspTransports: [tcp]
rtspAddress: 127.0.0.1:${RTSP_PORT}
rtmp: no
hls: yes
hlsAddress: 127.0.0.1:${HLS_PORT}
webrtc: no
srt: no
paths:
  screen:
    # The encoder exists only while a viewer is connected.
    runOnDemand: >
      ffmpeg -loglevel error -f x11grab -draw_mouse 1 -framerate 12
      -video_size ${width}x${height} -i ${SCREEN_DISPLAY}
      -c:v libx264 -preset ultrafast -tune zerolatency -g 24
      -pix_fmt yuv420p -b:v 2500k -maxrate 3000k -bufsize 5000k
      -rtsp_transport tcp -f rtsp rtsp://127.0.0.1:$RTSP_PORT/$MTX_PATH
    runOnDemandRestart: yes
    runOnDemandCloseAfter: 10s
MTX
sudo tee /etc/systemd/system/cast-stream.service >/dev/null <<'UNIT'
[Unit]
Description=codecast screen stream (RTSP + HLS on loopback)
After=cast-display.service
[Service]
User=ubuntu
Environment=DISPLAY=${SCREEN_DISPLAY}
ExecStart=/usr/local/bin/mediamtx /etc/mediamtx.yml
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT

echo "[4b/6] vnc (x11vnc + noVNC, loopback only)"
NEEDV=""
for p in x11vnc novnc websockify; do dpkg -s "$p" >/dev/null 2>&1 || NEEDV="$NEEDV $p"; done
if [ -n "$NEEDV" ]; then sudo apt-get install -y -qq $NEEDV; fi
sudo tee /etc/systemd/system/cast-vnc.service >/dev/null <<'UNIT'
[Unit]
Description=codecast machine-level VNC (x11vnc on loopback)
After=cast-display.service
[Service]
User=ubuntu
ExecStart=/usr/bin/x11vnc -display ${SCREEN_DISPLAY} -localhost -nopw -shared -forever -noxdamage -quiet -rfbport ${VNC_PORT}
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT
sudo tee /etc/systemd/system/cast-novnc.service >/dev/null <<'UNIT'
[Unit]
Description=codecast noVNC web client (websockify on loopback)
After=cast-vnc.service
[Service]
User=ubuntu
ExecStart=/usr/bin/websockify --web /usr/share/novnc 127.0.0.1:${NOVNC_PORT} 127.0.0.1:${VNC_PORT}
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT

echo "[4c/6] computer use (a user bus that outlives logins)"
# The accessibility bus lives on the user's D-Bus session, which exists only
# while a login does. The daemon is a system service with no login of its own,
# so without lingering cast computer loses every app the moment the last SSH
# session closes.
sudo loginctl enable-linger ubuntu

echo "[5/6] idle watchdog (${idleStopMinutes}m)"
${idleConfigScript(idleStopMinutes)}
${idleInstallScript()}
sudo tee /etc/systemd/system/cast-idle.service >/dev/null <<'UNIT'
[Unit]
Description=codecast idle check
[Service]
Type=oneshot
ExecStart=/usr/local/bin/cast-idle-check
UNIT
sudo tee /etc/systemd/system/cast-idle.timer >/dev/null <<'UNIT'
[Unit]
Description=codecast idle check timer
[Timer]
OnBootSec=5min
OnUnitActiveSec=2min
[Install]
WantedBy=timers.target
UNIT

echo "[6/6] enable services"
sudo systemctl daemon-reload
sudo systemctl enable --now cast-display.service cast-stream.service cast-vnc.service cast-novnc.service cast-idle.timer
sudo systemctl restart cast-vnc.service cast-novnc.service
# A display already running (a reprovisioned host) never ran the hook above,
# and restarting it would close every app on it: announce the bus directly.
sudo -u ubuntu XDG_RUNTIME_DIR=/run/user/$(id -u ubuntu) /usr/bin/python3 ${A11Y_ANNOUNCE_PATH} ${SCREEN_DISPLAY} || true
echo PROVISION-BASE-OK`;
  // Interpolation note: the \${...} constants above are filled in by THIS
  // template literal. The heredocs are quoted ('UNIT', 'MTX', 'IDLE') so the
  // remote shell expands nothing — the bare $RTSP_PORT/$MTX_PATH in
  // runOnDemand survive to mediamtx, and the $(...) in the idle script survive
  // to its own runtime.
}

export function remoteDaemonEnv(home: string): Array<[string, string]> {
  return [
    ["CODECAST_REMOTE_DEVICE", "1"],
    ["CODECAST_CLOUD", "1"],
    ["HOME", home],
    ["PATH", `/usr/local/bin:/usr/bin:/bin:${home}/.local/bin`],
  ];
}

export function remoteDeviceMarkerCommand(home: string): string {
  return `install -d -m 700 ${home}/.codecast && : > ${home}/${REMOTE_DEVICE_MARKER_REL}`;
}

/**
 * The daemon systemd unit; installed after the cast binary and config exist.
 * On a shared host (sharedHost.ts) the owner's daemon is a peer like every
 * other user's: not a remote device, its Claude token from its own
 * ~/.codecast/claude.env, and its own tools on PATH, since /usr/local/bin
 * holds no links into homes there.
 */
export function daemonUnitScript(opts: { shared?: boolean } = {}): string {
  const cast = opts.shared ? "/home/ubuntu/.local/bin/cast" : "/usr/local/bin/cast";
  const marker = opts.shared
    ? `# A shared host's daemons are peers, never remote devices (docs/architecture/shared-hosts.md).
install -d -m 700 /home/ubuntu/.codecast && rm -f /home/ubuntu/${REMOTE_DEVICE_MARKER_REL}`
    : `# The marker makes the box a remote device for any daemon started here, not
# only the one this unit starts (remote/device.ts).
${remoteDeviceMarkerCommand("/home/ubuntu")}`;
  const env = opts.shared
    ? `Environment=CODECAST_CLOUD=1
Environment=HOME=/home/ubuntu
Environment=PATH=${userToolPath("/home/ubuntu")}
EnvironmentFile=-/home/ubuntu/.codecast/claude.env`
    : remoteDaemonEnv("/home/ubuntu").map(([name, value]) => `Environment=${name}=${value}`).join("\n");
  return `set -euo pipefail
tmux_pids=$(bash -c ${shq(DAEMON_CGROUP_TMUX_SCRIPT)})
if [ -n "$tmux_pids" ]; then
  echo "The daemon service owns tmux servers ($tmux_pids); finish those sessions before provisioning again" >&2
  exit 1
fi
if sudo systemctl cat codecast-daemon.service >/dev/null 2>&1; then sudo systemctl stop codecast-daemon.service; fi
${opts.shared ? `# This unit runs the owner's daemon, so a per-user one for the owner (a hand-built host) must not run beside it.
sudo systemctl disable --now ${USER_DAEMON_UNIT}ubuntu.path ${USER_DAEMON_UNIT}ubuntu.service >/dev/null 2>&1 || true
` : ""}CODECAST_NO_AUTO_UPDATE=1 ${cast} stop
${marker}
sudo tee /etc/systemd/system/codecast-daemon.service >/dev/null <<'UNIT'
[Unit]
Description=codecast daemon (${opts.shared ? "shared host owner" : "remote device"})
After=network-online.target
Wants=network-online.target
${NO_START_LIMIT}
[Service]
User=ubuntu
${env}
WorkingDirectory=/home/ubuntu
ExecStart=${cast} _daemon
Restart=always
RestartSec=5
${KEEP_SESSIONS_SETTINGS}
[Install]
WantedBy=multi-user.target
UNIT
${needrestartExceptionScript()}
sudo systemctl daemon-reload
sudo systemctl enable --now codecast-daemon.service
sleep 3
sudo systemctl is-active --quiet codecast-daemon.service
echo DAEMON-UNIT-OK`;
}

/** The CLI package this cast runs from: .../packages/cli */
function cliSourceRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function hasHostBuildSource(): boolean {
  return fs.existsSync(path.join(cliSourceRoot(), "src", "index.ts"));
}

/** The version the bundle built from this source will report. */
export function cliSourceVersion(): string {
  return JSON.parse(fs.readFileSync(path.join(cliSourceRoot(), "package.json"), "utf-8")).version;
}

/**
 * The commit a build comes from, and how many uncommitted files ride along.
 * The build takes the working tree as it is, so in a checkout shared with other
 * sessions their unfinished edits reach the host; saying so is the least a
 * command that ships code to another machine owes its operator.
 */
function describeSourceTree(dir: string): string {
  try {
    const sha = execFileSync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { encoding: "utf-8" }).trim();
    const dirty = execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf-8" }).split("\n").filter(Boolean).length;
    return dirty ? `${sha} with ${dirty} uncommitted file${dirty === 1 ? "" : "s"}` : sha;
  } catch {
    return "a tree that is not a git checkout";
  }
}

/**
 * Build the cast bundles the box runs.
 *
 * NOT a compiled standalone binary: bun's --compile output segfaults on Linux
 * inside the daemon path (verified on both the modern and baseline x64
 * targets — a JSC crash in the standalone runtime). The box instead gets the
 * same shape the npm package ships — the bundled dist entrypoints — run under
 * a real bun install. dist is self-contained (workspace deps inlined), so the
 * box needs bun plus the complete dist tree, including split chunks and assets.
 *
 * Only possible when this cast runs from a source checkout.
 */
export function buildLinuxCast(onProgress: (m: string) => void): { distDir: string; indexJs: string; daemonJs: string } {
  return buildHostCast(onProgress, "linux");
}

/**
 * A Mac host's computer helper signed by the release team, so the
 * Accessibility and Screen Recording grants the host holds for
 * `sh.codecast.computer` cover every build put on it. An ad-hoc helper is a
 * new app to TCC on each update and drives nothing until someone clicks
 * through System Settings on the box again.
 */
function macHelperSigning(platform: "linux" | "darwin"): { CODECAST_SIGN_IDENTITY?: string } {
  if (platform !== "darwin" || process.env.CODECAST_SIGN_IDENTITY) return {};
  const identity = keychainSigningIdentity();
  return identity ? { CODECAST_SIGN_IDENTITY: identity } : {};
}

export function buildHostCast(onProgress: (m: string) => void, platform: "linux" | "darwin"): { distDir: string; indexJs: string; daemonJs: string } {
  const cliRoot = cliSourceRoot();
  const entry = path.join(cliRoot, "src", "index.ts");
  if (!fs.existsSync(entry)) {
    throw new Error(
      "cast is not running from a source checkout, so it cannot build itself for the box.\n" +
        "  Run provisioning from the dev checkout (bun src/index.ts).",
    );
  }
  onProgress(`building cast ${cliSourceVersion()} bundles (dist) from ${describeSourceTree(cliRoot)}…`);
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), `cast-${platform}-dist-`));
  let built = false;
  try {
    // Through run-interactive: started from an agent shell, the build inherits
    // the daemon's utility QoS clamp and ran past its timeout under load.
    execFileSync("bun", [path.join(cliRoot, "scripts", "run-interactive.ts"), "--", "bun", "run", "build", "--outdir", distDir], {
      cwd: cliRoot,
      env: { ...process.env, CODECAST_BUNDLE_PLATFORM: platform, ...macHelperSigning(platform) },
      stdio: ["ignore", "ignore", "pipe"],
      timeout: platform === "darwin" ? 900_000 : 300_000,
    });
    const bundles = {
      distDir,
      indexJs: path.join(distDir, "main.js"),
      daemonJs: path.join(distDir, "daemon.js"),
    };
    for (const entry of [bundles.indexJs, bundles.daemonJs]) {
      if (!fs.existsSync(entry)) throw new Error(`cast build did not produce ${entry}`);
    }
    built = true;
    return bundles;
  } finally {
    if (!built) fs.rmSync(distDir, { recursive: true, force: true });
  }
}

export function uploadLinuxCast(host: RemoteHost, distDir: string): void {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cast-linux-upload-"));
  try {
    const archive = path.join(stage, "dist.tar.gz");
    // No extended attributes: macOS tags every file, and GNU tar on the host warns on each one.
    execFileSync("tar", ["--no-xattrs", "-czf", archive, "-C", distDir, "."], { timeout: 60_000, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const remoteStage = remoteExec(host, "mktemp -d /tmp/cast-linux-upload.XXXXXXXXXX");
    try {
      scpTo(host, archive, `${remoteStage}/dist.tar.gz`);
      const stagedDist = shq(`${remoteStage}/dist`);
      remoteExec(
        host,
        `mkdir ${stagedDist} && tar -xzf ${shq(`${remoteStage}/dist.tar.gz`)} -C ${stagedDist} && ` +
          `test -f ${stagedDist}/main.js && test -f ${stagedDist}/daemon.js && ` +
          `chmod -R a+rX ${stagedDist} && sudo mkdir -p /usr/local/lib/codecast && ` +
          `sudo cp -R ${stagedDist}/. /usr/local/lib/codecast/ && ` +
          "sudo install -m 644 /usr/local/lib/codecast/main.js /usr/local/lib/codecast/index.js && " +
          // A new file renamed over the wrapper: the daemon runs it, and writing into a running script fails "Text file busy".
          `printf %s ${shq(bunWrapperScript(shq(`/home/${host.user}/.bun/bin/bun`), `${REMOTE_BUNDLE_DIR}/index.js`))} > ${shq(`${remoteStage}/cast`)} && ` +
          `sudo install -m 755 ${shq(`${remoteStage}/cast`)} /usr/local/bin/cast.new && sudo mv -f /usr/local/bin/cast.new /usr/local/bin/cast && ` +
          // ~/.local/bin comes first on every agent's PATH, and a release install
          // (installRelease.ts) leaves its own binary there; point it at this one
          // so the host runs one cast (2026-09-29: a 1.1.147 binary there ran every
          // mirror apply while /usr/local/bin held 1.1.159).
          `mkdir -p "$HOME/.local/bin" && ln -sfn /usr/local/bin/cast "$HOME/.local/bin/cast" && ln -sfn cast "$HOME/.local/bin/codecast"`,
        60_000,
      );
    } finally {
      remoteExec(host, `rm -rf ${shq(remoteStage)}`);
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

export { REMOTE_BUNDLE_DIR };
const REMOTE_BUNDLE_PREVIOUS = `${REMOTE_BUNDLE_DIR}.previous`;

/**
 * Put the CLI built from this checkout on a host, and prove it runs there
 * before anything restarts onto it.
 *
 * The build is split, so a bundle that is missing one chunk still installs
 * cleanly and only fails when something loads it; on 2026-09-14 that something
 * was the daemon, which then crash-looped. Running `cast --version` on the host
 * while the old daemon is still serving turns that into a failed command with
 * nothing broken. Any failure after the current bundle is copied aside puts it
 * back, so a host is never left on a mixed or unproven tree.
 *
 * The idle watchdog and probe are not part of the bundle: provisioning writes
 * them, so this leaves them as they are.
 */
export function installLinuxCast(host: RemoteHost, onProgress: (m: string) => void = () => {}, source: HostCastSource = "release", release?: CastRelease): { version: string } {
  if (source === "release" || !hasHostBuildSource()) return { version: installHostRelease(host, "linux", onProgress, release) };
  const want = cliSourceVersion();
  const bundles = buildLinuxCast(onProgress);
  const restore = () =>
    remoteExec(host, `if [ -d ${REMOTE_BUNDLE_PREVIOUS} ]; then sudo rm -rf ${REMOTE_BUNDLE_DIR} && sudo mv ${REMOTE_BUNDLE_PREVIOUS} ${REMOTE_BUNDLE_DIR}; fi`, 120_000);
  try {
    onProgress("keeping the current bundle for rollback…");
    remoteExec(host, `sudo rm -rf ${REMOTE_BUNDLE_PREVIOUS}; if [ -d ${REMOTE_BUNDLE_DIR} ]; then sudo cp -a ${REMOTE_BUNDLE_DIR} ${REMOTE_BUNDLE_PREVIOUS}; fi`, 120_000);
    let got: string;
    try {
      onProgress("uploading cast bundles…");
      uploadLinuxCast(host, bundles.distDir);
      onProgress("checking the new bundle runs on the host…");
      got = remoteExec(host, "/usr/local/bin/cast --version", 60_000);
    } catch (err) {
      restore();
      throw new Error(`installing cast ${want} failed, and the previous bundle is back in place: ${(err as Error).message}`);
    }
    if (!got.split(/\s+/).includes(want)) {
      restore();
      throw new Error(`the new bundle does not run on the host (expected ${want}, it printed ${JSON.stringify(got.slice(0, 200))}); the previous bundle is back in place`);
    }
    return { version: want };
  } finally {
    fs.rmSync(bundles.distDir, { recursive: true, force: true });
  }
}

/**
 * The idle watchdog exactly as a host stores it, taken from the provisioning
 * script that writes it. The threshold lives in `/etc/cast-idle-minutes`, not
 * in the script, so every rendering produces the same bytes, and the trailing
 * newline is the one the heredoc adds. Comparing a host's copy against this is
 * how to tell whether its watchdog is this build's.
 */
export function idleWatchdogScript(): string {
  const body = baseProvisionScript(20).split("<<'IDLE'\n")[1]?.split("\nIDLE")[0];
  if (!body) throw new Error("the provisioning script no longer writes an idle watchdog heredoc");
  return `${body}\n`;
}

/**
 * Whether the host's idle watchdog is the one this build installs, or null
 * when it cannot be read. A bundle update does not touch it: provisioning
 * writes it, so it stays at whatever version the host was last provisioned
 * with, which the caller should say out loud rather than let a reader assume.
 */
export function hostIdleWatchdogCurrent(host: RemoteHost): boolean | null {
  const want = createHash("sha256").update(idleWatchdogScript()).digest("hex");
  try {
    return remoteExec(host, "sha256sum /usr/local/bin/cast-idle-check", 30_000).trim().split(/\s+/)[0] === want;
  } catch {
    return null;
  }
}

/** The exit the rewrite reserves for a host missing what the new watchdog reads. */
const WATCHDOG_REWRITE_MISSING_EXIT = 5;

/**
 * Bring a host's idle watchdog to this build's without a full provision, or
 * say why not. Only the watchdog file changes: the threshold
 * (/etc/cast-idle-minutes) and the probe it runs exist on a host provisioned
 * at version 3 or later (cloud/browserLink.ts decides who qualifies), and the
 * caller records the version. Asynchronous because the daemon calls it.
 */
export async function rewriteHostIdleWatchdog(host: RemoteHost, timeoutMs = 60_000): Promise<{ version: number } | { failed: string }> {
  const script = idleWatchdogScript();
  const want = createHash("sha256").update(script).digest("hex");
  const cmd =
    `[ -f /etc/cast-idle-minutes ] && [ -f /usr/local/lib/codecast/idle-probe.py ] && [ -x /usr/local/bin/cast-idle-check ] || exit ${WATCHDOG_REWRITE_MISSING_EXIT}; ` +
    `t=$(mktemp) && cat > "$t" && sudo -n install -m 755 "$t" /usr/local/bin/cast-idle-check; r=$?; rm -f "$t"; [ $r = 0 ] || exit $r; ` +
    "sha256sum /usr/local/bin/cast-idle-check";
  try {
    const got = (await remoteExecAsync(host, cmd, { input: script, timeoutMs })).split(/\s+/)[0];
    return got === want ? { version: IDLE_WATCHDOG_VERSION } : { failed: "the rewritten watchdog does not match this build's" };
  } catch (err) {
    if ((err as { code?: number }).code === WATCHDOG_REWRITE_MISSING_EXIT) return { failed: "the host lacks the watchdog's threshold file or probe" };
    return { failed: err instanceof Error ? err.message : String(err) };
  }
}

/** Pids of tmux servers inside the daemon's control group, one per line. */
export const DAEMON_CGROUP_TMUX_SCRIPT =
  "cat /sys/fs/cgroup/system.slice/codecast-daemon.service/cgroup.procs 2>/dev/null | " +
  "while read p; do case \"$(cat /proc/$p/comm 2>/dev/null)\" in tmux*) echo $p;; esac; done";

/**
 * The drop-in that keeps sessions through a daemon restart. With systemd's
 * default KillMode=control-group a stop kills everything in the daemon's
 * control group, and a tmux server the daemon started lives there with every
 * agent session on the box, so no host daemon could be updated without taking
 * its sessions down. KillMode=process stops the daemon alone; the next one
 * re-adopts the panes it finds. The unit carries it from provisioning, and a
 * daemon brings its own older unit up to it at start (systemdDaemonUnit.ts);
 * this does so before a restart from another machine. The same step keeps
 * needrestart away from the daemon (needrestartException.ts). The output's last
 * line is the KillMode.
 */
export const DAEMON_KEEP_SESSIONS_SCRIPT =
  `${needrestartExceptionScript()}\n` +
  "sudo install -d /etc/systemd/system/codecast-daemon.service.d && " +
  `printf '${KEEP_SESSIONS_CONF.replaceAll("\n", "\\n")}' | sudo tee /etc/systemd/system/codecast-daemon.service.d/${KEEP_SESSIONS_FILE} >/dev/null && ` +
  "sudo systemctl daemon-reload && systemctl show -p KillMode --value codecast-daemon.service";

/**
 * Restart the host's daemon onto the bundle `installLinuxCast` just proved.
 * Sessions survive it (DAEMON_KEEP_SESSIONS_SCRIPT). Should the unit refuse
 * KillMode=process, a tmux server in the daemon's control group would die with
 * it, so then the restart refuses unless forced.
 */
export function restartHostDaemon(host: RemoteHost, opts: { force?: boolean; log?: (message: string) => void } = {}): { pid: string } {
  const kept = remoteExec(host, DAEMON_KEEP_SESSIONS_SCRIPT, 60_000);
  const off = needrestartExceptionOff(kept);
  if (off) opts.log?.(`needrestart: ${off}`);
  const killMode = kept.trim().split("\n").at(-1);
  const tmux = killMode === "process" ? [] : remoteExec(host, DAEMON_CGROUP_TMUX_SCRIPT, 30_000).split(/\s+/).filter(Boolean);
  if (tmux.length && !opts.force) {
    throw new Error(
      `the daemon's control group holds tmux server ${tmux.join(", ")}, so restarting it would kill every session in that server. ` +
        "The new bundle is installed and the running daemon is untouched; restart when those sessions can stop, or pass --force.",
    );
  }
  const out = remoteExec(
    host,
    "sudo systemctl restart codecast-daemon.service && sleep 5 && systemctl is-active codecast-daemon.service && " +
      "systemctl show -p MainPID --value codecast-daemon.service",
    90_000,
  ).split("\n").map((l) => l.trim()).filter(Boolean);
  if (out[0] !== "active") throw new Error(`the daemon did not come back after the restart: ${out.join(" ")}`);
  return { pid: out[1] ?? "?" };
}

/** The seams `pushCodecastConfig` reaches the world through, injectable for tests. */
export interface PushCodecastConfigDeps {
  /** This machine's parsed config.json. */
  localConfig: () => Record<string, any>;
  /** The host's own codecast device id, read over SSH (its machine key exists once cast is installed). */
  hostDeviceId: (host: RemoteHost) => string | undefined;
  /** Mint a token bound to the host's device, authenticated by this machine's own credential. */
  mintForHost: (deviceId: string, label: string) => Promise<string>;
  /** The accounts this machine keeps for one job, by email. */
  accountMarks: () => Record<string, string>;
  /** Write those marks on the host. */
  shipMarks: (host: RemoteHost, marks: Record<string, string>) => void;
  /** Write the config file on the host. */
  ship: (host: RemoteHost, remoteCfg: Record<string, unknown>) => void;
}

/** Write one private JSON file under the host's ~/.codecast, over stdin. */
function writeHostJson(host: RemoteHost, name: string, value: unknown): void {
  execFileSync(
    "ssh",
    [...sshIdentity(host), "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new",
     "-o", "BatchMode=yes", sshDestination(host),
     `umask 077; mkdir -p ~/.codecast; cat > ~/.codecast/${name}`],
    { input: JSON.stringify(value, null, 2), timeout: 30_000 },
  );
}

const defaultPushDeps: PushCodecastConfigDeps = {
  localConfig: () => JSON.parse(fs.readFileSync(path.join(defaultConfigDir(), "config.json"), "utf-8")),
  hostDeviceId: (host) => readHostDeviceId(host),
  mintForHost: (deviceId, label) => mintTokenForDevice(deviceId, label),
  accountMarks: reservationsByAccount,
  shipMarks: (host, marks) => writeHostJson(host, ACCOUNT_MARKS_FILE, marks),
  ship: (host, remoteCfg) => writeHostJson(host, "config.json", remoteCfg),
};

/**
 * The box's codecast identity: the same account as this machine. The file is
 * written 0600 over ssh stdin so the secret never sits in argv or a local
 * temp file.
 *
 * Which secret goes in depends on this machine's token. An unbound token is
 * copied DECRYPTED, exactly as always: `enc:` tokens are sealed to this
 * machine's hardware key and would be unreadable there. A token the server
 * bound to this machine cannot be copied (the box would present its own
 * device id and be refused), so the box gets a token of its own: this
 * machine's credential mints one bound to the box's device, named after the
 * host so it is visible and revocable in the token list. It ships with the
 * device it was minted for, so the host reads it as bound to itself.
 *
 * The accounts this machine keeps for one job go first: once the config is
 * there the box can sign in and draw the pooled accounts, and one it did not
 * know was reserved would take any session.
 */
export async function pushCodecastConfig(host: RemoteHost, overrides: Partial<PushCodecastConfigDeps> = {}, settings: { auto_update?: boolean } = {}): Promise<void> {
  const deps = { ...defaultPushDeps, ...overrides };
  const cfg = deps.localConfig();
  const secret = typeof cfg.auth_token === "string" ? secretFromStored(cfg.auth_token) : cfg.auth_token;
  let token = secret;
  if (typeof secret === "string" && isDeviceBoundToken(secret)) {
    const hostDevice = deps.hostDeviceId(host);
    if (!hostDevice) {
      throw new Error(
        "This machine's Codecast token is bound to this machine, and the host did not report a device id to mint one for. " +
          `Sign the host in on its own: ssh ${host.user}@${host.address} cast auth`,
      );
    }
    token = presentToken(await deps.mintForHost(hostDevice, `${host.user}@${host.address}`), hostDevice);
  }
  const remoteCfg = {
    user_id: cfg.user_id,
    auth_token: token,
    convex_url: cfg.convex_url,
    web_url: cfg.web_url,
    team_id: cfg.team_id,
    sync_mode: cfg.sync_mode ?? "all",
    created_at: cfg.created_at,
    updated_at: new Date().toISOString(),
    ...settings,
  };
  deps.shipMarks(host, deps.accountMarks());
  deps.ship(host, remoteCfg);
}

export interface ProvisionReport {
  chrome: string;
  cast: string;
  claude: string;
  services: string;
  device: string;
  /** What the home mirror (instruction files + agent config) did. */
  mirror: string;
  /** The host's git device key, or why there is none. */
  git: string;
  /** The agent CLIs on the box, one `<bin>=<version|missing>` per client, plus node. */
  agents: string;
  /** What the host tools check found (`N ok, M installed, K missing, U unsupported`). */
  tools: string;
}

/**
 * The whole provisioning, end to end, against a host that ensureUp already
 * made reachable. Safe to re-run; every step is idempotent.
 */
export async function provisionLinuxHost(
  host: RemoteHost,
  opts: {
    idleStopMinutes: number; skipDaemon?: boolean; gitIdentity?: string;
    /** A host several people share (sharedHost.ts): no laptop logins go there and every daemon is a peer. */
    shared?: boolean;
    /** Called once the base stack (packages, idle watchdog) is on the host, whatever a later step does. */
    onBaseInstalled?: () => void;
  },
  onProgress: (m: string) => void = () => {},
): Promise<ProvisionReport> {
  if (host.user !== "ubuntu") throw new Error("Linux provisioning requires an Ubuntu image and the ubuntu SSH user");
  onProgress("base stack: packages, display, stream, idle watchdog…");
  const base = runScript(host, baseProvisionScript(opts.idleStopMinutes), 600_000);
  if (!base.includes("PROVISION-BASE-OK")) throw new Error(`base provisioning did not complete:\n${base.slice(-800)}`);
  opts.onBaseInstalled?.();
  // Before any credential step: from here on the host itself refuses every laptop's pushes.
  if (opts.shared && !runScript(host, sharedHostMarkScript(), 60_000).includes("SHARED-MARK-OK")) throw new Error("could not mark the host shared");

  // A held machine hands its hold on (hosts/recordsHold.ts): an image's own daemon stays off meanwhile.
  const hold = startHostHold("linux", (script) => runScript(host, script, 120_000));
  const { agents, mirror, git, tools } = await provisionHostCast(host, { ...opts, hold }, onProgress);

  // After the config push and the home mirror, which both write files this sets, and before the daemon can take a session.
  if (hold) {
    onProgress("keeping every record there, as here: setting it and reading it back…");
    hold.beforeDaemon();
  }

  let device = "daemon skipped";
  if (!opts.skipDaemon) {
    onProgress("starting the daemon service…");
    const unit = runScript(host, daemonUnitScript({ shared: opts.shared }), 60_000);
    if (!unit.includes("DAEMON-UNIT-OK")) throw new Error(`daemon unit install failed:\n${unit.slice(-400)}`);
    const off = needrestartExceptionOff(unit);
    if (off) onProgress(`  needrestart: ${off}`);
    device = remoteExec(host, "systemctl is-active codecast-daemon.service", 20_000);
  }

  if (opts.shared) {
    onProgress("shared host: per-user daemon units, no links into homes, claude first-run answered…");
    const shared = runScript(host, sharedHostSetupScript(), 180_000);
    if (!shared.includes("SHARED-HOST-OK")) throw new Error(`shared host setup did not complete:\n${shared.slice(-400)}`);
    const off = portBlocksOff(shared);
    if (off) onProgress(`  ${off}`);
  }

  const services = remoteExec(
    host,
    "for s in cast-display cast-stream cast-vnc cast-novnc codecast-daemon; do printf '%s=%s ' $s $(systemctl is-active $s.service 2>/dev/null); done; printf 'idle-timer=%s' $(systemctl is-active cast-idle.timer)",
    20_000,
  );
  // novnc is the reason apt's node stays: say so when its service is not up.
  if (!/\bcast-novnc=active\b/.test(services)) onProgress(`  (cast-novnc is not active: ${services.trim()} — the machine-level VNC view will not work until it is)`);

  return {
    chrome: remoteExec(host, "google-chrome --version 2>/dev/null || echo \"none ($(dpkg --print-architecture): no host browser)\"", 20_000),
    ...hostCastVersions(host),
    services,
    device,
    mirror,
    git,
    agents,
    tools,
  };
}

export async function provisionHostCast(
  host: RemoteHost,
  opts: { gitIdentity?: string; /** Set when the host must keep its records. */ hold?: HostHold | null },
  onProgress: (m: string) => void,
): Promise<Pick<ProvisionReport, "agents" | "mirror" | "git" | "tools">> {
  onProgress("installing bun runtime…");
  remoteExec(
    host,
    "command -v ~/.bun/bin/bun >/dev/null 2>&1 || " +
      "(sudo apt-get install -y -qq unzip >/dev/null 2>&1; curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1); " +
      // On PATH for every shell, not just a login shell: `cast ws acquire`
      // over SSH runs the manifest's `bun install` from a non-login shell,
      // where ~/.bun/bin is not on PATH and the install exits 127.
      "sudo ln -sf ~/.bun/bin/bun /usr/local/bin/bun; " +
      "~/.bun/bin/bun --version",
    300_000,
  );

  installLinuxCast(host, onProgress);
  // Before Claude first runs there (the dialog below), since its start deletes old session records.
  opts.hold?.beforeConfig();

  // The agent CLIs at the laptop's versions when missing (claude, codex,
  // gemini, grok) and a user-local Node ≥ 20 that shadows apt's node 18 via
  // /usr/local/bin (browser/provisionAgents.ts).
  onProgress("installing agent CLIs (claude, codex, gemini, grok) + node…");
  const agentsOut = runScript(host, agentCliInstallScript(readInstalledClientVersions(), { upgradeCodex: true }), 900_000);
  if (!agentsOut.includes("AGENT-CLIS-OK")) throw new Error(`agent CLI install did not complete:\n${agentsOut.slice(-800)}`);
  const agents = parseAgentCliReport(agentsOut);
  onProgress(`  ${agents}`);

  // On a shared host this user is its admin (the marker says so), whose home
  // only they can read: their logins go there as on a private host.
  onProgress("pushing codecast identity + claude credential…");
  await pushCodecastConfig(host, {}, opts.hold ? HELD_CONFIG : {});
  const cred = copyCredentialToRemote(await withReservation(host));
  if (!cred.pushed) onProgress(`  (claude credential not pushed: ${cred.reason} — sessions there will need a healthy local login)`);

  onProgress("agent logins + host tools + host git setup + mirroring instruction files and agent config…");
  const { readyHostHome, remoteRepoPath } = await import("../cloud/prepare.js");
  const localGitRoot = cwdGitRoot();
  const homeReport = await readyHostHome(host, {
    onProgress: (m) => onProgress(`  ${m}`),
    force: true,
    localGitRoot,
    repoPath: localGitRoot ? remoteRepoPath(host, localGitRoot) : undefined,
    gitIdentity: opts.gitIdentity,
    pushLogins: true,
  });
  const mirror = homeReport.mirror;
  const git = homeReport.git?.pubkey ?? "no key (host git setup did not run)";
  const tools = homeReport.tools ? summarizeHostTools(homeReport.tools) : "not checked";

  // Accept claude's bypass-permissions dialog ONCE, so a moved session's
  // resume never parks on it. The acceptance is not a config flag any more
  // (verified on 2.1.246: the documented ~/.claude.json flag was set and the
  // dialog appeared anyway; after one interactive accept it never returns) —
  // so the only reliable pre-acceptance IS an interactive one, scripted:
  // launch claude in tmux, wait for the dialog, choose "Yes, I accept", quit.
  if (cred.pushed) {
    onProgress("pre-accepting claude's bypass-permissions dialog…");
    ensureRemoteClaudeReady(host, `${host.homeDir ?? `/home/${host.user}`}/work`);
    const accept = remoteExec(
      host,
      `mkdir -p ~/work && tmux kill-session -t cast-accept 2>/dev/null; tmux new -d -s cast-accept &&
       tmux send-keys -t cast-accept 'cd ~/work && env -u CLAUDECODE claude --permission-mode bypassPermissions' Enter
       outcome=timeout
       for i in $(seq 1 30); do
         pane=$(tmux capture-pane -p -t cast-accept 2>/dev/null)
         if echo "$pane" | grep -q "bypass permissions on"; then outcome=ready; break; fi
         if echo "$pane" | grep -q "Yes, I accept"; then
           sleep 1; tmux send-keys -t cast-accept Down; sleep 1; tmux send-keys -t cast-accept Enter
         fi
         sleep 2
       done
       tmux kill-session -t cast-accept 2>/dev/null
       echo "accept=$outcome"`,
      120_000,
    );
    if (!accept.includes("accept=ready")) {
      onProgress("  (could not confirm the acceptance — the first moved session may need one manual Enter)");
    }
  }
  return { agents, mirror, git, tools };
}

export function hostCastVersions(host: RemoteHost): Pick<ProvisionReport, "cast" | "claude"> {
  return {
    cast: remoteExec(host, "cast --version 2>/dev/null || /usr/local/bin/cast --version", 60_000),
    claude: remoteExec(host, "claude --version", 60_000),
  };
}

export interface AddUserReport {
  /** How many ssh keys the user got from GitHub, or "unchanged". */
  keys: string;
  /** The agent CLIs the user now has, one `<bin>=<version|missing>` each, plus node. */
  agents: string;
  /** `path=<state> daemon=<state>` of the user's units. */
  units: string;
  /** What the person runs on the host to finish. */
  steps: string[];
}

/**
 * Add a person to a shared host (sharedHost.ts): their Linux user and GitHub
 * ssh keys, their own bun, cast, agent CLIs and node, Claude's first-run
 * screens answered, and their daemon armed to start once they sign in.
 * Idempotent; re-running refreshes keys and tools. Their logins are theirs to
 * make on the host (the returned steps); nothing of this laptop's goes there.
 */
export function addUserToHost(
  host: RemoteHost,
  user: string,
  opts: { github?: string; address: string },
  onProgress: (m: string) => void = () => {},
): AddUserReport {
  if (host.user !== "ubuntu") throw new Error("Linux provisioning requires an Ubuntu image and the ubuntu SSH user");
  if (!isLinuxUserName(user)) throw new Error(`not a Linux user name: ${user} (lowercase letters, digits, - and _)`);
  if (user === host.user) throw new Error(`${user} is the host's own login; it was set up by provisioning`);
  onProgress(`creating ${user}${opts.github ? ` with github.com/${opts.github}'s ssh keys` : ""}…`);
  const root = runScript(host, addUserRootScript(user, opts.github), 120_000);
  if (!root.includes("ADD-USER-ROOT-OK")) throw new Error(`adding ${user} did not complete:\n${root.slice(-400)}`);
  onProgress(`installing ${user}'s own bun, cast, agent CLIs and node (a few minutes)…`);
  const self = runScript(host, addUserSelfScript(readInstalledClientVersions()), 1_200_000, `sudo -u ${user} -H bash -s`);
  if (!self.includes("ADD-USER-SELF-OK")) throw new Error(`${user}'s tools did not finish installing:\n${self.slice(-800)}`);
  const units = runScript(host, enableUserDaemonScript(user), 60_000).trim();
  if (!units.includes("path=active")) throw new Error(`${user}'s daemon could not be armed: ${units.slice(-300)}`);
  return {
    keys: root.match(/^keys=(.*)$/m)?.[1] ?? "unchanged",
    agents: parseAgentCliReport(self),
    units,
    steps: teammateSteps(user, opts.address),
  };
}

/** Run a multi-line script on the box via `bash -s` over stdin (or `command`, e.g. as another user). */
export function runScript(host: RemoteHost, script: string, timeoutMs: number, command = "bash -s"): string {
  try {
    return execFileSync(
      "ssh",
      [...sshIdentity(host), "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new",
       "-o", "BatchMode=yes", sshDestination(host), command],
      { input: script, encoding: "utf-8", timeout: timeoutMs, stdio: ["pipe", "pipe", "pipe"] },
    );
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    throw new Error(
      `remote script failed: ${String(e.stderr ?? "").trim().split("\n").slice(-3).join(" | ") || e.message}` +
        (e.stdout ? `\n  last output: ${String(e.stdout).trim().split("\n").slice(-3).join(" | ")}` : ""),
    );
  }
}
