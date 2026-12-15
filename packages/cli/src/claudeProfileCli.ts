// The foreground half of a profile launch: `cast resume` and `cast fork
// --resume` run claude under the session's provider profile, as the daemon
// does, or not at all. Loaded on demand by index.ts.

import { claudeProfileLaunchFor, claudeProfileModelFlag, ClaudeProfileLookupError, ClaudeProfileUnavailableError, type ClaudeProfileServer } from "./claudeProfileLaunch.js";
import type { Config } from "./config/types.js";
import { readLocalConversationMap } from "./localConversationMap.js";
import { SyncService } from "./syncService.js";

export type ForegroundClaudeProfile = {
  projectsDir: string;
  /** Put directly in front of `claude` on the shell line. */
  prefix: string;
  /** The --model fragment of this resume, given its transcript and flags. */
  modelFlag: (jsonlPath: string, extraFlags: string) => string;
};

/** The profile this session's claude runs under, or null. The conversation is
 *  the one named, else the one this machine mapped the session to. A profile
 *  that is not on this machine ends the command: the default account is never
 *  a substitute. */
export async function foregroundClaudeProfile(
  config: Config | null,
  sessionId: string,
  conversationId: string | undefined = readLocalConversationMap()[sessionId],
  server: ClaudeProfileServer = config?.convex_url && config.auth_token
    ? new SyncService({ convexUrl: config.convex_url, authToken: config.auth_token, userId: config.user_id })
    : null,
): Promise<ForegroundClaudeProfile | null> {
  try {
    const launch = await claudeProfileLaunchFor(server, conversationId);
    return launch && {
      projectsDir: launch.projectsDir,
      prefix: launch.prefix,
      modelFlag: (jsonlPath, extraFlags) => claudeProfileModelFlag(jsonlPath, launch.model, extraFlags),
    };
  } catch (err) {
    if (!(err instanceof ClaudeProfileUnavailableError || err instanceof ClaudeProfileLookupError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}
