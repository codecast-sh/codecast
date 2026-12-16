import { redactClaudeProfileDirs } from "./claudeConfigDirs.js";

/** Report a command's outcome to the server (a later report replaces an earlier one).
 *  Both texts can print a provider profile's dir, which never leaves this machine. */
export async function postCommandResult(siteUrl: string, apiToken: string, commandId: string, result?: string, error?: string): Promise<void> {
  await fetch(`${siteUrl}/cli/command-result`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: apiToken, command_id: commandId, result: result && redactClaudeProfileDirs(result), error: error && redactClaudeProfileDirs(error) }),
  });
}
