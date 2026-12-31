/**
 * Codex's own background server (0.180 on): the app server every Codex terminal on the machine connects to, and its
 * updater. The first terminal opened starts them, so they sit under that pane's agent in groups of their own, while
 * every other terminal's session runs through them. Closing the pane that started them must leave them running: on
 * 2026-12-25 one idle pane's reap took the server, and three other sessions stopped on "Couldn't reconnect to the app
 * server". The app server the daemon runs for itself (`codex app-server`, over stdio) is not one.
 */
export function isSharedCodexServer(command: string): boolean {
  return /^\S*\bcodex(?:\.exe)? app-server (?:daemon pid-update-loop\b|(?:\S+ )*--managed-daemon\b)/.test(command.trim());
}

/** Launches Codex without the shared server. Every Codex that has the server has the flag. */
export const NO_SHARED_SERVER_FLAG = "--no-daemon";

/**
 * Codex's answer when it will not open a session because it is still in use, though its transcript is fine.
 * "closing": the shared server is unloading it. That can last forever: on 2026-12-29 a session that had shut down
 * cleanly answered this for over an hour, and only a launch outside the server can open it. "writer": another Codex
 * has the transcript open.
 */
export function codexSessionBusy(pane: string): "closing" | "writer" | null {
  if (/thread\/resume failed: thread \S+ is closing\b/.test(pane)) return "closing";
  return /already has an active writer/.test(pane) ? "writer" : null;
}

/** Sessions the shared server would not open, resumed outside it for as long as this daemon runs. */
export const resumedOutsideSharedServer = new Set<string>();
