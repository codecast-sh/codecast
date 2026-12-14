// Which backend runs a Claude session, and why the SDK one is refused when it
// is. A start can ask for one (`backend` on start_session), else
// CODECAST_CLAUDE_BACKEND on the daemon, else config `claude_backend` (the
// person's Settings choice, mirrored by the heartbeat), else
// DEFAULT_CLAUDE_BACKEND. That default is tmux only where tmux is installed:
// on a machine without it a tmux start can only fail ("tmux is not
// installed"), so a start nobody chose a backend for runs on the SDK backend,
// which needs no tmux. A backend someone chose is kept either way.

import * as fs from "node:fs";
import { execFileAsync } from "../proc.js";
import { hasTmux } from "../tmux.js";
import { asClaudeBackend, DEFAULT_CLAUDE_BACKEND, type ClaudeBackend } from "@codecast/shared/contracts";
import { MINIMUM_CLAUDE_VERSION, versionAtLeast } from "./session.js";

export type { ClaudeBackend };

export function chooseClaudeBackend(
  requested: unknown,
  env: Record<string, string | undefined>,
  configured: unknown,
  machine: { hasTmux?: boolean } = {},
): ClaudeBackend {
  const chosen = asClaudeBackend(requested) ?? asClaudeBackend(env.CODECAST_CLAUDE_BACKEND) ?? asClaudeBackend(configured);
  if (chosen) return chosen;
  if (!(machine.hasTmux ?? hasTmux())) return "sdk";
  return DEFAULT_CLAUDE_BACKEND;
}

const versions = new Map<string, { mtimeMs: number; version: string | null }>();

/** `claude --version` for a binary, cached until the file changes. */
export async function claudeVersion(binary: string, run: (bin: string) => Promise<string> = async (bin) => (await execFileAsync(bin, ["--version"], { encoding: "utf8", timeout: 30_000 })).stdout): Promise<string | null> {
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(binary).mtimeMs; } catch {}
  const cached = versions.get(binary);
  if (cached && cached.mtimeMs === mtimeMs) return cached.version;
  let version: string | null = null;
  try {
    version = /\d+\.\d+\.\d+/.exec(await run(binary))?.[0] ?? null;
  } catch {}
  // A read that failed (a timeout on a loaded machine) is asked again next time, never remembered.
  if (version) versions.set(binary, { mtimeMs, version });
  return version;
}

/** Why this binary cannot run the SDK backend, or null when it can. The host checks again against the init message. */
export async function sdkBackendRefusal(binary: string, run?: (bin: string) => Promise<string>): Promise<string | null> {
  const version = await claudeVersion(binary, run);
  if (!version) return `could not read the version of ${binary}`;
  if (!versionAtLeast(version, MINIMUM_CLAUDE_VERSION)) return `Claude Code ${version} is older than ${MINIMUM_CLAUDE_VERSION}`;
  return null;
}
