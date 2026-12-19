import { useShallow } from "zustand/react/shallow";
import { sessionProfileFor, sessionProfileIdOf, type SessionProfileRow } from "@codecast/shared/contracts/agentProfileSession";
import type { SessionClaudeProfile } from "@codecast/shared/contracts/claudeProfileSession";
import { useInboxStore } from "../store/inboxStore";

/** The row fields that say which profile a session runs under, and where. */
export type ProfileRow = SessionProfileRow & {
  owner_device_id?: string | null;
  target_device_id?: string | null;
};

/**
 * The look (name, icon, color) and model display name of the provider profile
 * a session runs under (Claude Code's, Codex's or OpenCode's), read live from its machine's
 * roster row (never copied onto the session). Null when the session has no
 * profile.
 *
 * The selector hands back a small object of primitives under `useShallow`, so a
 * session row subscribes to its own profile's look alone: a roster write that
 * touches another machine, another profile or a heartbeat re-renders nothing.
 * Mount it only where a profile is set (SessionAgentIcon splits on that), so a
 * list of plain sessions runs no selector at all.
 */
export function useSessionProfile(row: ProfileRow | null | undefined): SessionClaudeProfile | null {
  const deviceId = row?.owner_device_id ?? row?.target_device_id ?? null;
  const profile = sessionProfileIdOf(row);
  return useInboxStore(useShallow((s) => {
    if (!profile) return null;
    const device = deviceId ? s.machineRoster.find((d) => d.device_id === deviceId) : undefined;
    return sessionProfileFor(device as Parameters<typeof sessionProfileFor>[0], row);
  }));
}

/** The profile row of a conversation's live meta (hooks/useLiveSessionMeta), for the header and the session details. */
export function profileRowOfLive(
  live: {
    claudeProfile?: string; claudeProfileModel?: string;
    codexProfile?: string; codexProfileModel?: string;
    opencodeProfile?: string; opencodeProfileModel?: string;
    ownerDeviceId?: string | null; targetDeviceId?: string;
  } | undefined,
  agentType: string | undefined,
  model?: string | null,
): ProfileRow {
  return {
    agent_type: agentType,
    claude_profile: live?.claudeProfile,
    claude_profile_model: live?.claudeProfileModel,
    codex_profile: live?.codexProfile,
    codex_profile_model: live?.codexProfileModel,
    opencode_profile: live?.opencodeProfile,
    opencode_profile_model: live?.opencodeProfileModel,
    model,
    owner_device_id: live?.ownerDeviceId,
    target_device_id: live?.targetDeviceId,
  };
}

/** A profile session's model as a tooltip: the id, then the display name its profile lists. */
export function profileModelTitle(model: string, modelName: string | null | undefined): string {
  return modelName ? `${model} · ${modelName}` : model;
}
