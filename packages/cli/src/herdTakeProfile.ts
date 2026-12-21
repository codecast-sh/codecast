// The part of a herd take that settles the session's claude profile before
// anything is torn down, as a resume does (daemon.ts case "resume_session").

import { claudeProfileProblem, type ClaudeProfileServer } from "./claudeProfileLaunch.js";

/**
 * Refuses a take whose profile cannot launch: it throws the reason when the
 * profile is not on this machine, and lets ClaudeProfileLookupError through
 * when the server cannot say. The take runs this before it kills the tmux
 * copy, so a refusal leaves the copy running. It starts nothing and writes no
 * launch state (no env file, hooks or watcher). It can still note the server's
 * answer in the machine's profile memo, and report an unavailable profile on
 * the session, as every profile lookup does.
 */
export async function refuseUnlaunchableProfile(server: ClaudeProfileServer, conversationId: string | undefined): Promise<void> {
  const problem = await claudeProfileProblem(server, conversationId);
  if (problem) throw new Error(problem);
}
