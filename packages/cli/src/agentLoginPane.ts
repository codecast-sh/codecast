import { agentSpawnPath } from "./agentSpawnPath.js";
import { shellEscapeForSh } from "./supervision.js";

/** True once `claude auth login` has said it signed in. */
export function loginPaneSucceeded(pane: string): boolean {
  return /login successful/i.test(pane);
}

/** Keep the last meaningful line of the CLI error for the sign-in banner. */
export function summarizeLoginPaneTail(pane: string): string | null {
  const lines = pane
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0);
  // The CLI writes its error on the prompt's own line ("Paste code here if
  // prompted > Login failed: …"); the prompt alone says nothing.
  const tail = lines[lines.length - 1]?.replace(/^.*paste code here if prompted >\s*/i, "");
  if (!tail) return null;
  // A refused code: it was mistyped, already used, or expired (they last minutes).
  if (/login failed: request failed with status code 400/i.test(tail)) {
    return "Claude refused that code. Codes work once and expire within minutes; open the sign-in page again for a fresh one.";
  }
  return tail.slice(0, 160);
}

// A sign-in pane's command (`command` is shell text, its inputs already
// escaped; `env` is set for that process only). The pane inherits the
// daemon's launchd PATH (no ~/.local/bin, where the claude binary lives), so
// the command must carry a full PATH itself. The trailing sleep keeps a dead
// CLI's pane alive past the watcher's next 2s poll: an instantly-dying pane
// vanishes before the first capture and reduces the failure report to the
// generic fallback.
export function agentLoginPaneCommand(command: string, env: Record<string, string> = {}): string {
  const vars = Object.entries(env).map(([k, v]) => `${k}=${shellEscapeForSh(v)} `).join("");
  return `PATH=${shellEscapeForSh(agentSpawnPath())} ${vars}${command}; sleep 4`;
}

export function buildLoginFlowCommand(email: string | undefined, storeDir?: string, browserHook?: string): string {
  // A profile sign-in lands in that profile's own credential store, so the
  // machine's keychain login is untouched by it. The $BROWSER hook records the
  // sign-in URL instead of opening it (see writeBrowserHook).
  return agentLoginPaneCommand(`claude auth login --claudeai${email ? ` --email ${shellEscapeForSh(email)}` : ""}`, {
    ...(storeDir ? { CLAUDE_SECURESTORAGE_CONFIG_DIR: storeDir } : {}),
    ...(browserHook ? { BROWSER: browserHook } : {}),
  });
}

export function buildMintFlowCommand(hookPath: string): string {
  return agentLoginPaneCommand("claude setup-token", { BROWSER: hookPath });
}
