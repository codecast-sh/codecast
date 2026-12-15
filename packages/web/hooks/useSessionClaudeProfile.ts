import { useShallow } from "zustand/react/shallow";
import { sessionClaudeProfile, type SessionClaudeProfile } from "@codecast/shared/contracts/claudeProfileSession";
import { useInboxStore } from "../store/inboxStore";

/** The row fields that say which profile a session runs under, and where. */
export type ClaudeProfileRow = {
  agent_type?: string | null;
  claude_profile?: string | null;
  claude_profile_model?: string | null;
  model?: string | null;
  owner_device_id?: string | null;
  target_device_id?: string | null;
};

/** The profile a row runs under: Claude Code with a profile set, else none. */
export function claudeProfileOf(row: ClaudeProfileRow | null | undefined): string | null {
  return row?.claude_profile && (row.agent_type || "claude_code") === "claude_code" ? row.claude_profile : null;
}

/**
 * The look (name, icon, color) and model display name of the Claude provider
 * profile a session runs under, read live from its machine's roster row (never
 * copied onto the session). Null when the session has no profile.
 *
 * The selector hands back a small object of primitives under `useShallow`, so a
 * session row subscribes to its own profile's look alone: a roster write that
 * touches another machine, another profile or a heartbeat re-renders nothing.
 * Mount it only where a profile is set (SessionAgentIcon splits on that), so a
 * list of plain sessions runs no selector at all.
 */
export function useSessionClaudeProfile(row: ClaudeProfileRow | null | undefined): SessionClaudeProfile | null {
  const profile = claudeProfileOf(row);
  const deviceId = row?.owner_device_id ?? row?.target_device_id ?? null;
  const modelId = row?.claude_profile_model ?? row?.model ?? null;
  return useInboxStore(useShallow((s) => {
    if (!profile) return null;
    const device = deviceId ? s.machineRoster.find((d) => d.device_id === deviceId) : undefined;
    return sessionClaudeProfile(device, profile, modelId);
  }));
}

/** The profile row of a conversation's live meta (hooks/useLiveSessionMeta), for the header and the session details. */
export function profileRowOfLive(
  live: { claudeProfile?: string; claudeProfileModel?: string; ownerDeviceId?: string | null; targetDeviceId?: string } | undefined,
  agentType: string | undefined,
  model?: string | null,
): ClaudeProfileRow {
  return {
    agent_type: agentType,
    claude_profile: live?.claudeProfile,
    claude_profile_model: live?.claudeProfileModel,
    model,
    owner_device_id: live?.ownerDeviceId,
    target_device_id: live?.targetDeviceId,
  };
}

/** A profile session's model as a tooltip: the id, then the display name its profile lists. */
export function profileModelTitle(model: string, modelName: string | null | undefined): string {
  return modelName ? `${model} · ${modelName}` : model;
}
