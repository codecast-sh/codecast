import { useShallow } from "zustand/react/shallow";
import { useInboxStore } from "../store/inboxStore";

/**
 * Live model/effort/agent (and the session id it runs as) for one conversation. Conversations win per field
 * when set; sessions fill gaps. resolveLiveSessionId follows a stub→real rekey
 * so a pick after create isn't lost. Shared by the header badge and the
 * new-session launch pill so both surfaces paint from the same row.
 */
export function useLiveSessionMeta(conversationId: string | undefined) {
  return useInboxStore(useShallow((s) => liveSessionMetaOf(s, conversationId)));
}

/** The same read outside React (a key handler, a timer). */
export function liveSessionMetaOf(s: ReturnType<typeof useInboxStore.getState>, conversationId: string | undefined) {
  if (!conversationId) return undefined;
  const id = s.resolveLiveSessionId(conversationId);
  const sess = s.sessions[id] as
    | { model?: string | null; effort?: string | null; agent_type?: string; session_id?: string; owner_device_id?: string | null; agent_definition?: string | null; target_device_id?: string | null; claude_profile?: string | null; claude_profile_model?: string | null; codex_profile?: string | null; codex_profile_model?: string | null; opencode_profile?: string | null; opencode_profile_model?: string | null }
    | undefined;
  const conv = s.conversations[id] as
    | { model?: string | null; effort?: string | null; agent_type?: string; session_id?: string; owner_device_id?: string | null; agent_definition?: string | null; target_device_id?: string | null; claude_profile?: string | null; claude_profile_model?: string | null; codex_profile?: string | null; codex_profile_model?: string | null; opencode_profile?: string | null; opencode_profile_model?: string | null; cloud_agent_archived?: boolean }
    | undefined;
  if (!sess && !conv) return undefined;
  return {
    model: conv?.model !== undefined ? conv.model : sess?.model,
    effort: conv?.effort !== undefined ? conv.effort : sess?.effort,
    agentType: conv?.agent_type ?? sess?.agent_type,
    sessionId: conv?.session_id ?? sess?.session_id,
    ownerDeviceId: conv?.owner_device_id ?? sess?.owner_device_id,
    agentDefinition: conv?.agent_definition ?? sess?.agent_definition ?? undefined,
    /** The machine the session is pinned to before it runs there (the new-session pick). */
    targetDeviceId: conv?.target_device_id ?? sess?.target_device_id ?? undefined,
    /** The Claude provider profile and its model id (store/claudeProfileSlice). */
    // A null on the conversation row is the server's "cleared", not "unset": it must not fall through to a stale session row.
    claudeProfile: conv?.claude_profile === null ? undefined : conv?.claude_profile ?? sess?.claude_profile ?? undefined,
    claudeProfileModel: conv?.claude_profile_model === null ? undefined : conv?.claude_profile_model ?? sess?.claude_profile_model ?? undefined,
    /** The Codex profile and its model id (store/agentProfileSlice). */
    codexProfile: conv?.codex_profile === null ? undefined : conv?.codex_profile ?? sess?.codex_profile ?? undefined,
    codexProfileModel: conv?.codex_profile_model === null ? undefined : conv?.codex_profile_model ?? sess?.codex_profile_model ?? undefined,
    /** The OpenCode profile and its model id (store/agentProfileSlice). */
    opencodeProfile: conv?.opencode_profile === null ? undefined : conv?.opencode_profile ?? sess?.opencode_profile ?? undefined,
    opencodeProfileModel: conv?.opencode_profile_model === null ? undefined : conv?.opencode_profile_model ?? sess?.opencode_profile_model ?? undefined,
    /** A cloud agent session's agent archived on the provider's site. */
    cloudAgentArchived: conv?.cloud_agent_archived === true,
  };
}
