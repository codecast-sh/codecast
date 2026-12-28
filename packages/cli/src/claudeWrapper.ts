import { randomUUID } from "crypto";
import { spawn } from "./proc.js";
import * as fs from "fs";
import * as path from "path";
import { ConvexHttpClient } from "convex/browser";
import { hasTmux, tmuxExecSync } from "./tmux.js";
import { routeTmuxArgs } from "./tmuxRoute.js";
import { agentLaunchLine } from "./tmuxPaste.js";
import type { Config } from "./config/types.js";
import { readAuthConfig } from "./config/readAuthConfig.js";
import { resolveClaudeInstall, stableClaudeBinary } from "./stableClaudeBinary.js";
import { defaultConfigDir } from "./config/configDir.js";
import { manageClaudeSession, wrapClaudeArgs } from "./claudeWrapperSession.js";

const CONFIG_DIR = defaultConfigDir();
const CONVEX_URL = process.env.CONVEX_URL || "https://convex.codecast.sh";

// `Config` (the ~/.codecast/config.json shape) is unified in ./config/types.ts —
// the faithful union of every field the daemon, the CLI, and this wrapper read/write
// into the same file. Imported above. This wrapper only reads the auth fields.

function readConfig(): Config | null {
  try {
    return readAuthConfig(CONFIG_DIR, {
      onUnreadable: () => log(`auth token unreadable on this machine — run 'cast auth' to re-encrypt`),
    });
  } catch {
    return null;
  }
}

const LOG_FILE = path.join(CONFIG_DIR, "claude-wrapper.log");

function log(message: string): void {
  const timestamp = new Date().toISOString();
  const line = `[codecast-claude ${timestamp}] ${message}\n`;
  fs.appendFileSync(LOG_FILE, line);
}

export async function runClaudeWrapper(givenArgs: string[]): Promise<void> {
  const config = readConfig();
  if (!config?.auth_token) {
    console.error("Error: Not authenticated. Run 'cast auth' first.");
    process.exit(1);
  }

  const claudePath = findClaudeBinary();
  if (!claudePath) {
    console.error("Error: Could not find 'claude' binary in PATH");
    process.exit(1);
  }

  log(`Starting managed Claude session`);
  log(`Claude binary: ${claudePath}`);
  const { args, sessionId } = wrapClaudeArgs(givenArgs);
  log(`Session ID: ${sessionId ?? "left to claude"}`);

  const client = new ConvexHttpClient(config.convex_url || CONVEX_URL);
  const manage = async (tmuxSession?: string) =>
    sessionId ? await manageClaudeSession({ client, sessionId, apiToken: config.auth_token!, tmuxSession, log }) : null;

  // Outside tmux, run claude in a tmux session of its own, so the daemon can type messages into it.
  if (!process.env.TMUX_PANE && process.stdin.isTTY && hasTmux()) {
    const tmuxSessionName = `codecast-${(sessionId ?? randomUUID()).slice(0, 8)}`;
    log(`Not in tmux, creating session: ${tmuxSessionName}`);
    try {
      tmuxExecSync(["new-session", "-d", "-s", tmuxSessionName, "-n", "claude", "-x", "200", "-y", "50"]);
      const quoted = [claudePath, ...args].map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
      const launchLine = sessionId ? `CODECAST_MANAGED_SESSION='${sessionId}' CODECAST_SESSION_ID='${sessionId}' ${quoted}` : quoted;
      tmuxExecSync(["send-keys", "-t", tmuxSessionName, agentLaunchLine(launchLine), "Enter"]);
      log(`Created tmux session and started Claude`);

      const attach = spawn("tmux", routeTmuxArgs(["attach-session", "-t", tmuxSessionName])[0], {
        stdio: "inherit",
      });
      attach.on("exit", (code) => {
        log(`Tmux attach exited with code ${code}`);
        try {
          tmuxExecSync(["kill-session", "-t", tmuxSessionName]);
        } catch {}
        process.exit(code ?? 0);
      });

      await manage(tmuxSessionName);
      return; // the attached terminal ends the process
    } catch (err) {
      log(`Failed to create tmux session: ${err}`);
      // Fall through to direct spawn
    }
  }

  // An id inherited from the session this was started in is not this claude's.
  const { CODECAST_MANAGED_SESSION: _managed, CODECAST_SESSION_ID: _session, ...env } = process.env;
  const claude = spawn(claudePath, args, {
    stdio: "inherit",
    env: sessionId ? { ...env, CODECAST_MANAGED_SESSION: sessionId, CODECAST_SESSION_ID: sessionId } : env,
  });

  process.on("SIGINT", () => {
    log("Received SIGINT, forwarding to Claude");
    claude.kill("SIGINT");
  });

  process.on("SIGTERM", () => {
    log("Received SIGTERM, forwarding to Claude");
    claude.kill("SIGTERM");
  });

  const managed = manage(currentTmuxSession());

  claude.on("exit", async (code, signal) => {
    log(`Claude exited with code ${code}, signal ${signal}`);
    await (await managed)?.stop(true);
    process.exit(code ?? 0);
  });

  claude.on("error", (err) => {
    console.error(`Failed to start Claude: ${err.message}`);
    process.exit(1);
  });
}

/** The tmux session this process runs in, if any. */
function currentTmuxSession(): string | undefined {
  if (!process.env.TMUX) return undefined;
  try {
    return tmuxExecSync(["display-message", "-p", "#{session_name}"], { timeout: 2000, encoding: "utf-8" }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Same binary the daemon launches: the fixed-path copy on macOS, else the install. */
function findClaudeBinary(): string | null {
  return stableClaudeBinary({ warn: (m) => log(m) }) ?? resolveClaudeInstall();
}
