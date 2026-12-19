// What a session stub's create carried (its launch snapshot) and the one
// reconfigureSession that reconciles the stub's own later picks once the create
// lands (pendingLaunchReconfigure). The snapshot is taken when the create is
// enqueued; the row keeps changing after that, and the parked create's args are
// frozen. Claude's provider profile, Codex's and OpenCode's ride it the same way:
// the profile id and its own model id, or an explicit null to leave one.
import { modelOptionKey } from "@codecast/shared/contracts";
import { launchClaudeProfilePick, launchDeviceId } from "@codecast/shared/contracts/claudeProfileLook";
import { launchAgentProfilePick } from "@codecast/shared/contracts/agentProfile";

export type SessionLaunchSnapshot = {
  agent_type?: string;
  project_path?: string;
  git_root?: string;
  model?: string | null;
  effort?: string | null;
  claude_profile?: string;
  codex_profile?: string;
  opencode_profile?: string;
  stable_mode?: string;
  stable_exclude?: string[];
};

export function launchSnapshotFromRow(row: any): SessionLaunchSnapshot {
  return {
    agent_type: row?.agent_type,
    project_path: row?.project_path,
    git_root: row?.git_root,
    model: row?.model,
    effort: row?.effort,
    claude_profile: row?.agent_type === "claude_code" ? row.claude_profile : undefined,
    codex_profile: row?.agent_type === "codex" ? row.codex_profile : undefined,
    opencode_profile: row?.agent_type === "opencode" ? row.opencode_profile : undefined,
    stable_mode: row?.stable_mode,
    stable_exclude: Array.isArray(row?.stable_exclude) ? [...row.stable_exclude] : undefined,
  };
}

function launchSnapshotsEqual(a: SessionLaunchSnapshot, b: SessionLaunchSnapshot): boolean {
  return a.agent_type === b.agent_type
    && a.project_path === b.project_path
    && a.git_root === b.git_root
    && a.model === b.model
    && a.effort === b.effort
    && a.claude_profile === b.claude_profile
    && a.codex_profile === b.codex_profile
    && a.opencode_profile === b.opencode_profile
    && a.stable_mode === b.stable_mode
    && JSON.stringify(a.stable_exclude ?? []) === JSON.stringify(b.stable_exclude ?? []);
}

export function pendingLaunchReconfigure(row: any, roster: readonly any[]): Record<string, any> | null {
  const requested = row?._launchSnapshot as SessionLaunchSnapshot | undefined;
  if (!requested) return null;
  const latest = launchSnapshotFromRow(row);
  // The profile counts only on a machine that can start it (what the picker shows); the server refuses the whole reconcile otherwise.
  const device = roster.find((d: any) => d.device_id === launchDeviceId(row));
  const leftClaude = !!latest.claude_profile && !launchClaudeProfilePick(device, latest.claude_profile, row.claude_profile_model).profile;
  const leftCodex = !!latest.codex_profile && !launchAgentProfilePick(device, "codex", latest.codex_profile, row.codex_profile_model).profile;
  const leftOpencode = !!latest.opencode_profile && !launchAgentProfilePick(device, "opencode", latest.opencode_profile, row.opencode_profile_model).profile;
  if (leftClaude) latest.claude_profile = undefined;
  if (leftCodex) latest.codex_profile = undefined;
  if (leftOpencode) latest.opencode_profile = undefined;
  if (leftClaude || leftCodex || leftOpencode) latest.model = undefined;
  if (launchSnapshotsEqual(requested, latest)) return null;
  const agentType = latest.agent_type || requested.agent_type || "claude_code";
  // A profile's model is the provider's id; leaving a profile sends null so the server drops it.
  const model = latest.claude_profile || latest.codex_profile || latest.opencode_profile ? (latest.model ?? "default") : modelOptionKey(latest.model ?? undefined, agentType);
  return {
    agent_type: agentType,
    ...(latest.claude_profile || requested.claude_profile || leftClaude ? { claude_profile: latest.claude_profile ?? null } : {}),
    ...(latest.codex_profile || requested.codex_profile || leftCodex ? { codex_profile: latest.codex_profile ?? null } : {}),
    ...(latest.opencode_profile || requested.opencode_profile || leftOpencode ? { opencode_profile: latest.opencode_profile ?? null } : {}),
    ...(latest.project_path !== undefined ? { project_path: latest.project_path } : {}),
    ...(latest.git_root !== undefined ? { git_root: latest.git_root } : {}),
    // Explicit defaults clear a launch pin that was selected when the parked
    // create was first enqueued and then removed on the still-local stub.
    model,
    effort: latest.effort || "default",
    ...(latest.stable_mode ? { stable_mode: latest.stable_mode } : {}),
    ...(latest.stable_exclude?.length ? { stable_exclude: latest.stable_exclude } : {}),
  };
}
