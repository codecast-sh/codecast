// Injecting managed provider keys into a launched client, WITHOUT exposing them.
//
// A key on the launch command line (`env OPENROUTER_API_KEY=sk-… opencode`) would
// land in `ps aux` for every process on the box and flash in the tmux pane — a real
// leak, and inconsistent with keys never touching Convex in plaintext. Instead the
// daemon writes the keys to a mode-0600 file the user owns and the launch command
// SOURCES it: only the file PATH is on the command line, never the key. The file
// sits beside config.json (same trust boundary, same 0600 owner-only perms).
//
// Injection is gated to the clients that actually read provider env vars for their
// models (opencode, pi). Claude and Codex authenticate through their own
// subscription OAuth — setting ANTHROPIC_API_KEY on a Claude session could silently
// redirect it off the subscription onto the API key — so they are never injected.

import * as fs from "fs";
import * as path from "path";
import type { AgentClientId } from "@codecast/shared/contracts";
import { providerKeyEnv } from "@codecast/shared/contracts";
import { readProviderKeyStore } from "./providerKeyStore.js";
import { atomicWriteFile } from "./atomicWrite.js";

// Clients whose model auth comes from provider env vars, so a managed key helps.
// Claude/Codex use subscription OAuth and are deliberately excluded; cursor has its
// own auth. gemini could be added (it reads GEMINI_API_KEY) once verified.
const PROVIDER_KEY_CLIENTS: ReadonlySet<AgentClientId> = new Set<AgentClientId>(["opencode", "pi"]);

export function clientUsesProviderKeys(agentType: AgentClientId): boolean {
  return PROVIDER_KEY_CLIENTS.has(agentType);
}

const ENV_FILE_NAME = "agent-provider-env.sh";

function envFilePath(configDir: string): string {
  return path.join(configDir, ENV_FILE_NAME);
}

const quoted = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;

/** Serialize an env map to `export VAR='value'` lines, single-quoting values so a
 *  key with shell metacharacters can't break out (an embedded single quote becomes
 *  the standard `'\''`). Deterministic order for stable file content. */
export function renderProviderEnvFile(env: Record<string, string>): string {
  return Object.keys(env)
    .sort()
    .map((k) => `export ${k}=${quoted(env[k])}`)
    .join("\n") + "\n";
}

/** Write (or, when there are no keys, remove) the 0600 provider-env file from the
 *  on-device key store. Atomic (temp + rename) so a concurrent launch never reads a
 *  half-written file. Returns the file path when written, or null when nothing is
 *  managed (the default — clients then fall back to system auth). */
export function syncProviderKeyEnvFile(configDir: string): string | null {
  const env = providerKeyEnv(readProviderKeyStore(configDir));
  const file = envFilePath(configDir);
  if (Object.keys(env).length === 0) {
    try { fs.rmSync(file, { force: true }); } catch {}
    return null;
  }
  try {
    fs.mkdirSync(configDir, { recursive: true });
    atomicWriteFile(file, renderProviderEnvFile(env), { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

/** The shell prefix that sources the provider-env file for a client that reads
 *  provider keys, or "" when injection doesn't apply (wrong client, or no managed
 *  keys). Prepended to the launch command; sources into the shell so the client
 *  inherits the vars, with the file path — never a key — on the command line. The
 *  `2>/dev/null || true` keeps a missing/removed file a clean no-op. */
export function providerKeySourcePrefix(
  agentType: AgentClientId,
  configDir: string,
): string {
  if (!clientUsesProviderKeys(agentType)) return "";
  const file = syncProviderKeyEnvFile(configDir);
  if (!file) return "";
  return sourceFilePrefix(file);
}

/** The launch-line fragment that sources a 0600 env file: only the PATH is on
 *  the command line, and a missing file is a clean no-op. Shared by every
 *  secret-by-file injection (provider keys, per-account Claude tokens). */
export function sourceFilePrefix(file: string): string {
  return `. ${file} ${SOURCE_TOLERATED}`;
}

const SOURCE_TOLERATED = "2>/dev/null || true; ";

/** The same launch fragment for a pin that must hold: a credential file that cannot be read stops the script, where
 *  the tolerant form would carry on to whatever login the shell has (the keychain's), a choice about who pays that
 *  nobody made. */
export function requireSourced(prefix: string): string {
  return prefix.replace(/\. (\S+) 2>\/dev\/null \|\| true; /g, (_all, file: string) => `${launchOnlyIf('[ -r "$1" ]', file)}. ${file} || exit 1; `);
}

/** A launch fragment that ends the shell, before anything starts, unless `test` holds for its arguments ($1 and on). The
 *  test runs in `sh`, since a resume is typed into a pane whose shell may be one with other syntax. */
export function launchOnlyIf(test: string, ...args: string[]): string {
  const said = "codecast: the pinned account's launch credential is not in place, so the run did not start on another login";
  return `sh -c '${test} || { echo "$0" >&2; exit 1; }' ${[said, ...args].map(quoted).join(" ")} || exit 1; `;
}
