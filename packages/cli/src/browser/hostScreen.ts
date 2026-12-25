/**
 * The cloud host's shared screen: one Xvfb display that the host's Chrome
 * paints into and that the live view (RTSP/HLS) and machine VNC capture.
 * A leaf module, so the launch path can read it without the provisioning
 * graph (provisionLinux.ts installs the services that serve these).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { HOST_NOVNC_PORT } from "@codecast/shared/contracts";
import { isRemoteDevice } from "../remote/device.js";
import { SHARED_HOST_MARKER } from "../remote/sharedHostGuard.js";
import { isWSL } from "../windowsSupport.js";

/** The Xvfb display everything on the box shares. */
export const SCREEN_DISPLAY = ":99";
export const SCREEN_SIZE = { width: 1440, height: 900 };
/** Loopback ports on the box; reached from here through an SSH tunnel. */
export const RTSP_PORT = 8554;
export const HLS_PORT = 8888;
/** Machine-level VNC (x11vnc) and its browser client (noVNC via websockify). */
export const VNC_PORT = 5900;
export const NOVNC_PORT = HOST_NOVNC_PORT;

/** The X server's unix socket for a display: its existence means the server is up. */
export function xSocketPath(display: string): string {
  return `/tmp/.X11-unix/X${display.replace(/^:/, "").split(".")[0]}`;
}

export const SHARED_HOST_MARKER_PIN_KEY = Symbol.for("codecast.sharedHostMarkerTestPin");
let cachedSharedHostMarker: boolean | null = null;

export function setSharedHostMarkerForTests(marker: boolean | null): void {
  cachedSharedHostMarker = marker;
}

/** True when this machine carries `/etc/codecast/shared-host` (shared/team Linux box). */
export function hasSharedHostMarker(): boolean {
  if (cachedSharedHostMarker !== null) return cachedSharedHostMarker;
  const pin = (globalThis as Record<symbol, unknown>)[SHARED_HOST_MARKER_PIN_KEY];
  if (typeof pin === "boolean") return pin;
  try {
    cachedSharedHostMarker = fs.existsSync(SHARED_HOST_MARKER);
  } catch {
    cachedSharedHostMarker = false;
  }
  return cachedSharedHostMarker;
}

function listSockets(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((name) => {
      try { return fs.lstatSync(path.join(dir, name)).isSocket(); } catch { return false; }
    });
  } catch {
    return [];
  }
}

/**
 * True when a Linux desktop display server is live on this machine, even if
 * this process (for example, a systemd user daemon started before the desktop
 * session exported DISPLAY) did not inherit DISPLAY or WAYLAND_DISPLAY.
 *
 * Ignores `SCREEN_DISPLAY` (`:99` / `X99`), which is the headless Xvfb screen
 * provisioned on cloud hosts.
 */
export function hasLinuxDesktopDisplay(
  env: NodeJS.ProcessEnv = process.env,
  socketsIn: (dir: string) => string[] = listSockets,
  uid: number | null = typeof process.getuid === "function" ? process.getuid() : null,
  x11Dir = "/tmp/.X11-unix",
): boolean {
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return true;
  const xvfbName = `X${SCREEN_DISPLAY.replace(/^:/, "").split(".")[0]}`;
  if (socketsIn(x11Dir).some((name) => /^X\d+$/.test(name) && name !== xvfbName)) return true;
  const runtimeDir = env.XDG_RUNTIME_DIR || (uid !== null ? `/run/user/${uid}` : null);
  if (runtimeDir && socketsIn(runtimeDir).some((name) => /^wayland-\d+$/.test(name))) return true;
  return false;
}

/**
 * A Linux box nobody sits at: no X or Wayland display in this environment or
 * live on the machine (ignoring cloud Xvfb :99), excluding WSL (where cast
 * pairs with the person's Windows Chrome even when DISPLAY is unset). A server
 * sessions are started on directly (never marked remote) is one, and no
 * person's Chrome can be paired there, so its browser is its own.
 */
export function isScreenlessLinux(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  wsl?: boolean,
  desktopDisplay?: boolean,
): boolean {
  if (platform !== "linux" || env.DISPLAY || env.WAYLAND_DISPLAY) return false;
  const hasDesktop = desktopDisplay ?? (platform === process.platform ? hasLinuxDesktopDisplay(env) : false);
  if (hasDesktop) return false;
  const inWsl = wsl ?? (!!env.WSL_DISTRO_NAME || !!env.WSL_INTEROP || (platform === process.platform && isWSL()));
  return !inWsl;
}

/**
 * True when this machine is a headless/cloud browser host (no human sits at a
 * desktop Chrome here): a single-owner remote device (`isRemoteDevice()`), a
 * cloud environment (`CODECAST_CLOUD=1`), a shared/team Linux host
 * (`/etc/codecast/shared-host`), or a screenless Linux server.
 *
 * Kept distinct from `isRemoteDevice()`: shared/team Linux boxes intentionally
 * run peer daemons (`is_remote: false`) yet still have no human's Chrome, need
 * per-user bridge ports (avoiding 41729 collisions), and route to linked/peer
 * Mac Chrome or their own managed Chrome.
 */
export function isCloudBrowserHost(
  env: NodeJS.ProcessEnv = process.env,
  opts: { isRemote?: boolean; sharedMarker?: boolean; platform?: NodeJS.Platform; desktopDisplay?: boolean } = {},
): boolean {
  if (opts.isRemote ?? isRemoteDevice()) return true;
  if (env.CODECAST_CLOUD === "1") return true;
  const platform = opts.platform ?? process.platform;
  if (platform === "linux") {
    if (isScreenlessLinux(env, platform, undefined, opts.desktopDisplay)) return true;
    if (opts.sharedMarker ?? hasSharedHostMarker()) return true;
  }
  return false;
}

/**
 * Where a headed Chrome paints on Linux. Agents on a cloud host inherit the
 * daemon's environment, which has no DISPLAY, and a headed Chrome with no
 * display exits before CDP comes up. The box's own Xvfb is the screen the
 * live view and VNC show, so a launch without DISPLAY lands there; with no X
 * server at all the launch goes headless rather than dying.
 */
export function linuxDisplayPlan(
  env: NodeJS.ProcessEnv,
  headless: boolean,
  hasSocket: (path: string) => boolean = fs.existsSync,
): { display: string | null; headless: boolean } {
  if (headless) return { display: null, headless: true };
  if (env.DISPLAY || env.WAYLAND_DISPLAY) return { display: null, headless: false };
  if (hasSocket(xSocketPath(SCREEN_DISPLAY))) return { display: SCREEN_DISPLAY, headless: false };
  return { display: null, headless: true };
}
