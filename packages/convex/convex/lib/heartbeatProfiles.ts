import type { ActionCtx } from "../_generated/server";
import { api } from "../_generated/api";

/** The provider profile reports a heartbeat carries, each recorded in its own
 *  call so a bad one never fails the beat or the other report. The log names
 *  no error: its text can quote the report. */
export async function recordProfileReports(
  ctx: ActionCtx,
  beat: { api_token: string; device_id: unknown; claude_profiles?: unknown; codex_profiles?: unknown; opencode_profiles?: unknown },
): Promise<void> {
  const { api_token, device_id } = beat;
  if (typeof device_id !== "string") return;
  const reports = [
    ["claude", beat.claude_profiles, api.harnessChanges.reportClaudeProfiles],
    ["codex", beat.codex_profiles, api.harnessChanges.reportCodexProfiles],
    ["opencode", beat.opencode_profiles, api.harnessChanges.reportOpencodeProfiles],
  ] as const;
  for (const [agent, report, mutation] of reports) {
    if (!report) continue;
    try {
      await ctx.runMutation(mutation, { api_token, device_id, report: report as any });
    } catch {
      console.warn(`[heartbeat] ${agent} profiles from ${device_id.slice(0, 8)} not recorded`);
    }
  }
}
