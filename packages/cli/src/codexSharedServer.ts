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

/** Codex's screen for a session another Codex holds (0.180): its transcript, and keys to retry or fork in place of a composer. */
export function codexOpenElsewhere(pane: string): boolean {
  const end = pane.trimEnd().split("\n").filter((line) => line.trim()).slice(-4).join("\n");
  return /This conversation is open in another app/.test(end) && /\br retry\s+f fork\b/.test(end);
}
