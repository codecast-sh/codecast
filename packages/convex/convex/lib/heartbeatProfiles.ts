import type { ActionCtx } from "../_generated/server";
import { api } from "../_generated/api";

/** The provider profile reports a heartbeat carries, and its report on logins (loginReports.ts), each recorded in its own
 *  call so a bad one never fails the beat or the other report. The log names
 *  no error: its text can quote the report. */
export async function recordProfileReports(
  ctx: ActionCtx,
  beat: { api_token: string; device_id: unknown; claude_profiles?: unknown; codex_profiles?: unknown; opencode_profiles?: unknown; login_report?: unknown },
): Promise<void> {
  const { api_token, device_id } = beat;
  if (typeof device_id !== "string") return;
  const reports = [
    ["claude profiles", beat.claude_profiles, api.harnessChanges.reportClaudeProfiles],
    ["codex profiles", beat.codex_profiles, api.harnessChanges.reportCodexProfiles],
    ["opencode profiles", beat.opencode_profiles, api.harnessChanges.reportOpencodeProfiles],
    ["logins", beat.login_report, api.loginReports.reportLogins],
  ] as const;
  for (const [what, report, mutation] of reports) {
    if (!report) continue;
    try {
      await ctx.runMutation(mutation, { api_token, device_id, report: report as any });
    } catch {
      console.warn(`[heartbeat] ${what} from ${device_id.slice(0, 8)} not recorded`);
    }
  }
}

/** The restart queue arrives beside the account inventory, because a server
 *  that does not know the field rejects a heartbeat carrying it inside. A
 *  malformed or empty queue is ignored so presence still updates. */
export function withRestartQueue<T extends object>(accounts: T | undefined, waiting: unknown): T | undefined {
  const valid = Array.isArray(waiting) && waiting.length > 0 && waiting.every((id) => typeof id === "string");
  return accounts && valid ? { ...accounts, waiting_for_restart: waiting } : accounts;
}
