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
